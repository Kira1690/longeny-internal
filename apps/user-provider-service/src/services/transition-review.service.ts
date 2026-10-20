import { AppError, NotFoundError } from '@longeny/errors';
import {
  RRO_DOMAINS,
  RRO_DOMAIN_STATUSES,
  type ReviewClassification,
  type RroDomain,
  TRANSITION_CRITERIA_V1,
  type TransitionReview,
} from '@longeny/types';
import { createLogger, createServiceClient } from '@longeny/utils';
import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { config } from '../config/index.js';
import { db } from '../db/index.js';
import { reassessment_trigger, rro_domain_state, rro_state } from '../db/schema.js';
import { type Caller, resolveProfileActor } from './profile-actor.js';
import { openRedFlags } from './red-flag-gate.js';
import { evaluateTransitionReview } from './transition-criteria.js';

const logger = createLogger('transition-review');

const AI_CONTENT_TIMEOUT_MS = 5_000;
/** How many recent classifications the review looks at (the observation run needs history). */
const CLASSIFICATION_WINDOW = 20;

export interface ReviewClient {
  get<T>(path: string): Promise<T>;
}

const domainSchema = z.object({
  score: z.number().int().min(0).max(4).nullable(),
  status: z.enum(RRO_DOMAIN_STATUSES),
  evidence: z.array(
    z.object({
      input: z.enum(['A', 'B', 'C', 'D']).nullable(),
      score: z.number().int().min(0).max(4).nullable(),
    }),
  ),
});
const listSchema = z.object({
  config: z.object({
    version: z.string(),
    observation_period_days: z.number().int().positive(),
    critical_domains: z.array(z.enum(RRO_DOMAINS)),
  }),
  classifications: z.array(
    z.object({
      id: z.string().uuid(),
      created_at: z.string(),
      config_version: z.string().nullable(),
      suggested_state: z.enum(['reverse', 'restore', 'optimise']).nullable(),
      domains: z.record(z.enum(RRO_DOMAINS), domainSchema),
    }),
  ),
});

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

export interface ComputedReview {
  evaluated_at: string;
  review: TransitionReview;
}

/** What the account holder is told: whether a review is waiting for the care team, nothing more. */
export interface ReviewSummary {
  current_state: TransitionReview['current_state'];
  evaluated_at: string;
  review_pending: boolean;
}

/**
 * The transition review (V-W12-6): framework sections 9-11, 12 steps 9 and 10, 13.
 *
 * Reads what is already in the system (the confirmed stage and domains, the open red flags,
 * ai-content's stored classifications), hands it to the pure `evaluateTransitionReview` and
 * returns the result. It writes nothing and moves nothing: the lead physician approves through
 * `POST /profiles/{id}/rro-state/confirm`.
 *
 * Access follows the red-flag list: the active care team and admins see the criteria; the
 * account holder is told only whether a review is pending.
 */
export class TransitionReviewService {
  constructor(
    private readonly aiContent: ReviewClient = createServiceClient(
      'user-provider-service',
      config.AI_CONTENT_SERVICE_URL,
      config.HMAC_SECRET,
    ),
  ) {}

  /** Throws 502 when ai-content cannot answer: a review without its evidence would mislead. */
  async compute(
    profileId: string,
    now: Date = new Date(),
    /** Classifications already fetched by the caller (the case detail reads them once). */
    prefetched?: Awaited<ReturnType<TransitionReviewService['fetchClassifications']>>,
  ): Promise<ComputedReview> {
    const [state] = await db
      .select({ current_state: rro_state.current_state })
      .from(rro_state)
      .where(eq(rro_state.profile_id, profileId))
      .limit(1);
    if (!state) throw new NotFoundError('RRO state');

    const [domainRows, flags, evidence] = await Promise.all([
      db
        .select()
        .from(rro_domain_state)
        .where(eq(rro_domain_state.profile_id, profileId))
        .orderBy(asc(rro_domain_state.domain)),
      openRedFlags(db, profileId),
      prefetched ?? this.fetchClassifications(profileId),
    ]);

    const classifications: ReviewClassification[] = evidence.classifications.map((c) => ({
      id: c.id,
      createdAt: c.created_at,
      configVersion: c.config_version,
      suggestedState: c.suggested_state,
      domains: c.domains as ReviewClassification['domains'],
    }));

    const review = evaluateTransitionReview({
      currentState: state.current_state,
      now: now.toISOString(),
      confirmedDomains: domainRows.map((r) => ({
        domain: r.domain as RroDomain,
        score: r.score,
        status: r.status,
      })),
      classifications,
      openRedFlags: flags.map((f) => ({
        id: f.id,
        flag_key: f.flag_key,
        source: f.source as 'classifier' | 'clinician',
        raised_at: f.raised_at.toISOString(),
      })),
      config: {
        version: evidence.config.version,
        observationPeriodDays: evidence.config.observation_period_days,
        criticalDomains: evidence.config.critical_domains,
      },
      criteria: TRANSITION_CRITERIA_V1,
    });
    return { evaluated_at: now.toISOString(), review };
  }

  /** ai-content's stored classifications (newest first) and the active config; 502 when it cannot answer. */
  async fetchClassifications(profileId: string, limit: number = CLASSIFICATION_WINDOW) {
    try {
      const res = await withTimeout(
        this.aiContent.get<{ data: unknown }>(
          `/internal/profiles/${profileId}/classifications?limit=${limit}`,
        ),
        AI_CONTENT_TIMEOUT_MS,
      );
      const parsed = listSchema.safeParse(res.data);
      if (!parsed.success) {
        logger.error({ profileId, issues: parsed.error.issues }, 'Bad classification list shape');
        throw new AppError(
          'ai-content returned classifications this service cannot read',
          502,
          'AI_CONTENT_INVALID_RESPONSE',
        );
      }
      return parsed.data;
    } catch (error) {
      if (error instanceof AppError) throw error;
      logger.error({ error, profileId }, 'ai-content classification list failed');
      throw new AppError(
        'The classifications could not be read from ai-content; no review was produced',
        502,
        'AI_CONTENT_UNAVAILABLE',
      );
    }
  }

  async get(
    caller: Caller,
    profileId: string,
  ): Promise<
    (TransitionReview & { evaluated_at: string; reassessment_pending: number }) | ReviewSummary
  > {
    const actor = await resolveProfileActor(caller, profileId);
    const { evaluated_at, review } = await this.compute(profileId);
    if (!actor.membership && !actor.isAdmin) {
      // The account holder: whether something waits for the care team, not what it says.
      return {
        current_state: review.current_state,
        evaluated_at,
        review_pending:
          review.outcome === 'step_back_suggested' || review.outcome === 'meets_suggested_criteria',
      };
    }
    // The care team is told how many reassessments wait for it (V-W12-3); the account holder is not.
    const [{ pending }] = await db
      .select({ pending: sql<number>`count(*)::int` })
      .from(reassessment_trigger)
      .where(
        and(
          eq(reassessment_trigger.profile_id, profileId),
          eq(reassessment_trigger.status, 'pending'),
        ),
      );
    return { evaluated_at, ...review, reassessment_pending: pending };
  }
}
