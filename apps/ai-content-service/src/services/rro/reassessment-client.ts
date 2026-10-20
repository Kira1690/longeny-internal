import { ServiceCallError, createLogger, createServiceClient } from '@longeny/utils';
import { config } from '../../config/index.js';
import { db } from '../../db/index.js';
import { phi_access_log } from '../../db/schema.js';

const logger = createLogger('reassessment-trigger');

/** Audit actor for work no person asked for. Same convention as the other background workers. */
export const TRIGGER_ACTOR = 'system:report-reader';
export const TRIGGER_FAILED_ACTION = 'reassessment_trigger_failed';
/** A dead or hung user-provider must not hold the reader loop. */
const TRIGGER_TIMEOUT_MS = 5000;

/** Where to send the trigger. Defaults to the service config; a test passes its own. */
export interface TriggerTarget {
  baseUrl: string;
  secret: string;
}

const configuredTarget = (): TriggerTarget => ({
  baseUrl: config.USER_PROVIDER_SERVICE_URL,
  secret: config.HMAC_SECRET,
});

/** Short, PHI-free reason: the HTTP status, or the error class for a network failure. */
function failureOf(error: unknown): { status: number; code: string } {
  if (error instanceof ServiceCallError)
    return { status: error.status, code: `http_${error.status}` };
  const name = error instanceof Error ? error.name : 'unknown';
  return { status: 0, code: name === 'TimeoutError' ? 'timeout' : 'network' };
}

/**
 * G74: a lost trigger must leave a trace. One append-only phi_access_log row per failure, ids and
 * a status code only (no reply body, no report content), so a missed `new_report` can be found
 * and re-driven. Never throws: this runs inside a best-effort path.
 */
async function recordTriggerFailure(
  profileId: string,
  documentId: string,
  failure: { status: number; code: string },
  durationMs: number,
): Promise<void> {
  try {
    await db.insert(phi_access_log).values({
      actor_id: TRIGGER_ACTOR,
      actor_role: 'system',
      profile_id: profileId,
      action: TRIGGER_FAILED_ACTION,
      resource_type: 'document',
      resource_id: documentId,
      purpose: `reassessment_trigger:${failure.code}`,
      method: 'POST',
      path: `/internal/profiles/${profileId}/reassessment-trigger`,
      status_code: failure.status,
      success: false,
      duration_ms: durationMs,
      occurred_at: new Date(),
    });
  } catch (auditError) {
    logger.error({ auditError, profileId, documentId }, 'Reassessment trigger audit write failed');
  }
}

/**
 * A report finished reading: tell user-provider to queue a reassessment for the profile's care
 * team (framework section 12 step 9, "every new report"). Best effort and idempotent on the
 * other side. A failure is audited (`reassessment_trigger_failed`), logged at warn with ids, and
 * never raised: the report is valid and stored, and the reader must not retry or fail it because
 * the trigger could not be delivered. Resolves false on failure.
 */
export async function notifyReportRead(
  profileId: string,
  reportId: string,
  target: TriggerTarget = configuredTarget(),
): Promise<boolean> {
  const started = Date.now();
  try {
    const client = createServiceClient('ai-content-service', target.baseUrl, target.secret);
    await Promise.race([
      client.post(`/internal/profiles/${profileId}/reassessment-trigger`, {
        reason: 'new_report',
        sourceRef: reportId,
      }),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(Object.assign(new Error('trigger timed out'), { name: 'TimeoutError' })),
          TRIGGER_TIMEOUT_MS,
        ).unref(),
      ),
    ]);
    return true;
  } catch (error) {
    const failure = failureOf(error);
    logger.warn(
      { profileId, documentId: reportId, status: failure.status, code: failure.code },
      'Reassessment trigger not delivered',
    );
    await recordTriggerFailure(profileId, reportId, failure, Date.now() - started);
    return false;
  }
}
