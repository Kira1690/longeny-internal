import { AppError, ConflictError, NotFoundError } from '@longeny/errors';
import {
  RRO_DOMAINS,
  RRO_DOMAIN_STATUSES,
  type RroDomain,
  type RroDomainScore,
  type RroDomainStatus,
  type RroState,
  type TransitionReview,
  isRedFlagStepBackFrom,
  reviewSupportsTarget,
} from '@longeny/types';
import { ServiceCallError, createLogger, createServiceClient } from '@longeny/utils';
import type { RroConfirmInput } from '@longeny/validators';
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { config } from '../config/index.js';
import { db } from '../db/index.js';
import { care_team_audit, rro_domain_state, rro_state } from '../db/schema.js';
import type { CareTeamActor, CareTeamService } from './care-team.service.js';
import type { ProfileService } from './profile.service.js';
import {
  assertNoOpenRedFlags,
  isClinicalReviewRequired,
  openRedFlags,
  recordBlockedAttempt,
} from './red-flag-gate.js';
import type { RroDomainService } from './rro-domain.service.js';
import type { TransitionReviewService } from './transition-review.service.js';

const logger = createLogger('rro-confirm');

/** How long to wait for ai-content before answering 502 and changing nothing. */
const AI_CONTENT_TIMEOUT_MS = 5_000;

/** The slice of the HMAC client the confirm needs; ai-content in production. */
export interface ClassificationClient {
  get<T>(path: string): Promise<T>;
}

/** What ai-content hands back for one stored classification. */
const classificationSchema = z.object({
  id: z.string().uuid(),
  profile_id: z.string().uuid(),
  suggested_state: z.enum(['intake', 'reverse', 'restore', 'optimise']).nullable(),
  domain_scores: z
    .object({
      domains: z.record(
        z.enum(RRO_DOMAINS),
        z.object({
          score: z.number().int().min(0).max(4).nullable(),
          status: z.enum(RRO_DOMAIN_STATUSES),
        }),
      ),
    })
    .passthrough()
    .nullable(),
});
type Classification = z.infer<typeof classificationSchema>;

interface DomainDecision {
  domain: RroDomain;
  status: RroDomainStatus;
  score: RroDomainScore | null;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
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

/**
 * The physician-confirm gate (framework section 13): the AI recommends, the lead physician
 * confirms, the platform updates. This is the only code path that moves a stage or sets a
 * domain baseline.
 *
 * One database transaction covers the stage, the transition row, every domain row and its
 * transition rows, the baselines and the cleared suggestion; either all of it happens or none.
 * The only network call (reading the classification from ai-content) happens BEFORE the
 * transaction, so a slow or dead ai-content cannot hold a lock, and failing it changes nothing.
 */
export class RroConfirmService {
  constructor(
    private readonly careTeam: CareTeamService,
    private readonly profileService: ProfileService,
    private readonly rroDomain: RroDomainService,
    private readonly transitionReview: TransitionReviewService,
    private readonly aiContent: ClassificationClient = createServiceClient(
      'user-provider-service',
      config.AI_CONTENT_SERVICE_URL,
      config.HMAC_SECRET,
    ),
  ) {}

  /** The classification, or null when none is cited. 404 for another profile's row, 502 if unreachable. */
  private async fetchClassification(
    profileId: string,
    classificationId: string | undefined,
  ): Promise<Classification | null> {
    if (!classificationId) return null;
    try {
      const res = await withTimeout(
        this.aiContent.get<{ data: unknown }>(
          `/internal/classifications/${classificationId}?profileId=${profileId}`,
        ),
        AI_CONTENT_TIMEOUT_MS,
      );
      const parsed = classificationSchema.safeParse(res.data);
      if (!parsed.success) {
        logger.error({ profileId, classificationId, issues: parsed.error.issues }, 'Bad shape');
        throw new AppError(
          'ai-content returned a classification this service cannot read',
          502,
          'AI_CONTENT_INVALID_RESPONSE',
        );
      }
      return parsed.data;
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (error instanceof ServiceCallError && (error.status === 404 || error.status === 400)) {
        throw new NotFoundError('Classification');
      }
      logger.error({ error, profileId, classificationId }, 'ai-content classification read failed');
      throw new AppError(
        'The classification could not be read from ai-content; nothing was changed',
        502,
        'AI_CONTENT_UNAVAILABLE',
      );
    }
  }

  /** The classification's domains, overridden per domain by what the lead sent. */
  private mergeDomains(
    classification: Classification | null,
    lead: RroConfirmInput['domains'],
  ): { decisions: DomainDecision[]; modified: RroDomain[] } {
    const byDomain = new Map<RroDomain, DomainDecision>();
    const fromClassification = new Map<RroDomain, DomainDecision>();
    for (const [domain, d] of Object.entries(classification?.domain_scores?.domains ?? {})) {
      const decision = {
        domain: domain as RroDomain,
        status: d.status,
        score: d.score as RroDomainScore | null,
      };
      byDomain.set(decision.domain, decision);
      fromClassification.set(decision.domain, decision);
    }
    const modified: RroDomain[] = [];
    for (const d of lead ?? []) {
      const decision = {
        domain: d.domain,
        status: d.status,
        score: (d.score ?? null) as RroDomainScore | null,
      };
      const base = fromClassification.get(d.domain);
      if (!base || base.status !== decision.status || base.score !== decision.score) {
        modified.push(d.domain);
      }
      byDomain.set(d.domain, decision);
    }
    return {
      decisions: RRO_DOMAINS.flatMap((d) => {
        const decision = byDomain.get(d);
        return decision ? [decision] : [];
      }),
      modified,
    };
  }

  async confirm(actor: CareTeamActor, profileId: string, input: RroConfirmInput) {
    const lead = await this.careTeam.resolveActiveLead(actor, profileId);
    try {
      return await this.confirmAsLead(lead, profileId, input);
    } catch (error) {
      if (isClinicalReviewRequired(error)) {
        await recordBlockedAttempt({
          profileId,
          operation: 'rro_confirm',
          membershipId: lead.membership.id,
          actorUserId: lead.actorUserId,
          error,
        });
      }
      throw error;
    }
  }

  private async confirmAsLead(
    lead: Awaited<ReturnType<CareTeamService['resolveActiveLead']>>,
    profileId: string,
    input: RroConfirmInput,
  ) {
    // Framework section 8: a stage decision waits for the red flag to be cleared. Checked
    // before the call to ai-content (nothing to fetch for a refused request), and again under
    // the lock below.
    // Exception (D19): the lead's step back to reverse from restore or optimise is the answer to an open flag.
    const [stateNow] = await db
      .select({ current_state: rro_state.current_state })
      .from(rro_state)
      .where(eq(rro_state.profile_id, profileId))
      .limit(1);
    if (!(stateNow && isRedFlagStepBackFrom(stateNow.current_state) && input.state === 'reverse')) {
      await assertNoOpenRedFlags(db, profileId);
    }
    const classification = await this.fetchClassification(profileId, input.classificationId);
    const { decisions, modified } = this.mergeDomains(classification, input.domains);

    // The review the lead is deciding against (V-W12-6). Computed before the transaction so a
    // slow ai-content cannot hold a lock; when ai-content cannot answer, the confirm still works
    // (it never needed ai-content without a classificationId) and the snapshot says so.
    let review: { evaluated_at: string; review: TransitionReview } | null = null;
    let reviewUnavailable: string | null = null;
    try {
      review = await this.transitionReview.compute(profileId);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      reviewUnavailable = error.code;
    }

    const result = await db.transaction(async (tx) => {
      // Serialise concurrent confirms on this profile, and judge the lead's seat again.
      const [current] = await tx
        .select()
        .from(rro_state)
        .where(eq(rro_state.profile_id, profileId))
        .for('update')
        .limit(1);
      if (!current) throw new NotFoundError('RRO state');
      await this.careTeam.assertStillActiveLead(tx, profileId, lead.actorUserId);
      const flagsOpen = await openRedFlags(tx, profileId);
      const redFlagStepBack =
        isRedFlagStepBackFrom(current.current_state) &&
        input.state === 'reverse' &&
        flagsOpen.length > 0;
      if (!redFlagStepBack) await assertNoOpenRedFlags(tx, profileId);
      if (review && review.review.current_state !== current.current_state) {
        throw new ConflictError(
          'The stage changed while this confirmation was being prepared; read the review again',
          'STATE_CHANGED',
        );
      }

      const existingRows = await tx
        .select()
        .from(rro_domain_state)
        .where(eq(rro_domain_state.profile_id, profileId));
      const existing = new Map(existingRows.map((r) => [r.domain, r]));

      const basisState: RroState | null =
        classification?.suggested_state ?? current.suggested_state ?? null;
      const stateChanged = current.current_state !== input.state;
      let changedAnything = stateChanged;

      // The existing move, unchanged: taxonomy check (422), state row, transition row.
      let transitionId: string | null = null;
      let overrideOfReview = false;
      if (stateChanged) {
        // Intake to reverse is the first classification, not a judgement against a review.
        overrideOfReview =
          review !== null &&
          current.current_state !== 'intake' &&
          !reviewSupportsTarget(review.review, input.state);
        const reviewSnapshot = review
          ? { evaluated_at: review.evaluated_at, ...review.review }
          : { unavailable: true, reason: reviewUnavailable };
        const moved = await this.profileService.recordTransition(
          {
            profileId,
            toState: input.state,
            reason: redFlagStepBack
              ? `Open red flag ${flagsOpen.map((f) => f.id).join(', ')}: ${input.reason}`
              : input.reason,
            source: 'clinician',
            reviewSnapshot,
            overrideOfReview,
            redFlagStepBack,
            metadata: {
              via: 'physician_confirm',
              ...(redFlagStepBack
                ? { red_flag_step_back: true, red_flag_ids: flagsOpen.map((f) => f.id) }
                : {}),
              actorUserId: lead.actorUserId,
              careTeamMemberId: lead.membership.id,
              classificationId: input.classificationId ?? current.suggested_classification_id,
              suggestedState: basisState,
              suggestedBy: current.suggested_by,
              modifiedSuggestion:
                basisState === null ? null : basisState !== input.state || modified.length > 0,
              modifiedDomains: modified,
            },
          },
          tx,
        );
        transitionId = moved.transitionId;
        if (overrideOfReview || redFlagStepBack) {
          await tx.insert(care_team_audit).values({
            membership_id: lead.membership.id,
            profile_id: profileId,
            action: redFlagStepBack ? 'red_flag_step_back' : 'transition_override',
            actor_user_id: lead.actorUserId,
            metadata: {
              transition_id: moved.transitionId,
              from: current.current_state,
              to: input.state,
              note: input.reason,
              review_outcome: review?.review.outcome ?? null,
              classification_id: review?.review.basis.classification_id ?? null,
              ...(redFlagStepBack ? { red_flag_ids: flagsOpen.map((f) => f.id) } : {}),
              override_of_review: overrideOfReview,
            },
          });
        }
      } else if (current.suggested_state !== null) {
        // Same stage, but the lead has now decided: the pending suggestion is answered.
        await tx
          .update(rro_state)
          .set({
            suggested_state: null,
            suggested_by: null,
            suggested_at: null,
            suggested_classification_id: null,
            suggested_rationale: null,
            updated_at: new Date(),
          })
          .where(eq(rro_state.profile_id, profileId));
        changedAnything = true;
      }

      for (const d of decisions) {
        const before = existing.get(d.domain);
        const domainChanged = !before || before.status !== d.status || before.score !== d.score;
        await this.rroDomain.upsertDomainState(
          profileId,
          d.domain,
          { score: d.score, status: d.status, source: 'clinician', reason: input.reason },
          tx,
        );
        if (domainChanged) changedAnything = true;

        // Baseline: the first CONFIRMED status of a domain, written once, never overwritten.
        // `insufficient_data` is not a status the physician confirmed, so it does not fix a baseline.
        if ((before?.baseline_status ?? null) === null && d.status !== 'insufficient_data') {
          await tx
            .update(rro_domain_state)
            .set({
              baseline_status: d.status,
              // V-W13-5: what the health map's Baseline column shows besides the status.
              baseline_score: d.score,
              baseline_at: new Date(),
              baseline_classification_id:
                input.classificationId ?? current.suggested_classification_id ?? null,
              updated_at: new Date(),
            })
            .where(
              and(
                eq(rro_domain_state.profile_id, profileId),
                eq(rro_domain_state.domain, d.domain),
              ),
            );
          changedAnything = true;
        }
      }

      if (!changedAnything) {
        throw new ConflictError(
          `The profile is already in '${input.state}' and this confirmation changes nothing`,
          'NOTHING_TO_CONFIRM',
        );
      }

      const [state] = await tx
        .select()
        .from(rro_state)
        .where(eq(rro_state.profile_id, profileId))
        .limit(1);
      const domains = await tx
        .select()
        .from(rro_domain_state)
        .where(eq(rro_domain_state.profile_id, profileId))
        .orderBy(asc(rro_domain_state.domain));
      return {
        state,
        domains,
        transitionId,
        previousState: current.current_state,
        stateChanged,
        overrideOfReview,
      };
    });

    logger.info(
      {
        profileId,
        lead: lead.actorUserId,
        from: result.previousState,
        to: input.state,
        classificationId: input.classificationId,
      },
      'RRO state confirmed by the lead',
    );
    return {
      rroState: result.state,
      domains: result.domains,
      transitionId: result.transitionId,
      previousState: result.previousState,
      stateChanged: result.stateChanged,
      overrideOfReview: result.overrideOfReview,
    };
  }
}
