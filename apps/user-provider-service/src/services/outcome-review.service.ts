import { AppError, ConflictError, ForbiddenError, NotFoundError } from '@longeny/errors';
import {
  type OutcomeReviewDecision,
  RRO_DOMAINS,
  type RroDomain,
  type RroDomainStatus,
} from '@longeny/types';
import { createLogger } from '@longeny/utils';
import { and, asc, desc, eq, gte } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  care_outcome_review,
  care_plan_check_in,
  care_plans,
  care_team_audit,
  profile_outcome,
  reassessment_trigger,
  rro_domain_state,
  rro_state,
} from '../db/schema.js';
import { dayNumber, toDateString } from './adherence.js';
import { loadAdherence, toOutcomeView } from './adherence.service.js';
import type { CareTeamActor, CareTeamService } from './care-team.service.js';
import { utcDate } from './check-in.service.js';
import { type Caller, resolveProfileActor } from './profile-actor.js';
import { toReassessmentView } from './reassessment.service.js';
import { lockRroState, openRedFlags } from './red-flag-gate.js';
import type { TransitionReviewService } from './transition-review.service.js';

const logger = createLogger('outcome-review');

/** The window the adherence figure covers: the four weeks up to the review. */
export const REVIEW_WINDOW_DAYS = 28;
/** How many recent outcome rows the review shows. */
const OUTCOME_ROWS = 6;

/** Worst first. A domain that moved to a lower rank than its baseline improved. */
const STATUS_RANK: Partial<Record<RroDomainStatus, number>> = {
  optimise: 0,
  restore: 1,
  reverse: 2,
  acute: 3,
};

export function trend(baseline: RroDomainStatus | null, current: RroDomainStatus | null) {
  if (!baseline || !current) return null;
  const b = STATUS_RANK[baseline];
  const c = STATUS_RANK[current];
  if (b === undefined || c === undefined) return null;
  if (c < b) return 'improved' as const;
  if (c > b) return 'worse' as const;
  return 'unchanged' as const;
}

export function toReviewView(row: typeof care_outcome_review.$inferSelect) {
  return {
    id: row.id,
    profile_id: row.profile_id,
    decision: row.decision as OutcomeReviewDecision,
    note: row.note,
    reviewed_by_user_id: row.reviewed_by_user_id,
    rro_state: row.rro_state,
    plan_version: row.plan_version,
    review_point: row.review_point,
    resolved_reassessment_id: row.resolved_reassessment_id,
    created_at: row.created_at,
  };
}

/** Consecutive check-in days ending at the latest check-in, only while that is today or yesterday. */
export function checkInStreak(dates: string[], today: string) {
  const unique = [...new Set(dates)].sort().reverse();
  const last = unique[0] ?? null;
  if (!last || dayNumber(today) - dayNumber(last) > 1) return { current_days: 0, last };
  let run = 1;
  for (let i = 1; i < unique.length; i++) {
    if (dayNumber(unique[i - 1] as string) - dayNumber(unique[i] as string) === 1) run++;
    else break;
  }
  return { current_days: run, last };
}

/**
 * OutcomeReviewService — what the lead physician looks at to review a patient's outcomes at a
 * review point (framework section 12 step 9, "review, adjust and optimise"), and the decision
 * recorded afterwards.
 *
 * Reading: active care team members and admins (the account holder is told nothing: 403).
 * Deciding: the active lead only. A decision is a record; it never moves the stage (that is
 * the physician confirm, `POST /profiles/{id}/rro-state/confirm`). It is not blocked by an open
 * red flag: `step_back_review` is exactly what a flagged patient needs.
 */
export class OutcomeReviewService {
  constructor(
    private readonly careTeam: CareTeamService,
    private readonly transitionReview: TransitionReviewService,
  ) {}

  /** Everything the physician looks at, read from the database and the transition-review service. */
  private async assemble(profileId: string, historyCount: number, now = new Date()) {
    const today = utcDate(now);
    const from = toDateString(dayNumber(today) - (REVIEW_WINDOW_DAYS - 1));

    const [state] = await db
      .select()
      .from(rro_state)
      .where(eq(rro_state.profile_id, profileId))
      .limit(1);
    if (!state) throw new NotFoundError('RRO state');

    const [domainRows, flags, outcomes, adherence, checkInDates, pending, reviews, plan] =
      await Promise.all([
        db
          .select()
          .from(rro_domain_state)
          .where(eq(rro_domain_state.profile_id, profileId))
          .orderBy(asc(rro_domain_state.domain)),
        openRedFlags(db, profileId),
        db
          .select()
          .from(profile_outcome)
          .where(eq(profile_outcome.profile_id, profileId))
          .orderBy(desc(profile_outcome.period_end), desc(profile_outcome.period_start))
          .limit(OUTCOME_ROWS),
        loadAdherence(profileId, from, today),
        db
          .select({ d: care_plan_check_in.check_in_date })
          .from(care_plan_check_in)
          .where(
            and(
              eq(care_plan_check_in.profile_id, profileId),
              gte(care_plan_check_in.check_in_date, toDateString(dayNumber(today) - 120)),
            ),
          ),
        db
          .select()
          .from(reassessment_trigger)
          .where(
            and(
              eq(reassessment_trigger.profile_id, profileId),
              eq(reassessment_trigger.status, 'pending'),
            ),
          )
          .orderBy(asc(reassessment_trigger.created_at), asc(reassessment_trigger.id)),
        db
          .select()
          .from(care_outcome_review)
          .where(eq(care_outcome_review.profile_id, profileId))
          .orderBy(desc(care_outcome_review.created_at), desc(care_outcome_review.id))
          .limit(historyCount),
        db
          .select({ current_version: care_plans.current_version })
          .from(care_plans)
          .where(and(eq(care_plans.profile_id, profileId), eq(care_plans.status, 'active')))
          .limit(1),
      ]);

    // The transition review and the latest classification come from ai-content. A review page
    // that cannot reach it still shows everything else, and says so.
    let review: Awaited<ReturnType<TransitionReviewService['compute']>> | null = null;
    let latest:
      | Awaited<
          ReturnType<TransitionReviewService['fetchClassifications']>
        >['classifications'][number]
      | null = null;
    let unavailable: string | null = null;
    try {
      review = await this.transitionReview.compute(profileId, now);
      const evidence = await this.transitionReview.fetchClassifications(profileId, 1);
      latest = evidence.classifications[0] ?? null;
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      unavailable = error.code;
      logger.warn({ profileId, code: error.code }, 'Outcome review assembled without ai-content');
    }

    const confirmed = new Map(domainRows.map((r) => [r.domain as RroDomain, r]));
    const domains = RRO_DOMAINS.filter((d) => confirmed.has(d) || latest?.domains[d]).map((d) => {
      const row = confirmed.get(d);
      const cls = latest?.domains[d] ?? null;
      const currentStatus = (cls?.status ?? row?.status ?? null) as RroDomainStatus | null;
      return {
        domain: d,
        baseline_status: row?.baseline_status ?? null,
        confirmed: row ? { score: row.score, status: row.status } : null,
        latest_classification: cls ? { score: cls.score, status: cls.status } : null,
        status_90d: row?.status_90d ?? null,
        goal_status: row?.goal_status ?? null,
        trend_vs_baseline: trend(row?.baseline_status ?? null, currentStatus),
      };
    });

    const streak = checkInStreak(
      checkInDates.map((c) => c.d),
      today,
    );

    return {
      profile_id: profileId,
      evaluated_at: now.toISOString(),
      current_state: state.current_state,
      review_required: state.review_required,
      plan_version: plan[0]?.current_version ?? null,
      outcomes: outcomes.map(toOutcomeView),
      adherence: {
        from: adherence.from,
        to: adherence.to,
        days: adherence.days,
        overall_pct: adherence.overall_pct,
        check_in_count: adherence.check_in_count,
        expected_total: adherence.expected_total,
        done_total: adherence.done_total,
      },
      check_in_streak: {
        current_days: streak.current_days,
        last_check_in_date: streak.last,
        check_ins_in_window: adherence.check_in_count,
      },
      classification: latest
        ? {
            available: true as const,
            id: latest.id,
            created_at: latest.created_at,
            config_version: latest.config_version,
            suggested_state: latest.suggested_state,
          }
        : { available: false as const, reason: unavailable ?? 'no_classification' },
      domains,
      transition_review: review
        ? {
            outcome: review.review.outcome,
            forward_target: review.review.forward?.target ?? null,
            meets_suggested_criteria: review.review.forward?.meets_suggested_criteria ?? false,
            step_back_target: review.review.step_back?.target ?? null,
            blocked_by_count: review.review.blocked_by.length,
            criteria_version: review.review.basis.criteria_version,
          }
        : { unavailable: true as const, reason: unavailable },
      open_red_flags: flags.map((f) => ({
        id: f.id,
        flag_key: f.flag_key,
        source: f.source,
        raised_at: f.raised_at,
      })),
      reassessments: { pending_count: pending.length, pending: pending.map(toReassessmentView) },
      reviews: reviews.map(toReviewView),
    };
  }

  async get(caller: Caller, profileId: string, historyCount: number) {
    const actor = await resolveProfileActor(caller, profileId);
    if (!actor.membership && !actor.isAdmin) {
      throw new ForbiddenError('Only the care team can see the outcome review');
    }
    return this.assemble(profileId, historyCount);
  }

  async create(
    caller: CareTeamActor,
    profileId: string,
    input: { decision: OutcomeReviewDecision; note: string; reassessment_id?: string },
  ) {
    const lead = await this.careTeam.resolveActiveLead(
      caller,
      profileId,
      'record an outcome review',
    );
    // What the lead is shown now is what is stored: computed before the lock so a slow ai-content holds nothing.
    const shown = await this.assemble(profileId, 0);
    const reviewPoint = {
      evaluated_at: shown.evaluated_at,
      current_state: shown.current_state,
      plan_version: shown.plan_version,
      adherence_pct: shown.adherence.overall_pct,
      adherence_window: { from: shown.adherence.from, to: shown.adherence.to },
      check_in_count: shown.adherence.check_in_count,
      check_in_streak_days: shown.check_in_streak.current_days,
      classification_id: shown.classification.available ? shown.classification.id : null,
      transition_outcome:
        'outcome' in shown.transition_review ? shown.transition_review.outcome : null,
      open_red_flag_ids: shown.open_red_flags.map((f) => f.id),
      reassessment_pending: shown.reassessments.pending_count,
      domains: shown.domains.map((d) => ({
        domain: d.domain,
        baseline_status: d.baseline_status,
        status: d.latest_classification?.status ?? d.confirmed?.status ?? null,
        trend_vs_baseline: d.trend_vs_baseline,
      })),
    };

    return db.transaction(async (tx) => {
      const state = await lockRroState(tx, profileId, 'share');
      await this.careTeam.assertStillActiveLead(tx, profileId, lead.actorUserId);

      let reassessment: typeof reassessment_trigger.$inferSelect | null = null;
      if (input.reassessment_id) {
        const [row] = await tx
          .select()
          .from(reassessment_trigger)
          .where(
            and(
              eq(reassessment_trigger.id, input.reassessment_id),
              eq(reassessment_trigger.profile_id, profileId),
            ),
          )
          .for('update')
          .limit(1);
        if (!row) throw new NotFoundError('Reassessment');
        if (row.status === 'done') {
          throw new ConflictError('This reassessment is already done', 'ALREADY_DONE');
        }
        reassessment = row;
      }

      const [created] = await tx
        .insert(care_outcome_review)
        .values({
          profile_id: profileId,
          decision: input.decision,
          note: input.note,
          reviewed_by_user_id: lead.actorUserId,
          rro_state: state.current_state,
          plan_version: shown.plan_version,
          review_point: reviewPoint,
          resolved_reassessment_id: reassessment?.id ?? null,
        })
        .returning();
      if (!created) throw new Error('care_outcome_review insert returned no row');

      if (reassessment) {
        await tx
          .update(reassessment_trigger)
          .set({
            status: 'done',
            done_at: new Date(),
            done_by_user_id: lead.actorUserId,
            done_note: `Closed by outcome review ${created.id}`,
            resolved_by_review_id: created.id,
          })
          .where(eq(reassessment_trigger.id, reassessment.id));
      }

      await tx.insert(care_team_audit).values({
        membership_id: lead.membership.id,
        profile_id: profileId,
        action: 'outcome_review',
        actor_user_id: lead.actorUserId,
        metadata: {
          review_id: created.id,
          decision: input.decision,
          note: input.note,
          rro_state: state.current_state,
          resolved_reassessment_id: reassessment?.id ?? null,
        },
      });
      return toReviewView(created);
    });
  }
}
