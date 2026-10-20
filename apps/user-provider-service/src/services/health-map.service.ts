import { ForbiddenError } from '@longeny/errors';
import {
  HEALTH_MAP_DOMAIN_LABELS,
  HEALTH_MAP_HISTORY_LIMIT,
  type HealthMapView,
  RRO_DOMAINS,
  type RroDomain,
  type RroDomainEvidence,
  type RroDomainStatus,
} from '@longeny/types';
import { createLogger, createServiceClient } from '@longeny/utils';
import type { HealthMapGoalInput } from '@longeny/validators';
import { and, asc, desc, eq, gte, max, min, sql } from 'drizzle-orm';
import { config } from '../config/index.js';
import { db } from '../db/index.js';
import {
  care_outcome_review,
  care_plan_check_in,
  care_plan_task,
  care_plan_versions,
  care_plans,
  care_team_audit,
  phi_access_log,
  profile_domain_goal,
  reassessment_trigger,
  rro_domain_state,
  rro_state,
  rro_transition,
} from '../db/schema.js';
import { dayNumber, toDateString } from './adherence.js';
import type { CareTeamActor, CareTeamService } from './care-team.service.js';
import { utcDate } from './check-in.service.js';
import { consentStateFor } from './consent-state.js';
import {
  type HistoryClassification,
  type NinetyDayCell,
  awaitingConfirmation,
  domainOfItemKey,
  nextReviewDue,
  ownerCurrentState,
  ownerSummary,
  ownerWhy,
  pendingTasks,
  pickNinetyDay,
} from './health-map.js';
import { trend } from './outcome-review.service.js';
import { type Caller, resolveProfileActor } from './profile-actor.js';
import { isCheckInOverdue } from './provider-queue.js';
import { openRedFlags } from './red-flag-gate.js';
import type { TransitionReviewService } from './transition-review.service.js';

const logger = createLogger('health-map');

const AI_CONTENT_TIMEOUT_MS = 5_000;
/** Check-ins this far back feed the "pending" judgement (the longest period judged is 28 days). */
const CHECK_IN_LOOKBACK_DAYS = 28;

/** What the sections are called in `sections_status`. */
export const HEALTH_MAP_SECTIONS = [
  'domain_state',
  'goals',
  'classification',
  'basis',
  'history',
  'plan',
  'check_in',
  'flags',
  'reassessment',
] as const;
export type HealthMapSection = (typeof HEALTH_MAP_SECTIONS)[number];

export interface HealthMapCaller extends Caller {
  permissions: readonly string[];
}

/** What the audit row needs from the HTTP request. */
export interface HealthMapRequestInfo {
  path: string;
  ip: string | null;
  userAgent: string | null;
  correlationId: string | null;
}

export interface CaseReadClient {
  get<T>(path: string): Promise<T>;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; reason: string };

export function reasonOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]{3,60}$/.test(code)) return code;
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === 'number') return `UPSTREAM_${status}`;
  if (error instanceof Error && /timed out|aborted|timeout/i.test(error.message)) return 'TIMEOUT';
  return 'UNAVAILABLE';
}

async function attempt<T>(name: HealthMapSection, read: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await read() };
  } catch (error) {
    logger.warn({ error, section: name }, 'Health map section unavailable');
    return { ok: false, reason: reasonOf(error) };
  }
}

function withTimeout<T>(promise: Promise<T>, ms = AI_CONTENT_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** The part of ai-content's case-read the health map uses: the latest classification, in full. */
interface LatestClassification {
  id: string;
  created_at: string;
  domains: Partial<
    Record<RroDomain, { score: number | null; status: RroDomainStatus; basis: RroDomainEvidence[] }>
  >;
}

type GoalRow = typeof profile_domain_goal.$inferSelect;

/**
 * HealthMapService — the RRO Health Map (V-W13-5): per domain the baseline, the current status,
 * the 90-day status and the goal, with why / working on / next (framework section 14; workflow
 * step 12 "Delivery and monitoring" and step 9 "Review, adjust and optimise").
 *
 * WHO. One route, two audiences. The ACTIVE care team gets the full answer (`view: care_team`).
 * The account holder of the profile gets the plain-language one (`view: owner`): no evidence lines,
 * no flag keys or text, no clinician notes, no draft plan lines, no goal note. An admin with no
 * seat is refused 403 (no seat, no clinical view; same as the case detail); a stranger, an unknown
 * or a deactivated profile is 404. A caller who is both owner and team member gets the care team
 * view.
 *
 * SOURCES. Baseline, confirmed state, goals, tasks, check-ins, flags and reassessments are this
 * service's tables. The classifications (current status, 90-day status, evidence) are ai-content's,
 * read over HMAC. Each section is read on its own: a failing one is `unavailable` with a reason,
 * everything else is still returned (200).
 *
 * GOAL. Set by the active lead only, append-only; the newest row per domain wins.
 */
export class HealthMapService {
  constructor(
    private readonly careTeam: CareTeamService,
    private readonly transitionReview: TransitionReviewService,
    private readonly aiContent: CaseReadClient = createServiceClient(
      'user-provider-service',
      config.AI_CONTENT_SERVICE_URL,
      config.HMAC_SECRET,
    ),
  ) {}

  async get(
    caller: HealthMapCaller,
    profileId: string,
    request: HealthMapRequestInfo,
    now: Date = new Date(),
  ) {
    const startedAt = Date.now();
    const actor = await resolveProfileActor(caller, profileId);
    if (!actor.membership && !actor.isOwner) {
      throw new ForbiddenError(
        'The health map is for the account holder and the active care team of this patient',
      );
    }
    const view: HealthMapView = actor.membership ? 'care_team' : 'owner';
    const map = await this.build(profileId, view, now);
    // V-W13-4: the owner's view stays open while consent is pending, and says so.
    const consent = await consentStateFor(profileId);
    await this.audit(caller, profileId, request, startedAt, view, map.sections_status);
    return { ...map, consent_status: consent.status };
  }

  /**
   * The health map of a profile for one view, with NO access check and NO audit row: the caller
   * (this service's `get`, or the dashboard) has already judged who is asking and writes its own
   * audit. Never expose this without that judgement.
   */
  async build(profileId: string, view: HealthMapView, now: Date = new Date()) {
    const team = view === 'care_team';
    const today = utcDate(now);

    // ── ai-content, started first so it overlaps with the database reads ──
    const list = attempt('history', () =>
      this.transitionReview.fetchClassifications(profileId, HEALTH_MAP_HISTORY_LIMIT),
    );
    const latest = attempt('classification', () => this.readLatest(profileId));

    // ── local reads ──
    const domainState = attempt('domain_state', () =>
      db
        .select()
        .from(rro_domain_state)
        .where(eq(rro_domain_state.profile_id, profileId))
        .orderBy(asc(rro_domain_state.domain)),
    );
    const goals = attempt('goals', async () => {
      const rows = await db.execute(
        sql`SELECT * FROM profile_domain_goal_current WHERE profile_id = ${profileId}`,
      );
      return [...(rows as unknown as GoalRow[])];
    });
    const plan = attempt('plan', async () => {
      const tasks = await db
        .select()
        .from(care_plan_task)
        .where(and(eq(care_plan_task.profile_id, profileId), eq(care_plan_task.status, 'active')))
        .orderBy(asc(care_plan_task.item_key));
      return { tasks, draft: team ? await this.readDraftItems(profileId) : [] };
    });
    const checkIn = attempt('check_in', async () => {
      const from = toDateString(dayNumber(today) - (CHECK_IN_LOOKBACK_DAYS - 1));
      const rows = await db
        .select()
        .from(care_plan_check_in)
        .where(
          and(
            eq(care_plan_check_in.profile_id, profileId),
            gte(care_plan_check_in.check_in_date, from),
          ),
        );
      const [last] = await db
        .select({ d: sql<string | null>`max(${care_plan_check_in.check_in_date})::text` })
        .from(care_plan_check_in)
        .where(eq(care_plan_check_in.profile_id, profileId));
      const [since] = await db
        .select({ s: sql<Date | null>`min(${care_plan_task.active_from})` })
        .from(care_plan_task)
        .where(and(eq(care_plan_task.profile_id, profileId), eq(care_plan_task.status, 'active')));
      return {
        rows,
        lastDate: last?.d ?? null,
        tasksSince: since?.s ? new Date(since.s) : null,
      };
    });
    const flags = attempt('flags', () => openRedFlags(db, profileId));
    const reassessment = attempt('reassessment', async () => {
      const [pending] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(reassessment_trigger)
        .where(
          and(
            eq(reassessment_trigger.profile_id, profileId),
            eq(reassessment_trigger.status, 'pending'),
          ),
        );
      return pending?.n ?? 0;
    });
    const stage = db
      .select()
      .from(rro_state)
      .where(eq(rro_state.profile_id, profileId))
      .limit(1)
      .then((r) => r[0] ?? null);
    const marks = db
      .select({
        s: max(rro_transition.created_at),
      })
      .from(rro_transition)
      .where(and(eq(rro_transition.profile_id, profileId), eq(rro_transition.source, 'clinician')))
      .then(async ([t]) => {
        const [r] = await db
          .select({ at: max(care_outcome_review.created_at) })
          .from(care_outcome_review)
          .where(eq(care_outcome_review.profile_id, profileId));
        const [b] = await db
          .select({
            at: min(sql`coalesce(${rro_domain_state.baseline_at}, ${rro_domain_state.created_at})`),
          })
          .from(rro_domain_state)
          .where(
            and(
              eq(rro_domain_state.profile_id, profileId),
              sql`${rro_domain_state.baseline_status} IS NOT NULL`,
            ),
          );
        const d = (v: unknown) => (v ? new Date(v as string | Date) : null);
        return {
          lastStageChange: d(t?.s),
          lastOutcomeReview: d(r?.at),
          firstBaseline: d(b?.at),
        };
      });

    const [listR, latestR, stateR, goalsR, planR, checkInR, flagsR, reassessmentR, rroState, mk] =
      await Promise.all([
        list,
        latest,
        domainState,
        goals,
        plan,
        checkIn,
        flags,
        reassessment,
        stage,
        marks,
      ]);

    // ── sections that depend on which of ai-content's two reads answered ──
    const history: HistoryClassification[] | null = listR.ok
      ? listR.value.classifications.map((c) => ({
          id: c.id,
          created_at: c.created_at,
          domains: c.domains,
        }))
      : null;
    const latestFull = latestR.ok ? latestR.value : undefined; // undefined: unreadable; null: none exists
    // Current status: the full latest when readable, else the slim newest of the history.
    const currentSource: LatestClassification | null | undefined =
      latestFull !== undefined
        ? latestFull
        : history
          ? history[0]
            ? {
                id: history[0].id,
                created_at: history[0].created_at,
                domains: Object.fromEntries(
                  Object.entries(history[0].domains).map(([k, v]) => [
                    k,
                    { score: v.score, status: v.status, basis: [] as RroDomainEvidence[] },
                  ]),
                ),
              }
            : null
          : undefined;
    const classificationOk = currentSource !== undefined;
    const classificationReason = classificationOk
      ? null
      : !latestR.ok
        ? latestR.reason
        : 'UNAVAILABLE';
    const basisOk = latestR.ok;

    const stateRows = stateR.ok ? stateR.value : [];
    const stateByDomain = new Map(stateRows.map((r) => [r.domain as RroDomain, r]));
    const goalByDomain = new Map(
      goalsR.ok ? goalsR.value.map((g) => [g.domain as RroDomain, g]) : [],
    );
    const tasks = planR.ok ? planR.value.tasks : [];
    const draftItems = planR.ok ? planR.value.draft : [];
    const checkIns = checkInR.ok
      ? checkInR.value.rows.map((c) => ({
          check_in_date: c.check_in_date,
          entries: c.entries as Array<{ item_key: string; done_count: number }>,
        }))
      : [];
    const pendingAll =
      planR.ok && checkInR.ok
        ? pendingTasks(
            tasks.map((t) => ({
              item_key: t.item_key,
              label: t.label,
              frequency: t.frequency,
              target_count: t.target_count,
            })),
            checkIns,
            today,
          )
        : [];

    const domains = RRO_DOMAINS.map((domain) => {
      const label = HEALTH_MAP_DOMAIN_LABELS[domain];
      const row = stateByDomain.get(domain);
      const cls = currentSource?.domains[domain] ?? null;

      const baseline = row?.baseline_status
        ? {
            status: row.baseline_status as RroDomainStatus,
            score: row.baseline_score,
            at: row.baseline_at ? new Date(row.baseline_at).toISOString() : null,
            classification_id: row.baseline_classification_id,
          }
        : null;

      const currentStatus: RroDomainStatus | null = !classificationOk
        ? null
        : ((cls?.status as RroDomainStatus | undefined) ?? 'insufficient_data');
      const confirmedStatus = (row?.status as RroDomainStatus | undefined) ?? null;
      const awaiting = stateR.ok ? awaitingConfirmation(currentStatus, confirmedStatus) : false;
      const ownerState = ownerCurrentState({
        stateReadable: stateR.ok,
        classificationReadable: classificationOk,
        confirmedStatus,
        awaiting,
      });
      // G106: the account holder sees only what a physician confirmed; an unconfirmed AI result
      // is "awaiting the clinician's review" with no status and no score.
      const current = team
        ? {
            available: classificationOk,
            reason: classificationReason,
            status: currentStatus,
            score: classificationOk ? (cls?.score ?? null) : null,
            at:
              classificationOk && cls && currentSource
                ? new Date(currentSource.created_at).toISOString()
                : null,
            classification_id: classificationOk && cls && currentSource ? currentSource.id : null,
            confirmed: stateR.ok ? row !== undefined : null,
            confirmed_state: row
              ? {
                  status: row.status as RroDomainStatus,
                  score: row.score,
                  at: new Date(row.set_at).toISOString(),
                  set_by: row.set_by,
                }
              : null,
            awaiting_confirmation: awaiting,
          }
        : {
            available: ownerState !== 'unavailable',
            reason: ownerState === 'unavailable' ? (classificationReason ?? 'UNAVAILABLE') : null,
            state: ownerState,
            status: row ? (row.status as RroDomainStatus) : null,
            score: row ? row.score : null,
            at: row ? new Date(row.set_at).toISOString() : null,
            confirmed: stateR.ok ? row !== undefined : null,
            awaiting_confirmation: awaiting,
          };

      const ninety: NinetyDayCell = history
        ? pickNinetyDay(history, domain, now, HEALTH_MAP_HISTORY_LIMIT)
        : {
            status: null,
            score: null,
            at: null,
            classification_id: null,
            reason: 'unavailable',
          };

      // Owner: a past classification is shown only when it is the one the physician confirmed as
      // the baseline (G106); any other past AI result was never confirmed.
      const ninetyShown: NinetyDayCell = team
        ? ninety
        : ninety.classification_id !== null &&
            baseline?.classification_id === ninety.classification_id
          ? { ...ninety, status: baseline.status, score: baseline.score }
          : {
              status: null,
              score: null,
              at: null,
              classification_id: null,
              reason: ninety.reason ?? 'not_confirmed',
            };

      const goalRow = goalByDomain.get(domain);
      const goal = goalRow
        ? team
          ? {
              target: goalRow.target_status,
              set_by: goalRow.set_by_user_id,
              set_at: new Date(goalRow.set_at).toISOString(),
              note: goalRow.note,
            }
          : { target: goalRow.target_status, set_at: new Date(goalRow.set_at).toISOString() }
        : null;

      const basis = cls?.basis ?? [];
      const summary = team
        ? classificationOk
          ? ownerWhy(label, currentStatus as RroDomainStatus, cls?.score ?? null, basis)
          : null
        : ownerSummary({
            label,
            state: ownerState,
            confirmed: row ? { status: row.status as RroDomainStatus, score: row.score } : null,
            classification:
              cls && currentStatus
                ? { status: currentStatus, score: cls.score ?? null, basis }
                : null,
          });
      const why = team
        ? {
            available: basisOk && classificationOk,
            summary,
            lines: basisOk ? basis : [],
          }
        : { available: ownerState !== 'unavailable', summary };

      const domainTasks = tasks.filter((t) => domainOfItemKey(t.item_key) === domain);
      const workingOn = {
        tasks: domainTasks.map((t) => ({
          item_key: t.item_key,
          label: t.label,
          frequency: t.frequency,
          target_count: t.target_count,
        })),
        ...(team
          ? { draft_items: draftItems.filter((i) => domainOfItemKey(i.item_key) === domain) }
          : {}),
      };
      const next = {
        pending_tasks: pendingAll.filter((t) => domainOfItemKey(t.item_key) === domain),
      };

      return {
        domain,
        label,
        baseline,
        current,
        ninety_day: ninetyShown,
        trend_vs_baseline: trend(baseline?.status ?? null, team ? currentStatus : confirmedStatus),
        goal,
        why,
        working_on: workingOn,
        next,
      };
    });

    const periodDays = listR.ok ? listR.value.config.observation_period_days : null;
    const review = nextReviewDue(mk, periodDays);
    const open = flagsR.ok ? flagsR.value : [];
    const unassigned = tasks.filter((t) => domainOfItemKey(t.item_key) === null).length;

    const overall = {
      stage: rroState?.current_state ?? null,
      open_flag_count: flagsR.ok ? open.length : null,
      next_check_in: checkInR.ok
        ? {
            last_check_in_date: checkInR.value.lastDate,
            overdue: isCheckInOverdue({
              lastCheckInDate: checkInR.value.lastDate,
              tasksSince: checkInR.value.tasksSince,
              today,
              afterDays: config.CHECKIN_REMINDER_AFTER_DAYS,
            }),
            due_date:
              checkInR.value.tasksSince || checkInR.value.lastDate
                ? toDateString(
                    dayNumber(
                      checkInR.value.lastDate ?? utcDate(checkInR.value.tasksSince as Date),
                    ) + config.CHECKIN_REMINDER_AFTER_DAYS,
                  )
                : null,
          }
        : null,
      next_review_due: periodDays === null ? null : review.due_at,
      unassigned_task_count: planR.ok ? unassigned : null,
      ...(team
        ? {
            review_required: rroState?.review_required ?? false,
            open_flags: open.map((f) => ({
              id: f.id,
              flag_key: f.flag_key,
              source: f.source,
              raised_at: f.raised_at,
            })),
            reassessment_pending: reassessmentR.ok ? reassessmentR.value : null,
            next_review_counted_from: review.counted_from,
          }
        : {}),
    };

    const outcomes: Record<HealthMapSection, Outcome<unknown>> = {
      domain_state: stateR,
      goals: goalsR,
      classification: classificationOk
        ? { ok: true, value: null }
        : { ok: false, reason: classificationReason ?? 'UNAVAILABLE' },
      basis: basisOk
        ? { ok: true, value: null }
        : { ok: false, reason: (latestR as { reason: string }).reason },
      history: listR.ok ? { ok: true, value: null } : listR,
      plan: planR,
      check_in: checkInR,
      flags: flagsR,
      reassessment: reassessmentR,
    };
    const sections_status: Partial<Record<HealthMapSection, 'ok' | 'unavailable'>> = {};
    const unavailable_reasons: Partial<Record<HealthMapSection, string>> = {};
    for (const name of HEALTH_MAP_SECTIONS) {
      if (!team && name === 'reassessment') continue; // the owner is told nothing about it
      const o = outcomes[name];
      sections_status[name] = o.ok ? 'ok' : 'unavailable';
      if (!o.ok) unavailable_reasons[name] = o.reason;
    }

    return {
      view,
      profile_id: profileId,
      generated_at: now.toISOString(),
      overall,
      domains,
      sections_status,
      unavailable_reasons,
    };
  }

  /**
   * The active lead sets where a domain should get to. Append-only: a change is a new row, the
   * newest wins. Repeating the goal already in force records nothing (`recorded: false`).
   */
  async setGoal(
    actor: CareTeamActor,
    profileId: string,
    domain: RroDomain,
    input: HealthMapGoalInput,
  ) {
    const lead = await this.careTeam.resolveActiveLead(actor, profileId, 'set a health map goal', {
      activeSeatOnly: true,
    });
    const note = input.note ?? null;

    return db.transaction(async (tx) => {
      await this.careTeam.assertStillActiveLead(tx, profileId, lead.actorUserId);
      const [current] = await tx
        .select()
        .from(profile_domain_goal)
        .where(
          and(
            eq(profile_domain_goal.profile_id, profileId),
            eq(profile_domain_goal.domain, domain),
          ),
        )
        .orderBy(desc(profile_domain_goal.set_at), desc(profile_domain_goal.id))
        .limit(1);
      if (current && current.target_status === input.target && current.note === note) {
        return { recorded: false as const, goal: toGoalView(current), previous: null };
      }
      const [row] = await tx
        .insert(profile_domain_goal)
        .values({
          profile_id: profileId,
          domain,
          target_status: input.target,
          note,
          set_by_user_id: lead.actorUserId,
        })
        .returning();
      await tx.insert(care_team_audit).values({
        membership_id: lead.membership.id,
        profile_id: profileId,
        action: 'domain_goal_set',
        actor_user_id: lead.actorUserId,
        metadata: {
          goal_id: (row as GoalRow).id,
          domain,
          target: input.target,
          previous_target: current?.target_status ?? null,
          note,
        },
      });
      return {
        recorded: true as const,
        goal: toGoalView(row as GoalRow),
        previous: current ? { target: current.target_status, set_at: current.set_at } : null,
      };
    });
  }

  // ── readers ──

  /** The latest classification in full (ai-content's case-read); null when the profile has none. */
  private async readLatest(profileId: string): Promise<LatestClassification | null> {
    const res = await withTimeout(
      this.aiContent.get<{ data: { latest_classification: LatestClassification | null } }>(
        `/internal/profiles/${profileId}/case-read`,
      ),
    );
    return res.data.latest_classification;
  }

  /** The items of the plan's working copy, when the newest version is a draft. */
  private async readDraftItems(profileId: string) {
    const [plan] = await db
      .select()
      .from(care_plans)
      .where(and(eq(care_plans.profile_id, profileId), sql`${care_plans.status} <> 'archived'`))
      .orderBy(sql`(${care_plans.status} = 'active') DESC`, desc(care_plans.created_at))
      .limit(1);
    if (!plan) return [];
    const [latest] = await db
      .select()
      .from(care_plan_versions)
      .where(eq(care_plan_versions.care_plan_id, plan.id))
      .orderBy(desc(care_plan_versions.version))
      .limit(1);
    if (latest?.status !== 'draft') return [];
    const items = (Array.isArray(latest.items) ? latest.items : []) as Array<
      Record<string, unknown>
    >;
    return items.map((i) => ({
      item_key: String(i.item_key),
      label: String(i.label),
      clinician_to_complete: i.clinician_to_complete === true,
    }));
  }

  private async audit(
    caller: HealthMapCaller,
    profileId: string,
    request: HealthMapRequestInfo,
    startedAt: number,
    view: HealthMapView,
    status: Partial<Record<HealthMapSection, 'ok' | 'unavailable'>>,
  ) {
    try {
      await db.insert(phi_access_log).values({
        actor_id: caller.authId,
        actor_role: caller.roles.includes('provider') ? 'provider' : (caller.roles[0] ?? null),
        profile_id: profileId,
        action: 'health_map.read.sections',
        resource_type: 'health_map',
        resource_id: profileId,
        purpose: 'care_delivery',
        method: 'GET',
        path: request.path,
        status_code: 200,
        success: true,
        duration_ms: Date.now() - startedAt,
        ip: request.ip,
        user_agent: request.userAgent,
        correlation_id: request.correlationId,
        detail: { view, sections_status: status },
      });
    } catch (error) {
      logger.error({ error, profileId }, 'Health map PHI audit write failed');
    }
  }
}

export function toGoalView(row: GoalRow) {
  return {
    id: row.id,
    profile_id: row.profile_id,
    domain: row.domain,
    target: row.target_status,
    note: row.note,
    set_by: row.set_by_user_id,
    set_at: row.set_at,
  };
}
