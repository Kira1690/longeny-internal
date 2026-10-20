import { ConflictError, ForbiddenError, NotFoundError } from '@longeny/errors';
import type { ReassessmentReason } from '@longeny/types';
import { createLogger } from '@longeny/utils';
import { and, desc, eq, inArray, max, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  care_outcome_review,
  care_team_audit,
  profiles,
  reassessment_trigger,
  rro_domain_state,
  rro_state,
  rro_transition,
} from '../db/schema.js';
import type { CareTeamActor, CareTeamService } from './care-team.service.js';
import { type Caller, assertUuid, resolveProfileActor } from './profile-actor.js';
import type { ProfileService } from './profile.service.js';
import type { TransitionReviewService } from './transition-review.service.js';

const logger = createLogger('reassessment');

type Q = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
type TriggerRow = typeof reassessment_trigger.$inferSelect;

export function toReassessmentView(row: TriggerRow) {
  return {
    id: row.id,
    profile_id: row.profile_id,
    reason: row.reason,
    source_ref: row.source_ref,
    status: row.status,
    created_at: row.created_at,
    done_at: row.done_at,
    done_by_user_id: row.done_by_user_id,
    done_note: row.done_note,
    resolved_by_review_id: row.resolved_by_review_id,
  };
}

/**
 * Queue a reassessment for the care team. Idempotent: while one is PENDING for the same profile
 * and reason, a further event queues nothing; once it is done the next event queues a new one.
 * The database decides (partial unique index), so two instances racing still produce one row.
 */
export async function queueReassessment(
  profileId: string,
  reason: ReassessmentReason,
  sourceRef: string,
  q: Q = db,
): Promise<{ queued: boolean; id: string | null }> {
  const [row] = await q
    .insert(reassessment_trigger)
    .values({ profile_id: profileId, reason, source_ref: sourceRef })
    .onConflictDoNothing()
    .returning({ id: reassessment_trigger.id });
  return { queued: Boolean(row), id: row?.id ?? null };
}

/** Best effort wrapper for the code paths that must never fail because of the trigger. */
export async function queueReassessmentQuietly(
  profileId: string,
  reason: ReassessmentReason,
  sourceRef: string,
) {
  try {
    return await queueReassessment(profileId, reason, sourceRef);
  } catch (error) {
    logger.error({ error, profileId, reason }, 'Reassessment trigger could not be queued');
    return { queued: false, id: null };
  }
}

export interface ScanResult {
  as_of: string;
  observation_period_days: number | null;
  /** Active profiles past intake. */
  evaluated: number;
  /** Observation period elapsed since the reference instant. */
  due: number;
  queued: number;
  /** Due, but a pending trigger already exists or this period was queued before. */
  already_queued: number;
  not_due: number;
  /** Past intake but nothing to count the period from (no confirmed transition, review or baseline). */
  no_reference: number;
}

/**
 * ReassessmentService — the queue of formal reassessments (framework section 12 step 9, F8).
 *
 * Queued by: a check-in (user-provider, direct), a completed report (ai-content, over HMAC), and
 * the observation-period scan (a job, over HMAC; there is no scheduler in this repo, so a cron
 * must call `POST /internal/reassessment-scan` daily). Seen and closed by the care team: the
 * team and admins read, the active lead closes. The account holder sees none of it.
 */
export class ReassessmentService {
  constructor(
    private readonly careTeam: CareTeamService,
    private readonly profileService: ProfileService,
    private readonly transitionReview: TransitionReviewService,
  ) {}

  private requireTeamOrAdmin(actor: Awaited<ReturnType<typeof resolveProfileActor>>) {
    if (!actor.membership && !actor.isAdmin) {
      throw new ForbiddenError('Only the care team can see reassessments');
    }
  }

  async list(caller: Caller, profileId: string, status: 'pending' | 'done' | 'all') {
    const actor = await resolveProfileActor(caller, profileId);
    this.requireTeamOrAdmin(actor);
    const rows = await db
      .select()
      .from(reassessment_trigger)
      .where(
        status === 'all'
          ? eq(reassessment_trigger.profile_id, profileId)
          : and(
              eq(reassessment_trigger.profile_id, profileId),
              eq(reassessment_trigger.status, status),
            ),
      )
      .orderBy(desc(reassessment_trigger.created_at), desc(reassessment_trigger.id));
    return rows.map(toReassessmentView);
  }

  /** The active lead closes a reassessment, optionally with a note. */
  async done(caller: CareTeamActor, profileId: string, reassessmentId: string, note?: string) {
    const lead = await this.careTeam.resolveActiveLead(caller, profileId, 'close a reassessment');
    assertUuid(reassessmentId, 'reassessmentId');

    return db.transaction(async (tx) => {
      await this.careTeam.assertStillActiveLead(tx, profileId, lead.actorUserId);
      const [row] = await tx
        .select()
        .from(reassessment_trigger)
        .where(
          and(
            eq(reassessment_trigger.id, reassessmentId),
            eq(reassessment_trigger.profile_id, profileId),
          ),
        )
        .for('update')
        .limit(1);
      if (!row) throw new NotFoundError('Reassessment');
      if (row.status === 'done') {
        throw new ConflictError('This reassessment is already done', 'ALREADY_DONE');
      }
      const [done] = await tx
        .update(reassessment_trigger)
        .set({
          status: 'done',
          done_at: new Date(),
          done_by_user_id: lead.actorUserId,
          done_note: note ?? null,
        })
        .where(eq(reassessment_trigger.id, row.id))
        .returning();
      await tx.insert(care_team_audit).values({
        membership_id: lead.membership.id,
        profile_id: profileId,
        action: 'reassessment_done',
        actor_user_id: lead.actorUserId,
        metadata: {
          reassessment_id: row.id,
          reason: row.reason,
          source_ref: row.source_ref,
          note: note ?? null,
        },
      });
      return toReassessmentView(done);
    });
  }

  /** HMAC route: another service reports a trigger event. The profile must be active (404 otherwise). */
  async queueEvent(profileId: string, reason: 'new_report' | 'check_in', sourceRef: string) {
    assertUuid(profileId, 'profileId');
    await this.profileService.assertActiveProfileForService(profileId);
    const result = await queueReassessment(profileId, reason, sourceRef);
    return { profile_id: profileId, reason, source_ref: sourceRef, ...result };
  }

  /**
   * The observation-period scan: for every active profile past intake, queue a
   * `observation_period` reassessment when the period has elapsed since the later of its last
   * confirmed stage change and its last outcome review (a review restarts the period), or, with
   * neither, since its baseline was first confirmed. Idempotent per profile and period.
   *
   * `asOf` is the TEST CLOCK (HMAC route only): the real clock is `new Date()`.
   */
  async scan(asOf: Date = new Date()): Promise<ScanResult> {
    const result: ScanResult = {
      as_of: asOf.toISOString(),
      observation_period_days: null,
      evaluated: 0,
      due: 0,
      queued: 0,
      already_queued: 0,
      not_due: 0,
      no_reference: 0,
    };

    const candidates = await db
      .select({ profile_id: rro_state.profile_id })
      .from(rro_state)
      .innerJoin(profiles, eq(profiles.id, rro_state.profile_id))
      .where(sql`${rro_state.current_state} <> 'intake' AND ${profiles.status} = 'active'`);
    result.evaluated = candidates.length;
    if (candidates.length === 0) return result;
    const ids = candidates.map((c) => c.profile_id);

    // One source for the period: ai-content's active rro_domain_config (502 when unreachable).
    const evidence = await this.transitionReview.fetchClassifications(ids[0] as string, 1);
    const periodDays = evidence.config.observation_period_days;
    result.observation_period_days = periodDays;

    const [transitions, reviews, baselines] = await Promise.all([
      db
        .select({ profile_id: rro_transition.profile_id, at: max(rro_transition.created_at) })
        .from(rro_transition)
        .where(and(inArray(rro_transition.profile_id, ids), eq(rro_transition.source, 'clinician')))
        .groupBy(rro_transition.profile_id),
      db
        .select({
          profile_id: care_outcome_review.profile_id,
          at: max(care_outcome_review.created_at),
        })
        .from(care_outcome_review)
        .where(inArray(care_outcome_review.profile_id, ids))
        .groupBy(care_outcome_review.profile_id),
      db
        .select({
          profile_id: rro_domain_state.profile_id,
          at: sql<Date | null>`min(${rro_domain_state.created_at})`,
        })
        .from(rro_domain_state)
        .where(
          and(
            inArray(rro_domain_state.profile_id, ids),
            sql`${rro_domain_state.baseline_status} IS NOT NULL`,
          ),
        )
        .groupBy(rro_domain_state.profile_id),
    ]);
    const at = (rows: Array<{ profile_id: string; at: Date | string | null }>) =>
      new Map(rows.filter((r) => r.at).map((r) => [r.profile_id, new Date(r.at as Date | string)]));
    const tMap = at(transitions);
    const rMap = at(reviews);
    const bMap = at(baselines);

    for (const profileId of ids) {
      const marks = [tMap.get(profileId), rMap.get(profileId)].filter((d): d is Date => Boolean(d));
      const start =
        marks.length > 0
          ? new Date(Math.max(...marks.map((d) => d.getTime())))
          : (bMap.get(profileId) ?? null);
      if (!start) {
        result.no_reference++;
        continue;
      }
      const dueAt = start.getTime() + periodDays * 86_400_000;
      if (asOf.getTime() < dueAt) {
        result.not_due++;
        continue;
      }
      result.due++;
      const queued = await queueReassessment(
        profileId,
        'observation_period',
        `period:${start.toISOString()}`,
      );
      if (queued.queued) result.queued++;
      else result.already_queued++;
    }
    return result;
  }
}
