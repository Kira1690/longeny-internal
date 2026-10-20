import {
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
  TooManyRequestsError,
  UnauthorizedError,
} from '@longeny/errors';
import { createLogger } from '@longeny/utils';
import { config } from '../../config/index.js';
import { CONSENT_PENDING, consentPendingError } from '../consent-gate.js';
import type { NarrativeChange, NarrativeDomain, NarrativeInput } from './types.js';

const logger = createLogger('outcome-narrative-client');
const TIMEOUT_MS = 10_000;

/** The parts of user-provider's `GET /profiles/{id}/outcome-review` the narrative reads. */
export interface OutcomeReviewResponse {
  current_state: string | null;
  review_required: boolean;
  outcomes: { period_end: string; adherence_pct: number | null }[];
  adherence: {
    overall_pct: number | null;
    days: number;
    check_in_count: number;
    expected_total: number;
  };
  check_in_streak: { current_days: number };
  domains: {
    domain: NarrativeDomain['domain'];
    baseline_status: NarrativeDomain['baselineStatus'];
    confirmed: { status: NarrativeDomain['currentStatus'] } | null;
    latest_classification: { status: NarrativeDomain['currentStatus'] } | null;
    trend_vs_baseline: 'improved' | 'unchanged' | 'worse' | null;
  }[];
  transition_review:
    | {
        outcome: string;
        forward_target: string | null;
        meets_suggested_criteria: boolean;
        step_back_target: string | null;
        blocked_by_count: number;
      }
    | { unavailable: true };
  open_red_flags: { flag_key: string }[];
  reassessments: { pending: { reason: string }[] };
  reviews: { decision: string }[];
}

/**
 * Reduce the review to the facts the narrative is written from. Pure. Names, ids, dates of
 * individual events and every clinician note are dropped here, before any generator sees them.
 */
export function toNarrativeInput(review: OutcomeReviewResponse): NarrativeInput {
  return {
    stage: review.current_state ?? null,
    reviewRequired: review.review_required === true,
    adherence: {
      overallPct: review.adherence.overall_pct,
      days: review.adherence.days,
      checkInCount: review.adherence.check_in_count,
      expectedTotal: review.adherence.expected_total,
    },
    checkInStreakDays: review.check_in_streak.current_days,
    outcomePeriods: review.outcomes.map((o) => ({
      periodEnd: o.period_end,
      adherencePct: o.adherence_pct,
    })),
    domains: review.domains.map((d) => ({
      domain: d.domain,
      baselineStatus: d.baseline_status ?? null,
      currentStatus: d.latest_classification?.status ?? d.confirmed?.status ?? null,
      change: (d.trend_vs_baseline ?? 'unknown') as NarrativeChange,
    })),
    transitionReview:
      'unavailable' in review.transition_review
        ? { available: false }
        : {
            available: true,
            outcome: review.transition_review.outcome,
            forwardTarget: review.transition_review.forward_target,
            meetsSuggestedCriteria: review.transition_review.meets_suggested_criteria,
            stepBackTarget: review.transition_review.step_back_target,
            blockedByCount: review.transition_review.blocked_by_count,
          },
    openFlagKeys: review.open_red_flags.map((f) => f.flag_key),
    pendingReassessmentReasons: review.reassessments.pending.map((p) => p.reason),
    recentDecisions: review.reviews.map((r) => r.decision),
  };
}

/**
 * Read the outcome review the way the care team does: user-provider's own route, with the
 * CLINICIAN'S bearer forwarded. user-provider is the one place that knows who sits on a care
 * team, so it decides: the account holder gets 403, a stranger or an unknown or deactivated
 * profile 404, a token without `outcome_review:read` 403. No HMAC internal read is used (there
 * is none for this view, and a service-signed read would skip the seat check). The bearer goes
 * to `USER_PROVIDER_SERVICE_URL` only.
 */
export async function fetchOutcomeReview(
  profileId: string,
  bearer: string,
): Promise<OutcomeReviewResponse> {
  const url = `${config.USER_PROVIDER_SERVICE_URL}/profiles/${encodeURIComponent(profileId)}/outcome-review?history=5`;
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { Authorization: bearer, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    logger.error({ error, profileId }, 'user-provider unreachable');
    throw new ServiceUnavailableError('user-provider-service');
  }
  if (res.status === 401) throw new UnauthorizedError('Invalid or revoked token');
  if (res.status === 403) {
    // V-W13-4: user-provider refuses the care team while the patient's consent is unverified.
    const body = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
    if (body?.error?.code === CONSENT_PENDING) throw consentPendingError();
    throw new ForbiddenError('Only the care team can see the outcome review');
  }
  if (res.status === 404) throw new NotFoundError('Profile');
  if (res.status === 429) throw new TooManyRequestsError('Too many requests', 60);
  if (!res.ok) {
    logger.error({ status: res.status, profileId }, 'user-provider outcome-review failed');
    throw new ServiceUnavailableError('user-provider-service');
  }
  try {
    const body = (await res.json()) as { data?: OutcomeReviewResponse };
    if (!body.data) throw new Error('no data');
    return body.data;
  } catch (error) {
    logger.error({ error, profileId }, 'user-provider outcome-review reply unreadable');
    throw new ServiceUnavailableError('user-provider-service');
  }
}
