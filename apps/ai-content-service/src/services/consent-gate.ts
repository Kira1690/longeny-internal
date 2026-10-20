import { ForbiddenError, NotFoundError, ServiceUnavailableError } from '@longeny/errors';
import { ServiceCallError, createLogger, createServiceClient } from '@longeny/utils';
import { config } from '../config/index.js';

const logger = createLogger('consent-gate');

/** The code every refused provider or AI call carries (V-W13-4); same value user-provider uses. */
export const CONSENT_PENDING = 'CONSENT_PENDING';
export const CONSENT_PENDING_MESSAGE =
  'The patient’s consent has not been verified, so this is not available yet';

export const consentPendingError = () =>
  new ForbiddenError(CONSENT_PENDING_MESSAGE, CONSENT_PENDING);

/**
 * Verified consent (V-W13-4, CARRY-FORWARD A2): while a profile's consent is pending, declined,
 * expired or revoked, no AI analysis of its data runs. user-provider owns the state; this asks it,
 * over HMAC, on every call (nothing cached, so a withdrawal takes effect at once).
 *
 * Call it AFTER the ownership / access check so a stranger still gets 404 and never learns the
 * profile exists. Fail closed: if user-provider cannot answer, the analysis does not run (503).
 */
export async function assertAiAnalysisAllowed(profileId: string): Promise<void> {
  try {
    const res = await createServiceClient(
      'ai-content-service',
      config.USER_PROVIDER_SERVICE_URL,
      config.HMAC_SECRET,
    ).get<{ data: { blocks: boolean } }>(
      `/internal/profiles/${encodeURIComponent(profileId)}/consent-gate`,
    );
    if (res.data.blocks === false) return;
    if (res.data.blocks === true) throw consentPendingError();
    throw new Error('unreadable consent-gate reply');
  } catch (error) {
    if (error instanceof ForbiddenError) throw error;
    if (error instanceof ServiceCallError && error.status === 404)
      throw new NotFoundError('Profile');
    logger.error({ error, profileId }, 'consent gate could not be answered; refusing');
    throw new ServiceUnavailableError('user-provider-service');
  }
}
