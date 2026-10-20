import type { ClassifierRedFlagInput, RroDomain } from '@longeny/types';
import { ServiceCallError, createLogger, createServiceClient } from '@longeny/utils';
import { config } from '../../config/index.js';

const logger = createLogger('rro-suggestion');

export type SuggestionOutcome =
  | { delivered: true; recorded: boolean; reason?: string }
  | { delivered: false; reason: string };

const client = () =>
  createServiceClient('ai-content-service', config.USER_PROVIDER_SERVICE_URL, config.HMAC_SECRET);

/**
 * Hand a suggestion to user-provider for the lead physician (framework section 13). This is the
 * ONLY thing ai-content may do to a profile's RRO stage. Best effort: a failure is logged and
 * reported to the caller, never raised, because the classification itself is valid and stored.
 */
export async function deliverSuggestion(input: {
  profileId: string;
  suggestedState: 'reverse' | 'restore' | 'optimise';
  suggestedBy: 'ai_classifier' | 'rules';
  classificationId: string;
  rationale: string;
  /** Section 8 red flags the classification detected (not the ones a clinician raised). */
  redFlags?: ClassifierRedFlagInput[];
  /** Domains the classification scored 4 (acute, section 7). */
  acuteDomains?: RroDomain[];
}): Promise<SuggestionOutcome> {
  try {
    const res = await client().post<{ data: { recorded: boolean; reason?: string } }>(
      '/internal/rro-state/suggestion',
      { ...input, rationale: input.rationale.slice(0, 2000) },
    );
    return { delivered: true, recorded: res.data.recorded, reason: res.data.reason };
  } catch (error) {
    const reason =
      error instanceof ServiceCallError
        ? `user_provider_${error.status}`
        : 'user_provider_unreachable';
    logger.error({ error, profileId: input.profileId, reason }, 'Suggestion not delivered');
    return { delivered: false, reason };
  }
}
