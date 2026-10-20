import type { RequestContext } from '@longeny/middleware';
import type { ProfileAccessService } from '../services/profile-access.service.js';
import { classifyAndRecord } from '../services/rro/domain-engine/classify.js';
import { deliverSuggestion } from '../services/rro/suggestion-client.js';

interface Ctx {
  params: { profileId: string };
  store: RequestContext;
  request: Request;
}

/**
 * Domain-level RRO classification (V-W11-6). Thin: access is decided by
 * `ProfileAccessService.assertCanRead` (the owner, or a provider with care-team access or an
 * active booking; everyone else gets 404), the scoring by the pure engine.
 */
export class RroDomainController {
  constructor(private readonly profileAccess: ProfileAccessService) {}

  classify = async ({ params, store }: Ctx) => {
    // Set before the check so a refusal is audited against the profile that was named.
    store.auditProfileId = params.profileId;
    await this.profileAccess.assertCanRead(
      { userId: store.userId, userRole: store.userRole, userRoles: store.userRoles },
      params.profileId,
    );
    const stored = await classifyAndRecord(params.profileId, {
      usage: { profileId: params.profileId, actorAuthId: store.userId },
    });
    // The engine only suggests (framework section 13). Best effort: the classification is already
    // stored, so an undelivered suggestion is reported, never raised.
    let suggestionDelivered = false;
    if (stored.suggested_state) {
      const outcome = await deliverSuggestion({
        profileId: params.profileId,
        suggestedState: stored.suggested_state,
        suggestedBy: stored.provider === 'bedrock' ? 'ai_classifier' : 'rules',
        classificationId: stored.id,
        rationale: stored.classification.overall.reasons.join('\n'),
      });
      suggestionDelivered = outcome.delivered;
    }
    return { success: true, data: { ...stored, suggestionDelivered } };
  };
}
