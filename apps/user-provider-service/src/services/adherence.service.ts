import { BadRequestError, ForbiddenError, NotFoundError } from '@longeny/errors';
import { buildPaginationMeta, createLogger } from '@longeny/utils';
import { and, desc, eq, gte, lte, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  care_plan_check_in,
  care_plan_task,
  care_plans,
  profile_outcome,
  profiles,
  rro_domain_state,
  rro_state,
} from '../db/schema.js';
import {
  type AdherenceCheckIn,
  type AdherenceResult,
  type AdherenceTask,
  computeAdherence,
  dayNumber,
  toDateString,
} from './adherence.js';
import { utcDate } from './check-in.service.js';
import { type Caller, type ProfileActor, resolveProfileActor } from './profile-actor.js';
import type { ProfileService } from './profile.service.js';

const logger = createLogger('adherence');

/** The longest window one adherence answer or outcome row may cover. */
export const MAX_WINDOW_DAYS = 366;
const DEFAULT_WINDOW_DAYS = 28;

function assertWindow(from: string, to: string, today: string) {
  if (from > to) throw new BadRequestError('from must not be after to', 'INVALID_RANGE');
  if (to > today) throw new BadRequestError('to cannot be in the future', 'INVALID_RANGE');
  const days = dayNumber(to) - dayNumber(from) + 1;
  if (days > MAX_WINDOW_DAYS) {
    throw new BadRequestError(
      `The window is ${days} days; the longest allowed is ${MAX_WINDOW_DAYS}`,
      'INVALID_RANGE',
    );
  }
}

/** Adherence for one profile and window, read from tasks and check-ins in the database. */
export async function loadAdherence(
  profileId: string,
  from: string,
  to: string,
): Promise<AdherenceResult> {
  const taskRows = await db
    .select()
    .from(care_plan_task)
    .where(and(eq(care_plan_task.profile_id, profileId), eq(care_plan_task.status, 'active')));
  const tasks: AdherenceTask[] = taskRows.map((t) => ({
    item_key: t.item_key,
    label: t.label,
    frequency: t.frequency,
    target_count: t.target_count,
  }));

  const checkInRows = await db
    .select()
    .from(care_plan_check_in)
    .where(
      and(
        eq(care_plan_check_in.profile_id, profileId),
        gte(care_plan_check_in.check_in_date, from),
        lte(care_plan_check_in.check_in_date, to),
      ),
    );
  const checkIns: AdherenceCheckIn[] = checkInRows.map((c) => ({
    check_in_date: c.check_in_date,
    entries: c.entries as AdherenceCheckIn['entries'],
  }));

  return computeAdherence(tasks, checkIns, from, to);
}

export function toOutcomeView(row: typeof profile_outcome.$inferSelect) {
  return {
    id: row.id,
    profile_id: row.profile_id,
    period_start: row.period_start,
    period_end: row.period_end,
    adherence_pct: row.adherence_pct === null ? null : Number(row.adherence_pct),
    check_in_count: row.check_in_count,
    rro_state: row.rro_state,
    domain_statuses: row.domain_statuses,
    plan_version: row.plan_version,
    computed_at: row.computed_at,
  };
}

/**
 * AdherenceService — how much of the care plan was done (V-W11-3), and the
 * per-period outcome rows the Week 13 report reads.
 *
 * Both routes are for the account holder and the active care team. An admin is
 * refused (403): adherence is derived from check-ins, which are first-hand.
 */
export class AdherenceService {
  constructor(private profileService: ProfileService) {}

  private requireParticipant(actor: ProfileActor) {
    if (!actor.isOwner && !actor.membership) {
      throw new ForbiddenError('Only the account holder or the care team can read adherence');
    }
  }

  async getAdherence(
    caller: Caller,
    profileId: string,
    query: { from?: string; to?: string },
    now = new Date(),
  ) {
    const actor = await resolveProfileActor(caller, profileId);
    this.requireParticipant(actor);

    const today = utcDate(now);
    const to = query.to ?? today;
    const from = query.from ?? toDateString(dayNumber(to) - (DEFAULT_WINDOW_DAYS - 1));
    assertWindow(from, to, today);

    const result = await loadAdherence(profileId, from, to);
    return { profile_id: profileId, ...result };
  }

  // ── Outcomes ──

  async listOutcomes(caller: Caller, profileId: string, page: number, limit: number) {
    const actor = await resolveProfileActor(caller, profileId);
    this.requireParticipant(actor);

    const [{ total }] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(profile_outcome)
      .where(eq(profile_outcome.profile_id, profileId));
    const rows = await db
      .select()
      .from(profile_outcome)
      .where(eq(profile_outcome.profile_id, profileId))
      .orderBy(desc(profile_outcome.period_end), desc(profile_outcome.period_start))
      .limit(limit)
      .offset((page - 1) * limit);
    return { data: rows.map(toOutcomeView), pagination: buildPaginationMeta(total, page, limit) };
  }

  /**
   * Compute (once) the outcome row for one profile and period. An existing row
   * is returned exactly as stored: history is never recomputed, so a later
   * correction of a check-in cannot silently rewrite a reported period.
   */
  private async computeOne(profileId: string, periodStart: string, periodEnd: string) {
    const adherence = await loadAdherence(profileId, periodStart, periodEnd);

    const [state] = await db
      .select({ current_state: rro_state.current_state })
      .from(rro_state)
      .where(eq(rro_state.profile_id, profileId))
      .limit(1);
    const domains = await db
      .select({ domain: rro_domain_state.domain, status: rro_domain_state.status })
      .from(rro_domain_state)
      .where(eq(rro_domain_state.profile_id, profileId));
    const [plan] = await db
      .select({ current_version: care_plans.current_version })
      .from(care_plans)
      .where(and(eq(care_plans.profile_id, profileId), eq(care_plans.status, 'active')))
      .limit(1);

    const [created] = await db
      .insert(profile_outcome)
      .values({
        profile_id: profileId,
        period_start: periodStart,
        period_end: periodEnd,
        adherence_pct: adherence.overall_pct === null ? null : adherence.overall_pct.toFixed(2),
        check_in_count: adherence.check_in_count,
        rro_state: state?.current_state ?? 'intake',
        domain_statuses: Object.fromEntries(domains.map((d) => [d.domain, d.status])),
        plan_version: plan?.current_version ?? null,
      })
      .onConflictDoNothing()
      .returning();
    if (created) return { row: created, created: true };

    const [existing] = await db
      .select()
      .from(profile_outcome)
      .where(
        and(
          eq(profile_outcome.profile_id, profileId),
          eq(profile_outcome.period_start, periodStart),
          eq(profile_outcome.period_end, periodEnd),
        ),
      )
      .limit(1);
    return { row: existing, created: false };
  }

  /**
   * HMAC route. With `profileId`: that profile only (404 if missing or
   * deactivated). Without: every active profile that has an active care plan task
   * or a check-in in the period. Idempotent either way.
   */
  async computeOutcomes(
    input: { periodStart: string; periodEnd: string; profileId?: string },
    now = new Date(),
  ) {
    assertWindow(input.periodStart, input.periodEnd, utcDate(now));

    if (input.profileId) {
      await this.profileService.assertActiveProfileForService(input.profileId);
      const { row, created } = await this.computeOne(
        input.profileId,
        input.periodStart,
        input.periodEnd,
      );
      return {
        period_start: input.periodStart,
        period_end: input.periodEnd,
        profiles_considered: 1,
        created: created ? 1 : 0,
        existing: created ? 0 : 1,
        outcome: toOutcomeView(row),
      };
    }

    // Profiles under a care plan, or that checked in during the period: the ones with
    // something to measure. A profile with neither gets a row only when asked for by id.
    const active = await db
      .select({ id: profiles.id })
      .from(profiles)
      .where(
        and(
          eq(profiles.status, 'active'),
          sql`(
            EXISTS (SELECT 1 FROM care_plan_task t WHERE t.profile_id = ${profiles.id} AND t.status = 'active')
            OR EXISTS (SELECT 1 FROM care_plan_check_in c WHERE c.profile_id = ${profiles.id}
                       AND c.check_in_date BETWEEN ${input.periodStart} AND ${input.periodEnd})
          )`,
        ),
      );
    let created = 0;
    let existing = 0;
    let skipped = 0;
    for (const { id } of active) {
      try {
        await this.profileService.assertActiveProfileForService(id);
        const result = await this.computeOne(id, input.periodStart, input.periodEnd);
        if (result.created) created++;
        else existing++;
      } catch (err) {
        if (err instanceof NotFoundError) {
          skipped++; // deactivated while the run was in progress
          continue;
        }
        logger.error({ err, profileId: id }, 'Outcome computation failed for one profile');
        throw err;
      }
    }
    return {
      period_start: input.periodStart,
      period_end: input.periodEnd,
      profiles_considered: active.length,
      created,
      existing,
      skipped_inactive: skipped,
    };
  }
}
