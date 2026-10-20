import { createLogger, createServiceClient } from '@longeny/utils';
import { config } from '../../config/index.js';

const logger = createLogger('reassessment-trigger');

const client = () =>
  createServiceClient('ai-content-service', config.USER_PROVIDER_SERVICE_URL, config.HMAC_SECRET);

/**
 * A report finished reading: tell user-provider to queue a reassessment for the profile's care
 * team (framework section 12 step 9, "every new report"). Best effort and idempotent on the
 * other side. A failure is logged and never raised: the report is valid and stored, and the
 * reader must not retry or fail it because the trigger could not be delivered.
 */
export async function notifyReportRead(profileId: string, reportId: string): Promise<boolean> {
  try {
    await client().post(`/internal/profiles/${profileId}/reassessment-trigger`, {
      reason: 'new_report',
      sourceRef: reportId,
    });
    return true;
  } catch (error) {
    logger.error({ error, profileId, reportId }, 'Reassessment trigger not delivered');
    return false;
  }
}
