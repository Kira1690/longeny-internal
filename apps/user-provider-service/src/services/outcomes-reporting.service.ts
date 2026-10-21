import { ForbiddenError } from '@longeny/errors';
import {
  ADHERENCE_BUCKETS,
  ADHERENCE_BUCKET_EDGES,
  OUTCOME_REVIEW_DECISIONS,
  REASSESSMENT_REASONS,
  RED_FLAG_KEYS,
  RRO_STATES,
  SMALL_CELL_MASK,
  SMALL_CELL_THRESHOLD,
  type TransitionDirection,
} from '@longeny/types';
import { createLogger } from '@longeny/utils';
import type {
  AdherenceReportQuery,
  AdminOutcomesQuery,
  TransitionsReportQuery,
} from '@longeny/validators';
import { eq, sql } from 'drizzle-orm';
import { config } from '../config/index.js';
import { db } from '../db/index.js';
import { phi_access_log, users } from '../db/schema.js';
import {
  type AdherenceCheckIn,
  type AdherenceTask,
  computeAdherence,
  dayNumber,
  toDateString,
} from './adherence.js';
import { consentBlockedSql } from './consent-state.js';
import {
  type AdherenceReportProfile,
  type TransitionReportRow,
  buildAdherenceCohort,
  buildTransitionsReport,
  emptyDirections,
  periodEnd,
  periodSeries,
  resolveReportRange,
  sortWorstFirst,
  suppress,
  suppressAll,
} from './outcomes-reporting.js';
import { isCheckInOverdue, utcDay } from './provider-queue.js';

const logger = createLogger('outcomes-reporting');

/** What the audit row needs from the HTTP request. */
export interface ReportRequestInfo {
  path: string;
  ip: string | null;
  userAgent: string | null;
  correlationId: string | null;
}

export interface ReportCaller {
  authId: string;
  roles: readonly string[];
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

/** Row list from `db.execute` (postgres-js returns the rows as an array). */
const rowsOf = (result: unknown) => result as unknown as Array<Record<string, unknown>>;

const idList = (ids: string[]) =>
  sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );

/**
 * The class of move, in SQL so one definition serves the provider and the admin report. Mutually
 * exclusive, first match wins; see TRANSITION_DIRECTIONS. The enum's declared order is the stage
 * order (intake, reverse, restore, optimise), and Postgres compares enum values by that order
 * directly (G165: calling enum_range per row cost 1 s on a 366-day admin report).
 */
const DIRECTION_SQL = sql`CASE
  WHEN COALESCE(t.metadata->>'red_flag_step_back', '') = 'true' THEN 'red_flag_step_back'
  WHEN t.override_of_review THEN 'override_of_review'
  WHEN t.from_state = t.to_state THEN 'hold'
  WHEN t.to_state > t.from_state THEN 'forward'
  ELSE 'step_back' END`;

/** The class of reason (never the free text) and the role that made the move. */
const REASON_CLASS_SQL = sql`CASE
  WHEN COALESCE(t.metadata->>'red_flag_step_back', '') = 'true' THEN 'red_flag_step_back'
  WHEN t.override_of_review THEN 'review_override'
  WHEN t.metadata->>'via' = 'physician_confirm' THEN 'physician_confirm'
  WHEN t.source = 'clinician' THEN 'clinician'
  WHEN t.source IN ('admin', 'patient', 'system') THEN t.source
  ELSE 'other' END`;
const ACTOR_ROLE_SQL = sql`CASE
  WHEN t.source = 'clinician' AND t.metadata->>'via' = 'physician_confirm' THEN 'lead'
  ELSE t.source END`;

/**
 * [0,25) [25,50) [50,75) [75,100], built from the same edges as the JS bucketing. Literals, not
 * parameters: the constants are ours, and Postgres cannot type a bare parameter in a CASE result.
 */
const BUCKET_SQL = (column: string) =>
  sql.raw(
    `CASE ${ADHERENCE_BUCKET_EDGES.map(
      (edge, i) => `WHEN ${column} < ${Number(edge)} THEN '${ADHERENCE_BUCKETS[i]}'`,
    ).join(' ')} ELSE '${ADHERENCE_BUCKETS[ADHERENCE_BUCKETS.length - 1]}' END`,
  );

/**
 * OutcomesReportingService (V-W13-2), framework section 12 steps 9 and 10 ("review, adjust and
 * optimise"): what happened to a provider's patients over time, and across all of them.
 *
 *  - `transitions` and `adherence`: the caller's own ACTIVE care team seats on ACTIVE profiles, the
 *    same rule as the provider queue (V-W12-1), nothing else. The caller must hold the `provider`
 *    role; an account holder and an admin get 403. Each profile shows its id and first name only,
 *    the minimal PHI of the queue; the free text a clinician wrote is never returned.
 *  - `adminOutcomes`: platform-wide AGGREGATES for admins, with small-cell suppression. No profile
 *    id, name or row ever leaves it.
 *
 * Every report is a fixed number of set-based statements however large the caseload. The provider
 * reports do not repeat the provider queue's worklist: no flags, review state or last activity.
 */
export class OutcomesReportingService {
  private async accountOf(authId: string): Promise<string | null> {
    const [account] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.auth_id, authId))
      .limit(1);
    return account?.id ?? null;
  }

  private requireProvider(caller: ReportCaller) {
    if (!caller.roles.includes('provider')) {
      throw new ForbiddenError('Provider reports are for providers');
    }
  }

  // ── GET /providers/me/reports/transitions ──

  async transitions(
    caller: ReportCaller,
    query: TransitionsReportQuery,
    request: ReportRequestInfo,
    now: Date = new Date(),
  ) {
    const startedAt = Date.now();
    this.requireProvider(caller);
    const range = resolveReportRange(query, now);

    const accountId = await this.accountOf(caller.authId);
    const raw = accountId ? await this.transitionRows(accountId, range.start, range.end) : [];
    const profilesInScope = accountId ? await this.countCaseload(accountId) : 0;

    const rows: TransitionReportRow[] = raw.map((r) => ({
      id: r.id as string,
      profile_id: r.profile_id as string,
      first_name: r.first_name as string,
      from_state: r.from_state as TransitionReportRow['from_state'],
      to_state: r.to_state as TransitionReportRow['to_state'],
      direction: r.direction as TransitionDirection,
      at: toDate(r.at),
      reason_class: r.reason_class as string,
      actor_role: r.actor_role as string,
      override_of_review: Boolean(r.override_of_review),
      days_in_stage: r.days_in_stage === null ? null : Number(r.days_in_stage),
    }));
    const report = buildTransitionsReport(rows, range, query.granularity, {
      limit: query.limit,
      offset: query.offset,
    });

    await this.audit(caller, request, startedAt, {
      action: 'reports.transitions.read',
      resourceType: 'provider_report',
      detail: {
        report: 'transitions',
        from: range.from,
        to: range.to,
        granularity: query.granularity,
        profiles_in_scope: profilesInScope,
        rows_total: report.total,
        rows_returned: report.transitions.length,
      },
    });

    return {
      data: {
        generated_at: now.toISOString(),
        range: { from: range.from, to: range.to, days: range.days },
        granularity: query.granularity,
        profiles_in_scope: profilesInScope,
        totals: report.totals,
        periods: report.periods,
        median_days_in_stage: report.median_days_in_stage,
        transitions: report.transitions,
      },
      meta: { total: report.total, limit: query.limit, offset: query.offset },
    };
  }

  private async countCaseload(accountId: string): Promise<number> {
    const result = await db.execute(sql`
      SELECT count(*)::int AS n
        FROM care_team_member m
        JOIN profiles p ON p.id = m.profile_id
       WHERE m.provider_user_id = ${accountId} AND m.status = 'active' AND p.status = 'active'
         AND NOT COALESCE(${consentBlockedSql('m.profile_id')}, false)`);
    return Number(rowsOf(result)[0]?.n ?? 0);
  }

  /**
   * Every move (not the creation row) of the caseload in the range, with the days the profile had
   * spent in the stage it left. The days come from the previous row of the SAME profile over its
   * whole history, so a move at the start of the range still knows when the stage was entered.
   */
  private async transitionRows(accountId: string, start: Date, end: Date) {
    const result = await db.execute(sql`
      WITH mine AS (
        SELECT m.profile_id
          FROM care_team_member m
          JOIN profiles p ON p.id = m.profile_id
         WHERE m.provider_user_id = ${accountId} AND m.status = 'active' AND p.status = 'active'
           AND NOT COALESCE(${consentBlockedSql('m.profile_id')}, false)
      ),
      t AS (
        SELECT x.*,
               lag(x.created_at) OVER (PARTITION BY x.profile_id ORDER BY x.created_at, x.id) AS entered_at
          FROM rro_transition x
         WHERE x.profile_id IN (SELECT profile_id FROM mine)
      )
      SELECT t.id, t.profile_id, p.first_name, t.from_state, t.to_state,
             t.created_at AS at, t.override_of_review,
             ${DIRECTION_SQL} AS direction,
             ${REASON_CLASS_SQL} AS reason_class,
             ${ACTOR_ROLE_SQL} AS actor_role,
             CASE WHEN t.entered_at IS NULL THEN NULL
                  ELSE EXTRACT(EPOCH FROM (t.created_at - t.entered_at)) / 86400 END AS days_in_stage
        FROM t
        JOIN profiles p ON p.id = t.profile_id
       WHERE t.from_state IS NOT NULL
         AND t.created_at >= ${start.toISOString()}::timestamptz
         AND t.created_at <  ${end.toISOString()}::timestamptz
    `);
    return rowsOf(result);
  }

  // ── GET /providers/me/reports/adherence ──

  async adherence(
    caller: ReportCaller,
    query: AdherenceReportQuery,
    request: ReportRequestInfo,
    now: Date = new Date(),
  ) {
    const startedAt = Date.now();
    this.requireProvider(caller);
    const today = utcDay(now);
    const from = toDateString(dayNumber(today) - (query.window - 1));

    const accountId = await this.accountOf(caller.authId);
    const caseload = accountId ? await this.caseload(accountId, query) : [];
    const ids = caseload.map((c) => c.profile_id);

    const profiles: AdherenceReportProfile[] = [];
    if (ids.length > 0) {
      const [tasksRaw, checkInsRaw, streaksRaw] = await Promise.all([
        db.execute(sql`
          SELECT t.profile_id, t.item_key, t.label, t.frequency, t.target_count, t.active_from
            FROM care_plan_task t
           WHERE t.status = 'active' AND t.profile_id IN (${idList(ids)})`),
        db.execute(sql`
          SELECT c.profile_id, c.check_in_date::text AS check_in_date, c.entries
            FROM care_plan_check_in c
           WHERE c.profile_id IN (${idList(ids)})
             AND c.check_in_date BETWEEN ${from}::date AND ${today}::date`),
        // The current run of consecutive check-in days of each profile (gaps and islands), and the
        // newest check-in date, over the whole history.
        db.execute(sql`
          SELECT DISTINCT ON (profile_id) profile_id, run_days, last_date::text AS last_date
            FROM (
              SELECT profile_id, count(*)::int AS run_days, max(check_in_date) AS last_date
                FROM (
                  SELECT c.profile_id, c.check_in_date,
                         c.check_in_date - (dense_rank() OVER (
                           PARTITION BY c.profile_id ORDER BY c.check_in_date))::int AS grp
                    FROM care_plan_check_in c
                   WHERE c.profile_id IN (${idList(ids)})
                ) g
               GROUP BY profile_id, grp
            ) islands
           ORDER BY profile_id, last_date DESC`),
      ]);

      const tasksBy = new Map<string, Array<AdherenceTask & { active_from: Date }>>();
      for (const t of rowsOf(tasksRaw)) {
        const list = tasksBy.get(t.profile_id as string) ?? [];
        list.push({
          item_key: t.item_key as string,
          label: t.label as string,
          frequency: t.frequency as string,
          target_count: Number(t.target_count),
          active_from: toDate(t.active_from),
        });
        tasksBy.set(t.profile_id as string, list);
      }
      const checkInsBy = new Map<string, AdherenceCheckIn[]>();
      for (const c of rowsOf(checkInsRaw)) {
        const list = checkInsBy.get(c.profile_id as string) ?? [];
        list.push({
          check_in_date: c.check_in_date as string,
          entries: c.entries as AdherenceCheckIn['entries'],
        });
        checkInsBy.set(c.profile_id as string, list);
      }
      const streakBy = new Map(
        rowsOf(streaksRaw).map((s) => [
          s.profile_id as string,
          { run: Number(s.run_days), last: s.last_date as string },
        ]),
      );

      for (const c of caseload) {
        const tasks = tasksBy.get(c.profile_id) ?? [];
        const result = computeAdherence(tasks, checkInsBy.get(c.profile_id) ?? [], from, today);
        const streak = streakBy.get(c.profile_id);
        const lastCheckIn = streak?.last ?? null;
        const tasksSince = tasks.length
          ? new Date(Math.min(...tasks.map((t) => t.active_from.getTime())))
          : null;
        profiles.push({
          profile_id: c.profile_id,
          first_name: c.first_name,
          is_lead: c.is_lead,
          stage: c.stage,
          adherence_pct: result.overall_pct,
          check_in_count: result.check_in_count,
          // A run only counts while it reaches today or yesterday, like the dashboard and the review.
          check_in_streak_days:
            streak && lastCheckIn && dayNumber(today) - dayNumber(lastCheckIn) <= 1
              ? streak.run
              : 0,
          last_check_in_date: lastCheckIn,
          overdue: isCheckInOverdue({
            lastCheckInDate: lastCheckIn,
            tasksSince,
            today,
            afterDays: config.CHECKIN_REMINDER_AFTER_DAYS,
          }),
          tasks: {
            total: tasks.length,
            completed: result.items.filter((i) => i.expected > 0 && i.done >= i.expected).length,
            expected_total: result.expected_total,
            done_total: result.done_total,
          },
        });
      }
    }

    const sorted = sortWorstFirst(profiles);
    await this.audit(caller, request, startedAt, {
      action: 'reports.adherence.read',
      resourceType: 'provider_report',
      detail: {
        report: 'adherence',
        window: query.window,
        stage: query.stage ?? null,
        lead_only: query.lead_only ?? false,
        profiles_returned: sorted.length,
      },
    });

    return {
      data: {
        generated_at: now.toISOString(),
        window: { days: query.window, from, to: today },
        filters: { stage: query.stage ?? null, lead_only: query.lead_only ?? false },
        cohort: buildAdherenceCohort(sorted),
        profiles: sorted,
      },
    };
  }

  /** The caller's active seats on active profiles, with the filters of the adherence report. */
  private async caseload(accountId: string, query: AdherenceReportQuery) {
    const result = await db.execute(sql`
      SELECT m.profile_id, m.is_lead, p.first_name, s.current_state AS stage
        FROM care_team_member m
        JOIN profiles p ON p.id = m.profile_id
        LEFT JOIN rro_state s ON s.profile_id = m.profile_id
       WHERE m.provider_user_id = ${accountId} AND m.status = 'active' AND p.status = 'active'
         AND NOT COALESCE(${consentBlockedSql('m.profile_id')}, false)
         ${query.lead_only ? sql`AND m.is_lead` : sql``}
         ${query.stage ? sql`AND s.current_state = ${query.stage}` : sql``}`);
    return rowsOf(result).map((r) => ({
      profile_id: r.profile_id as string,
      is_lead: Boolean(r.is_lead),
      first_name: r.first_name as string,
      stage: (r.stage as string | null) ?? null,
    }));
  }

  // ── GET /admin/reports/outcomes ──

  async adminOutcomes(
    caller: ReportCaller,
    query: AdminOutcomesQuery,
    request: ReportRequestInfo,
    now: Date = new Date(),
  ) {
    const startedAt = Date.now();
    const range = resolveReportRange(query, now);

    const [stageRows, moveRows, adherenceRows, reassessRows, flagRows, reviewRows] =
      await Promise.all([
        // Profiles now, by confirmed stage (active profiles).
        db.execute(sql`
          SELECT s.current_state AS k, count(*)::int AS n
            FROM rro_state s JOIN profiles p ON p.id = s.profile_id
           WHERE p.status = 'active'
           GROUP BY 1`),
        // Moves in the range by period and direction (every profile; the creation row is not a move).
        db.execute(sql`
          SELECT date_trunc(${query.granularity}, t.created_at AT TIME ZONE 'UTC')::date::text AS period,
                 ${DIRECTION_SQL} AS k, count(*)::int AS n
            FROM rro_transition t
           WHERE t.from_state IS NOT NULL
             AND t.created_at >= ${range.start.toISOString()}::timestamptz
             AND t.created_at <  ${range.end.toISOString()}::timestamptz
           GROUP BY 1, 2`),
        // The newest stored outcome row of each active profile whose period ended in the range.
        // `computed_at` is the newest compute time among exactly those rows (G127): how fresh the
        // stored figures behind this block are.
        db.execute(sql`
          SELECT CASE WHEN l.adherence_pct IS NULL THEN 'no_data'
                      ELSE ${BUCKET_SQL('l.adherence_pct')} END AS k,
                 count(*)::int AS n,
                 max(l.computed_at) AS computed_at
            FROM (
              SELECT DISTINCT ON (o.profile_id) o.profile_id, o.adherence_pct, o.computed_at
                FROM profile_outcome o JOIN profiles p ON p.id = o.profile_id
               WHERE p.status = 'active'
                 AND o.period_end BETWEEN ${range.from}::date AND ${range.to}::date
               ORDER BY o.profile_id, o.period_end DESC, o.computed_at DESC, o.id
            ) l
           GROUP BY 1`),
        // Reassessments waiting now (active profiles).
        db.execute(sql`
          SELECT r.reason AS k, count(*)::int AS n
            FROM reassessment_trigger r JOIN profiles p ON p.id = r.profile_id
           WHERE r.status = 'pending' AND p.status = 'active'
           GROUP BY 1`),
        // Red flags open now (active profiles).
        db.execute(sql`
          SELECT f.flag_key AS k, count(*)::int AS n
            FROM profile_red_flags f JOIN profiles p ON p.id = f.profile_id
           WHERE f.status = 'open' AND p.status = 'active'
           GROUP BY 1`),
        // Outcome review decisions taken in the range.
        db.execute(sql`
          SELECT r.decision AS k, count(*)::int AS n
            FROM care_outcome_review r
           WHERE r.created_at >= ${range.start.toISOString()}::timestamptz
             AND r.created_at <  ${range.end.toISOString()}::timestamptz
           GROUP BY 1`),
      ]);

    const fill = <K extends string>(keys: readonly K[], rows: unknown) => {
      const counts = Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
      for (const r of rowsOf(rows)) if ((r.k as string) in counts) counts[r.k as K] = Number(r.n);
      return counts;
    };

    const periods = new Map(
      periodSeries(range.from, range.to, query.granularity).map((start) => [
        start,
        emptyDirections(),
      ]),
    );
    for (const r of rowsOf(moveRows)) {
      const bucket = periods.get(r.period as string);
      if (bucket && (r.k as TransitionDirection) in bucket) {
        bucket[r.k as TransitionDirection] = Number(r.n);
      }
    }

    // Newest compute time of the stored rows this block was built from; null when it used none.
    // A timestamp says nothing about any bucket's size, so it is not subject to suppression.
    const adherenceComputedAt = rowsOf(adherenceRows).reduce<number | null>((newest, r) => {
      if (r.computed_at === null || r.computed_at === undefined) return newest;
      const t = new Date(r.computed_at as string | Date).getTime();
      return newest === null || t > newest ? t : newest;
    }, null);
    const adherence = fill([...ADHERENCE_BUCKETS, 'no_data'] as const, adherenceRows);
    const { no_data: adherenceNoData, ...adherenceBuckets } = adherence;

    const data = {
      generated_at: now.toISOString(),
      range: { from: range.from, to: range.to, days: range.days },
      granularity: query.granularity,
      suppression: {
        rule: `A count from 1 to ${SMALL_CELL_THRESHOLD - 1} is returned as '${SMALL_CELL_MASK}'; 0 stays 0. No total is published next to a breakdown.`,
        threshold: SMALL_CELL_THRESHOLD,
        mask: SMALL_CELL_MASK,
      },
      profiles_by_stage: suppressAll(fill(RRO_STATES, stageRows)),
      transitions: {
        periods: [...periods.entries()].map(([start, counts]) => ({
          period_start: start,
          period_end: periodEnd(start, query.granularity),
          by_direction: suppressAll(counts),
        })),
      },
      adherence: {
        source: 'profile_outcome',
        computed_at:
          adherenceComputedAt === null ? null : new Date(adherenceComputedAt).toISOString(),
        distribution: suppressAll(adherenceBuckets),
        no_data: suppress(adherenceNoData),
      },
      reassessments_pending: suppressAll(fill(REASSESSMENT_REASONS, reassessRows)),
      open_red_flags: suppressAll(fill(RED_FLAG_KEYS, flagRows)),
      outcome_review_decisions: suppressAll(fill(OUTCOME_REVIEW_DECISIONS, reviewRows)),
    };

    await this.audit(caller, request, startedAt, {
      action: 'admin.reports.outcomes.read',
      resourceType: 'admin_report',
      detail: {
        report: 'outcomes',
        from: range.from,
        to: range.to,
        granularity: query.granularity,
        aggregates_only: true,
      },
    });
    return { data };
  }

  // ── Audit ──

  /**
   * The success row of a report read, with what it covered (counts, never ids or names). The audit
   * middleware writes the failures; the success row is written here so the row carries the detail.
   * A failed write is logged loudly and the read is still answered.
   */
  private async audit(
    caller: ReportCaller,
    request: ReportRequestInfo,
    startedAt: number,
    row: { action: string; resourceType: string; detail: Record<string, unknown> },
  ) {
    try {
      await db.insert(phi_access_log).values({
        actor_id: caller.authId,
        actor_role: caller.roles.includes('provider')
          ? 'provider'
          : caller.roles.includes('super_admin')
            ? 'super_admin'
            : (caller.roles[0] ?? null),
        profile_id: null,
        action: row.action,
        resource_type: row.resourceType,
        resource_id: null,
        purpose: row.action.startsWith('admin.') ? 'platform_reporting' : 'care_delivery',
        method: 'GET',
        path: request.path,
        status_code: 200,
        success: true,
        duration_ms: Date.now() - startedAt,
        ip: request.ip,
        user_agent: request.userAgent,
        correlation_id: request.correlationId,
        detail: row.detail,
      });
    } catch (error) {
      logger.error({ error, action: row.action }, 'Report audit write failed');
    }
  }
}
