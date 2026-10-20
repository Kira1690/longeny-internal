import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
} from '@longeny/errors';
import type { RroState } from '@longeny/types';
import { ServiceCallError, createLogger, createServiceClient } from '@longeny/utils';
import { config } from '../../config/index.js';
import { consentPendingError } from '../consent-gate.js';
import type { DraftItem } from './types.js';

const logger = createLogger('care-plan-draft-client');

const client = () =>
  createServiceClient('ai-content-service', config.USER_PROVIDER_SERVICE_URL, config.HMAC_SECRET);

/** The error code user-provider put in its JSON error body, if there is one. */
function errorCode(error: ServiceCallError): string | undefined {
  try {
    return (JSON.parse(error.body) as { error?: { code?: string } }).error?.code;
  } catch {
    return undefined;
  }
}

/**
 * A refusal or an outage from user-provider as this service's own error. Never a quiet
 * success: a draft that was not stored must not look stored.
 */
function translate(error: unknown, what: string): never {
  if (error instanceof ServiceCallError) {
    if (error.status === 404) throw new NotFoundError('Profile');
    if (error.status === 403) {
      throw new ForbiddenError('Your role on this care team cannot draft care plans');
    }
    if (error.status === 409 && errorCode(error) === 'CARE_PLAN_DRAFT_EXISTS') {
      throw new ConflictError(
        'This plan already has a draft — the lead edits that draft instead',
        'CARE_PLAN_DRAFT_EXISTS',
      );
    }
  }
  logger.error({ error, what }, 'user-provider call failed');
  throw new ServiceUnavailableError('user-provider-service');
}

export interface TeamAccess {
  /** V-W13-4: access exists but the patient's verified consent blocks it. */
  consentPending?: boolean;
  hasAccess: boolean;
  basis: 'membership' | 'booking' | null;
  role: string | null;
}

/** May this provider (JWT sub) see the profile, and on what basis? Unanswerable = no. */
export async function getProviderAccess(
  providerAuthId: string,
  profileId: string,
): Promise<TeamAccess> {
  let access: TeamAccess;
  try {
    const res = await client().get<{ data: TeamAccess }>(
      `/internal/profiles/${encodeURIComponent(profileId)}/provider-access?providerId=${encodeURIComponent(providerAuthId)}`,
    );
    access = res.data;
  } catch (error) {
    logger.error({ error, profileId }, 'provider access check failed');
    return { hasAccess: false, basis: null, role: null };
  }
  // V-W13-4: a seat on the team does not read the patient's data before the patient agrees.
  if (access.consentPending === true) throw consentPendingError();
  return access;
}

/** The stage the lead physician confirmed, or null when none is recorded. */
export async function getConfirmedStage(profileId: string): Promise<RroState | null> {
  try {
    const res = await client().get<{ data: { currentState: RroState | null } }>(
      `/internal/profiles/${encodeURIComponent(profileId)}/rro-state`,
    );
    return res.data.currentState ?? null;
  } catch (error) {
    return translate(error, 'rro-state');
  }
}

export async function hasOpenDraft(profileId: string): Promise<boolean> {
  try {
    const res = await client().get<{ data: { has_draft: boolean } }>(
      `/internal/profiles/${encodeURIComponent(profileId)}/care-plan/draft-state`,
    );
    return res.data.has_draft === true;
  } catch (error) {
    return translate(error, 'draft-state');
  }
}

export interface StoredDraft {
  care_plan_id: string;
  plan_status: 'draft' | 'active';
  version: {
    id: string;
    version: number;
    status: 'draft';
    title: string;
    summary: string | null;
    items: DraftItem[];
    created_by: string;
    generation: Record<string, unknown>;
    created_at: string;
  };
}

export async function storeDraft(
  profileId: string,
  body: {
    title: string;
    summary: string;
    items: DraftItem[];
    generatedBy: {
      provider: 'rules' | 'bedrock';
      model: string | null;
      promptVersion: string;
      sourceIds: string[];
      fallbackFrom?: 'bedrock';
      fallbackReason?: string;
    };
    requestedByAuthId: string;
  },
): Promise<StoredDraft> {
  try {
    const res = await client().post<{ data: StoredDraft }>(
      `/internal/profiles/${encodeURIComponent(profileId)}/care-plan/draft`,
      body,
    );
    return res.data;
  } catch (error) {
    return translate(error, 'store-draft');
  }
}
