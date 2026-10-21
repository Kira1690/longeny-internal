import { ForbiddenError } from '@longeny/errors';
import {
  DASHBOARD_ACCOUNT_SECTIONS,
  DASHBOARD_LIMITS,
  DASHBOARD_SECTIONS,
  type DashboardAccountSection,
  type DashboardSection,
  type RroState,
} from '@longeny/types';
import { createLogger } from '@longeny/utils';
import { and, asc, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { config } from '../config/index.js';
import { db } from '../db/index.js';
import {
  care_plan_check_in,
  care_plan_task,
  care_plan_versions,
  care_plans,
  care_team_member,
  caregiver_consent,
  notification_log,
  phi_access_log,
  profiles,
  providers,
  rro_state,
  users,
} from '../db/schema.js';
import { computeAdherence, dayNumber, toDateString } from './adherence.js';
import { ageYears, benchmarkSubject } from './case-detail.service.js';
import { utcDate } from './check-in.service.js';
import { consentStateFor } from './consent-state.js';
import {
  type DashTaskInput,
  TASK_LOOKBACK_DAYS,
  checkInStreak,
  classifyTasks,
  countTasks,
  nextCheckInDue,
  nextTasks,
  pickHighlights,
  reviewPending,
  stageText,
} from './dashboard.js';
import type { HealthMapService } from './health-map.service.js';
import { reasonOf } from './health-map.service.js';
import { type Caller, resolveProfileActor } from './profile-actor.js';
import { isCheckInOverdue } from './provider-queue.js';

const logger = createLogger('dashboard');
const REMOTE_TIMEOUT_MS = 5_000;
/** The streak looks back this far; a longer one is reported as this many days. */
const STREAK_LOOKBACK_DAYS = 365;

export interface DashboardCaller extends Caller {
  permissions: readonly string[];
}

export interface DashboardRequestInfo {
  path: string;
  ip: string | null;
  userAgent: string | null;
  correlationId: string | null;
  /** The owner's own bearer token, forwarded to ai-content and booking-service for the reads they gate themselves. */
  authorization: string | null;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; reason: string };
type Status = 'ok' | 'unavailable';

async function attempt<T>(name: string, read: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await read() };
  } catch (error) {
    logger.warn({ error, section: name }, 'Dashboard section unavailable');
    return { ok: false, reason: reasonOf(error) };
  }
}

const day = (d: Date | string | null) => (d ? new Date(d).toISOString().slice(0, 10) : null);

/**
 * DashboardService — the account holder's home screen (V-W13-1; framework workflow steps 12
 * "Delivery and monitoring" and 2 "Intake and health data"; diagram sections "8 Delivery &
 * monitoring" and "2 Intake & health data").
 *
 * WHO. The ACCOUNT HOLDER of the profile, and nobody else: the care team and admins have the case
 * detail and the owner-or-team health map, so they are refused 403 here; a stranger, an unknown or
 * a deactivated profile, or a pending/removed seat is 404. Everything in the answer is the
 * owner's view: no flag keys or notes, no clinician notes, no draft plan lines, no reassessment or
 * outcome review, no unconfirmed AI status (the health map block is the owner view of docs/27).
 *
 * HOW. Every section is read on its own; a failing one is `unavailable` with a reason and the
 * response is still 200. Local sections come from this service's tables; reports, readings and
 * bookings from ai-content and booking-service WITH THE OWNER'S OWN TOKEN, so each applies its own
 * access rules; the health map is the health map service's owner view called in-process.
 *
 * AUDIT. The route middleware writes the generic PHI row (refusals included); a successful read
 * adds one naming the sections returned.
 */
export class DashboardService {
  constructor(
    private readonly healthMap: HealthMapService,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  // ───────────────────────── per profile ─────────────────────────

  async get(
    caller: DashboardCaller,
    profileId: string,
    request: DashboardRequestInfo,
    now: Date = new Date(),
  ) {
    const startedAt = Date.now();
    const actor = await resolveProfileActor(caller, profileId);
    if (!actor.isOwner) {
      throw new ForbiddenError('The dashboard is for the account holder of this profile');
    }
    const profile = actor.profile;
    const today = utcDate(now);

    // remote reads first, so they overlap with the database reads
    const reports = attempt('reports', () => this.readReports(profileId, request));
    const age = ageYears(profile.date_of_birth_encrypted, config.ENCRYPTION_KEY, now);
    const readings = attempt('readings', () =>
      this.readHighlights(profileId, benchmarkSubject(profile.gender, age), request),
    );
    const bookings = attempt('bookings', () => this.readBookings(profileId, request));
    const healthMap = attempt('health_map', () => this.healthMap.build(profileId, 'owner', now));

    // local reads
    const stage = attempt('stage', async () => {
      const [s] = await db.select().from(rro_state).where(eq(rro_state.profile_id, profileId));
      return s ?? null;
    });
    const team = attempt('care_team', () => this.readTeam(profileId));
    const taskRows = attempt('tasks', () =>
      db
        .select()
        .from(care_plan_task)
        .where(and(eq(care_plan_task.profile_id, profileId), eq(care_plan_task.status, 'active')))
        .orderBy(asc(care_plan_task.item_key)),
    );
    const checkInRows = attempt('check_ins', async () => {
      const from = toDateString(dayNumber(today) - (STREAK_LOOKBACK_DAYS - 1));
      return db
        .select()
        .from(care_plan_check_in)
        .where(
          and(
            eq(care_plan_check_in.profile_id, profileId),
            gte(care_plan_check_in.check_in_date, from),
          ),
        )
        .orderBy(desc(care_plan_check_in.check_in_date));
    });
    const plan = attempt('care_plan', () => this.readPlan(profileId));
    const notifications = attempt('notifications', () => this.readNotifications(profileId, now));
    const consent = attempt('consent', async () => {
      const state = await consentStateFor(profileId);
      const rows = await db
        .select()
        .from(caregiver_consent)
        .where(eq(caregiver_consent.profile_id, profileId))
        .orderBy(desc(caregiver_consent.updated_at));
      return {
        // V-W13-4: `verified` is true only when the person answered through the emailed link; every
        // other status (including self-attested) is the account holder's own word.
        verified: state.status === 'verified',
        consent_status: state.status,
        verification_method: state.verification_method,
        consents: rows.map((r) => ({
          consent_type: r.consent_type,
          status: r.status,
          granted_at: r.granted_at,
          revoked_at: r.revoked_at,
        })),
      };
    });

    const [
      stageR,
      teamR,
      hmR,
      planR,
      tasksR,
      ciR,
      reportsR,
      readingsR,
      bookingsR,
      notifR,
      consentR,
    ] = await Promise.all([
      stage,
      team,
      healthMap,
      plan,
      taskRows,
      checkInRows,
      reports,
      readings,
      bookings,
      notifications,
      consent,
    ]);

    // ── sections that combine reads ──
    const checkInsForTasks = ciR.ok
      ? ciR.value
          .filter(
            (c) => c.check_in_date >= toDateString(dayNumber(today) - (TASK_LOOKBACK_DAYS - 1)),
          )
          .map((c) => ({
            check_in_date: c.check_in_date,
            entries: c.entries as Array<{ item_key: string; done_count: number }>,
          }))
      : [];
    const classified =
      tasksR.ok && ciR.ok
        ? classifyTasks(
            tasksR.value.map(
              (t): DashTaskInput => ({
                item_key: t.item_key,
                label: t.label,
                frequency: t.frequency,
                target_count: t.target_count,
                active_from_day: day(t.active_from) as string,
              }),
            ),
            checkInsForTasks,
            today,
          )
        : null;

    const tasksSection: Outcome<unknown> = !tasksR.ok
      ? tasksR
      : !ciR.ok
        ? ciR
        : (() => {
            const all = classified ?? [];
            return {
              ok: true as const,
              value: {
                counts: countTasks(all),
                next: nextTasks(all, DASHBOARD_LIMITS.next_tasks),
              },
            };
          })();

    const carePlanSection: Outcome<unknown> = !planR.ok
      ? planR
      : {
          ok: true,
          value: {
            ...planR.value,
            next_items: classified
              ? nextTasks(classified, DASHBOARD_LIMITS.next_plan_items).map((t) => ({
                  item_key: t.item_key,
                  label: t.label,
                  frequency: t.frequency,
                  target_count: t.target_count,
                }))
              : [],
          },
        };

    const checkInsSection: Outcome<unknown> = !ciR.ok
      ? ciR
      : !tasksR.ok
        ? tasksR
        : (() => {
            const rows = ciR.value;
            const last = rows[0] ?? null;
            const since = tasksR.value.length
              ? new Date(Math.min(...tasksR.value.map((t) => new Date(t.active_from).getTime())))
              : null;
            const from = toDateString(dayNumber(today) - (DASHBOARD_LIMITS.adherence_days - 1));
            const adherence = computeAdherence(
              tasksR.value.map((t) => ({
                item_key: t.item_key,
                label: t.label,
                frequency: t.frequency,
                target_count: t.target_count,
              })),
              checkInsForTasks,
              from,
              today,
            );
            return {
              ok: true as const,
              value: {
                last: last
                  ? {
                      id: last.id,
                      check_in_date: last.check_in_date,
                      wellbeing_score: last.wellbeing_score,
                      source: last.source,
                    }
                  : null,
                streak_days: checkInStreak(
                  rows.map((r) => r.check_in_date),
                  today,
                ),
                next_due_date: nextCheckInDue(
                  last?.check_in_date ?? null,
                  since ? utcDate(since) : null,
                  config.CHECKIN_REMINDER_AFTER_DAYS,
                ),
                overdue: isCheckInOverdue({
                  lastCheckInDate: last?.check_in_date ?? null,
                  tasksSince: since,
                  today,
                  afterDays: config.CHECKIN_REMINDER_AFTER_DAYS,
                }),
                adherence_28d: {
                  from: adherence.from,
                  to: adherence.to,
                  overall_pct: adherence.overall_pct,
                  expected_total: adherence.expected_total,
                  done_total: adherence.done_total,
                  check_in_count: adherence.check_in_count,
                },
              },
            };
          })();

    const stageSection: Outcome<unknown> = !stageR.ok
      ? stageR
      : {
          ok: true,
          value: (() => {
            const s = stageR.value;
            return {
              ...stageText((s?.current_state as RroState | undefined) ?? null),
              goal: s?.goal ?? null,
              entered_at: s?.entered_at ?? null,
              review_pending: s ? reviewPending(s) : false,
            };
          })(),
        };

    // The health map block: its own per-section status stays inside it; the dashboard section is
    // unavailable when the map could not be built at all or any of its parts is.
    const hmInnerBad = hmR.ok ? Object.entries(hmR.value.unavailable_reasons)[0] : undefined;
    const hmSection: Outcome<unknown> = !hmR.ok
      ? hmR
      : {
          ok: true,
          value: {
            generated_at: hmR.value.generated_at,
            overall: hmR.value.overall,
            domains: hmR.value.domains,
            sections_status: hmR.value.sections_status,
            unavailable_reasons: hmR.value.unavailable_reasons,
          },
        };

    const outcomes: Record<DashboardSection, Outcome<unknown>> = {
      stage: stageSection,
      care_team: teamR,
      health_map: hmSection,
      care_plan: carePlanSection,
      tasks: tasksSection,
      check_ins: checkInsSection,
      reports: reportsR,
      readings: readingsR,
      bookings: bookingsR,
      notifications: notifR,
      consent: consentR,
    };

    const sections_status = {} as Record<DashboardSection, Status>;
    const unavailable_reasons: Partial<Record<DashboardSection, string>> = {};
    const sections: Partial<Record<DashboardSection, unknown>> = {};
    for (const name of DASHBOARD_SECTIONS) {
      const o = outcomes[name];
      sections[name] = o.ok ? o.value : null;
      if (name === 'health_map' && o.ok && hmInnerBad) {
        sections_status[name] = 'unavailable';
        unavailable_reasons[name] = hmInnerBad[1] as string;
        continue;
      }
      sections_status[name] = o.ok ? 'ok' : 'unavailable';
      if (!o.ok) unavailable_reasons[name] = o.reason;
    }

    await this.audit(
      caller,
      profileId,
      request,
      startedAt,
      sections_status,
      'dashboard.read.sections',
    );

    return {
      view: 'owner' as const,
      generated_at: now.toISOString(),
      profile: {
        id: profile.id,
        display_name: [profile.first_name, profile.last_name].filter(Boolean).join(' '),
        first_name: profile.first_name,
        last_name: profile.last_name,
        relation: profile.relation,
        is_self: profile.is_self,
        avatar_url: profile.avatar_url,
      },
      ...sections,
      sections_status,
      unavailable_reasons,
    };
  }

  // ───────────────────────── account level ─────────────────────────

  /**
   * The profile switcher: every ACTIVE profile of the caller's account with a one-line status,
   * read with a fixed set of queries (profiles, stages, tasks, recent check-ins, last check-ins),
   * however many profiles there are.
   */
  async list(caller: DashboardCaller, request: DashboardRequestInfo, now: Date = new Date()) {
    const startedAt = Date.now();
    const today = utcDate(now);
    const [account] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.auth_id, caller.authId))
      .limit(1);

    const rows = account
      ? await db
          .select()
          .from(profiles)
          .where(and(eq(profiles.account_user_id, account.id), eq(profiles.status, 'active')))
          .orderBy(desc(profiles.is_self), asc(profiles.created_at), asc(profiles.id))
      : [];
    const ids = rows.map((p) => p.id);

    const stages = attempt('stage', async () =>
      ids.length ? db.select().from(rro_state).where(inArray(rro_state.profile_id, ids)) : [],
    );
    const tasks = attempt('tasks', async () =>
      ids.length
        ? db
            .select()
            .from(care_plan_task)
            .where(
              and(inArray(care_plan_task.profile_id, ids), eq(care_plan_task.status, 'active')),
            )
            .orderBy(asc(care_plan_task.item_key))
        : [],
    );
    const recent = attempt('check_ins', async () =>
      ids.length
        ? db
            .select()
            .from(care_plan_check_in)
            .where(
              and(
                inArray(care_plan_check_in.profile_id, ids),
                gte(
                  care_plan_check_in.check_in_date,
                  toDateString(dayNumber(today) - (TASK_LOOKBACK_DAYS - 1)),
                ),
              ),
            )
        : [],
    );
    const lasts = attempt('check_ins', async () =>
      ids.length
        ? db
            .select({
              profile_id: care_plan_check_in.profile_id,
              d: sql<string>`max(${care_plan_check_in.check_in_date})::text`,
            })
            .from(care_plan_check_in)
            .where(inArray(care_plan_check_in.profile_id, ids))
            .groupBy(care_plan_check_in.profile_id)
        : [],
    );
    const [stagesR, tasksR, recentR, lastsR] = await Promise.all([stages, tasks, recent, lasts]);

    const stageBy = new Map((stagesR.ok ? stagesR.value : []).map((s) => [s.profile_id, s]));
    const lastBy = new Map((lastsR.ok ? lastsR.value : []).map((l) => [l.profile_id, l.d]));
    const tasksBy = new Map<string, (typeof care_plan_task.$inferSelect)[]>();
    for (const t of tasksR.ok ? tasksR.value : []) {
      tasksBy.set(t.profile_id, [...(tasksBy.get(t.profile_id) ?? []), t]);
    }
    const ciBy = new Map<
      string,
      Array<{ check_in_date: string; entries: Array<{ item_key: string; done_count: number }> }>
    >();
    for (const c of recentR.ok ? recentR.value : []) {
      ciBy.set(c.profile_id, [
        ...(ciBy.get(c.profile_id) ?? []),
        {
          check_in_date: c.check_in_date,
          entries: c.entries as Array<{ item_key: string; done_count: number }>,
        },
      ]);
    }

    const profilesOut = rows.map((p) => {
      const s = stageBy.get(p.id) ?? null;
      const mine = tasksBy.get(p.id) ?? [];
      const classified =
        tasksR.ok && recentR.ok
          ? classifyTasks(
              mine.map((t) => ({
                item_key: t.item_key,
                label: t.label,
                frequency: t.frequency,
                target_count: t.target_count,
                active_from_day: day(t.active_from) as string,
              })),
              ciBy.get(p.id) ?? [],
              today,
            )
          : null;
      const next = classified ? (nextTasks(classified, 1)[0] ?? null) : null;
      const lastDate = lastsR.ok ? (lastBy.get(p.id) ?? null) : null;
      const since = mine.length
        ? new Date(Math.min(...mine.map((t) => new Date(t.active_from).getTime())))
        : null;
      return {
        profile_id: p.id,
        display_name: [p.first_name, p.last_name].filter(Boolean).join(' '),
        relation: p.relation,
        is_self: p.is_self,
        stage: stagesR.ok
          ? (() => {
              const t = stageText((s?.current_state as RroState | undefined) ?? null);
              return { key: t.key, label: t.label };
            })()
          : null,
        review_pending: stagesR.ok ? (s ? reviewPending(s) : false) : null,
        next_task: next
          ? { item_key: next.item_key, label: next.label, bucket: next.bucket }
          : null,
        task_counts: classified
          ? (({ overdue, due_today, upcoming }) => ({ overdue, due_today, upcoming }))(
              countTasks(classified),
            )
          : null,
        last_check_in_date: lastsR.ok ? lastDate : null,
        check_in_overdue: lastsR.ok
          ? isCheckInOverdue({
              lastCheckInDate: lastDate,
              tasksSince: since,
              today,
              afterDays: config.CHECKIN_REMINDER_AFTER_DAYS,
            })
          : null,
      };
    });

    const outcomes: Record<DashboardAccountSection, Outcome<unknown>> = {
      profiles: { ok: true, value: null },
      stage: stagesR,
      tasks: tasksR.ok && recentR.ok ? { ok: true, value: null } : tasksR.ok ? recentR : tasksR,
      check_ins: lastsR.ok && recentR.ok ? { ok: true, value: null } : lastsR.ok ? recentR : lastsR,
    };
    const sections_status = {} as Record<DashboardAccountSection, Status>;
    const unavailable_reasons: Partial<Record<DashboardAccountSection, string>> = {};
    for (const name of DASHBOARD_ACCOUNT_SECTIONS) {
      const o = outcomes[name];
      sections_status[name] = o.ok ? 'ok' : 'unavailable';
      if (!o.ok) unavailable_reasons[name] = o.reason;
    }

    await this.auditAccount(caller, ids, request, startedAt, sections_status);

    return {
      generated_at: now.toISOString(),
      profiles: profilesOut,
      sections_status,
      unavailable_reasons,
    };
  }

  // ───────────────────────── readers ─────────────────────────

  /** A route of ai-content or booking-service that applies its own access rules, called as the owner. */
  private async userRoute<T>(
    base: string,
    path: string,
    request: DashboardRequestInfo,
  ): Promise<{ data: T; meta: Record<string, unknown>; pagination?: Record<string, unknown> }> {
    if (!request.authorization) throw Object.assign(new Error('no token'), { status: 401 });
    const response = await this.fetcher(`${base}${path}`, {
      headers: {
        Authorization: request.authorization,
        ...(request.correlationId ? { 'X-Correlation-ID': request.correlationId } : {}),
      },
      signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw Object.assign(new Error(`upstream ${response.status}`), { status: response.status });
    }
    const body = (await response.json()) as {
      data: T;
      meta?: Record<string, unknown>;
      pagination?: Record<string, unknown>;
    };
    return { data: body.data, meta: body.meta ?? {}, pagination: body.pagination };
  }

  private async readReports(profileId: string, request: DashboardRequestInfo) {
    const list = await this.userRoute<
      Array<{
        id: string;
        title: string | null;
        document_type: string;
        reported_at: string | null;
        created_at: string;
        processing_status: string;
      }>
    >(
      config.AI_CONTENT_SERVICE_URL,
      `/profiles/${profileId}/reports?limit=${DASHBOARD_LIMITS.reports}`,
      request,
    );
    return {
      total: typeof list.meta.total === 'number' ? list.meta.total : list.data.length,
      items: list.data.map((r) => ({
        id: r.id,
        name: r.title,
        type: r.document_type,
        date: r.reported_at ?? r.created_at,
        status: r.processing_status,
      })),
    };
  }

  private async readHighlights(profileId: string, subject: string, request: DashboardRequestInfo) {
    const res = await this.userRoute<{
      panels: Array<{ markers: Parameters<typeof pickHighlights>[0][number]['markers'] }>;
    }>(config.AI_CONTENT_SERVICE_URL, `/profiles/${profileId}/benchmarks${subject}`, request);
    return { highlights: pickHighlights(res.data.panels ?? [], DASHBOARD_LIMITS.readings) };
  }

  private async readBookings(profileId: string, request: DashboardRequestInfo) {
    const res = await this.userRoute<
      Array<{
        id: string;
        title: string | null;
        session_type: string;
        status: string;
        start_time: string;
        end_time: string;
        timezone: string;
        is_virtual: boolean;
        provider_id: string;
      }>
    >(
      config.BOOKING_SERVICE_URL,
      `/bookings?profileId=${profileId}&timeframe=upcoming&limit=${DASHBOARD_LIMITS.bookings}`,
      request,
    );
    const total = res.pagination?.total;
    return {
      total: typeof total === 'number' ? total : res.data.length,
      items: res.data.map((b) => ({
        id: b.id,
        title: b.title,
        session_type: b.session_type,
        status: b.status,
        start_time: b.start_time,
        end_time: b.end_time,
        timezone: b.timezone,
        is_virtual: b.is_virtual,
        provider_id: b.provider_id,
      })),
    };
  }

  /** The active members, by display name and role only. */
  private async readTeam(profileId: string) {
    const rows = await db
      .select({
        role: care_team_member.role,
        is_lead: care_team_member.is_lead,
        first_name: users.first_name,
        last_name: users.last_name,
        display_name: providers.display_name,
        business_name: providers.business_name,
      })
      .from(care_team_member)
      .innerJoin(users, eq(users.id, care_team_member.provider_user_id))
      .leftJoin(providers, eq(providers.user_id, care_team_member.provider_user_id))
      .where(and(eq(care_team_member.profile_id, profileId), eq(care_team_member.status, 'active')))
      .orderBy(desc(care_team_member.is_lead), asc(care_team_member.created_at));
    const members = rows.map((m) => ({
      name: m.display_name ?? m.business_name ?? `${m.first_name} ${m.last_name}`,
      role: m.role,
      is_lead: m.is_lead,
    }));
    return { lead: members.find((m) => m.is_lead) ?? null, members };
  }

  /** The active plan in effect: its approved version. Drafts are the team's and are never read here. */
  private async readPlan(profileId: string) {
    const [plan] = await db
      .select()
      .from(care_plans)
      .where(and(eq(care_plans.profile_id, profileId), eq(care_plans.status, 'active')))
      .limit(1);
    if (!plan) {
      return {
        status: 'none' as const,
        plan_id: null,
        version: null,
        title: null,
        approved_at: null,
        items_count: 0,
      };
    }
    const [v] = await db
      .select()
      .from(care_plan_versions)
      .where(
        and(
          eq(care_plan_versions.care_plan_id, plan.id),
          eq(care_plan_versions.version, plan.current_version),
          eq(care_plan_versions.status, 'approved'),
        ),
      )
      .limit(1);
    if (!v) {
      return {
        status: 'none' as const,
        plan_id: plan.id,
        version: null,
        title: null,
        approved_at: null,
        items_count: 0,
      };
    }
    return {
      status: 'approved' as const,
      plan_id: plan.id,
      version: v.version,
      title: v.title,
      approved_at: v.approved_at,
      items_count: Array.isArray(v.items) ? v.items.length : 0,
    };
  }

  /**
   * Notifications the family may read (rows for the care team are not theirs), counted. There is
   * no read marker on a notification yet (G113), so the unread count cannot be given.
   */
  private async readNotifications(profileId: string, now: Date) {
    const since = new Date(now.getTime() - DASHBOARD_LIMITS.notification_days * 86_400_000);
    const visible = and(
      eq(notification_log.profile_id, profileId),
      sql`COALESCE(${notification_log.metadata}->>'audience', '') <> 'care_team'`,
    );
    const [row] = await db
      .select({
        total: sql<number>`count(*)::int`,
        recent: sql<number>`count(*) FILTER (WHERE ${notification_log.created_at} >= ${since.toISOString()}::timestamptz)::int`,
      })
      .from(notification_log)
      .where(visible);
    return {
      total_count: row?.total ?? 0,
      recent_count: row?.recent ?? 0,
      recent_days: DASHBOARD_LIMITS.notification_days,
      unread_count: null,
      unread_tracked: false as const,
    };
  }

  // ───────────────────────── audit ─────────────────────────

  private async audit(
    caller: DashboardCaller,
    profileId: string,
    request: DashboardRequestInfo,
    startedAt: number,
    status: Record<DashboardSection, Status>,
    action: string,
  ) {
    try {
      await db.insert(phi_access_log).values({
        actor_id: caller.authId,
        actor_role: caller.roles[0] ?? null,
        profile_id: profileId,
        action,
        resource_type: 'dashboard',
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
        detail: {
          view: 'owner',
          sections_returned: DASHBOARD_SECTIONS.filter((s) => status[s] === 'ok'),
          sections_status: status,
        },
      });
    } catch (error) {
      logger.error({ error, profileId }, 'Dashboard PHI audit write failed');
    }
  }

  /** One row per profile listed: an access review is per patient. */
  private async auditAccount(
    caller: DashboardCaller,
    profileIds: string[],
    request: DashboardRequestInfo,
    startedAt: number,
    status: Record<DashboardAccountSection, Status>,
  ) {
    if (profileIds.length === 0) return;
    try {
      await db.insert(phi_access_log).values(
        profileIds.map((profileId) => ({
          actor_id: caller.authId,
          actor_role: caller.roles[0] ?? null,
          profile_id: profileId,
          action: 'dashboard.account.read',
          resource_type: 'dashboard',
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
          detail: { view: 'owner', profiles_listed: profileIds.length, sections_status: status },
        })),
      );
    } catch (error) {
      logger.error({ error }, 'Dashboard account PHI audit write failed');
    }
  }
}
