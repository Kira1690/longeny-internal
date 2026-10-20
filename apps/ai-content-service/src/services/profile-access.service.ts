import { BadRequestError, NotFoundError, ServiceUnavailableError } from '@longeny/errors';
import { type RroState, UserRole } from '@longeny/types';
import { ServiceCallError, createLogger, createServiceClient } from '@longeny/utils';
import { config } from '../config/index.js';
import { consentPendingError } from './consent-gate.js';

const logger = createLogger('profile-access');

export interface ResolvedProfile {
  profileId: string;
  accountUserId: string;
  relation: string;
  isSelf: boolean;
  status: string;
  /** Current care stage, or null when none has been recorded. */
  rroState: RroState | null;
  /** V-W13-4: the profile's verified-consent label (pending, verified, self_attested, ...). */
  consentStatus?: string;
  /** V-W13-4: true while consent blocks AI analysis and provider surfaces. */
  consentBlocks?: boolean;
}

/**
 * Who may act on a profile's data, asked of the services that know.
 *
 * Profiles live in user-provider's database and bookings in booking's, so this
 * service cannot answer either question with a join. It asks, over HMAC, and
 * both rules therefore keep exactly one implementation.
 *
 * Two distinct questions:
 *
 *  - *Is this profile mine?* — for a patient acting as one of their own
 *    profiles. A profile owned by another account answers 404, never 403.
 *  - *May this provider see this profile?* — for a clinician. True only through
 *    an active care team membership or an active booking; there is no ambient
 *    provider access to patient data. user-provider decides, because it owns
 *    memberships and itself asks booking about the one-off consultation.
 *
 * Nothing is cached. One internal call per request is the cost of not answering
 * "yes" for consent that was revoked thirty seconds ago.
 */
export class ProfileAccessService {
  private readonly userProvider = createServiceClient(
    'ai-content-service',
    config.USER_PROVIDER_SERVICE_URL,
    config.HMAC_SECRET,
  );

  /**
   * Resolve the profile an account may act as. No `profileId` means the
   * account owner's own `self` profile.
   *
   * A 404 from user-provider means "not this account's profile" and is raised as
   * NotFoundError. Anything else means the question could not be answered, and
   * that is a 503 — never a quiet "no", which would read to the caller as a
   * missing profile and hide an outage.
   */
  async resolve(authId: string, profileId?: string): Promise<ResolvedProfile> {
    try {
      const response = await this.userProvider.post<{ data: ResolvedProfile }>(
        '/internal/profiles/resolve',
        { authId, profileId },
      );
      return response.data;
    } catch (error) {
      if (error instanceof ServiceCallError && error.status === 404) {
        throw new NotFoundError('Profile');
      }
      // user-provider validates the ids it is given; a malformed one is the caller's mistake (400),
      // not an outage of the profile service (503).
      if (error instanceof ServiceCallError && error.status === 400) {
        throw new BadRequestError('The profile id is not valid');
      }
      logger.error({ error, profileId }, 'Profile resolution failed');
      throw new ServiceUnavailableError('user-provider-service');
    }
  }

  /** Ownership check for a profile named in the path rather than the header. */
  async assertOwns(authId: string, profileId: string): Promise<ResolvedProfile> {
    return this.resolve(authId, profileId);
  }

  /**
   * Whether a provider may see a profile's clinical record.
   *
   * A provider is not the owner of a profile and never resolves it as one. Two
   * bases grant access, and user-provider decides between them: an active care
   * team membership (the patient confirmed this clinician), or a booking that
   * exists and has not been cancelled (the one-off consultation, unchanged).
   *
   * An unanswerable question is a refusal, not an allowance: if user-provider
   * cannot be reached, answers an error, or the profile is deactivated (404),
   * the provider does not get the document.
   */
  async providerHasAccess(providerId: string, profileId: string): Promise<boolean> {
    let data: { hasAccess: boolean; consentPending?: boolean };
    try {
      const response = await this.userProvider.get<{
        data: { hasAccess: boolean; consentPending?: boolean };
      }>(
        `/internal/profiles/${encodeURIComponent(profileId)}/provider-access?providerId=${encodeURIComponent(providerId)}`,
      );
      data = response.data;
    } catch (error) {
      logger.error({ error, providerId, profileId }, 'Provider access check failed');
      return false;
    }
    // V-W13-4: the provider has a seat or a booking, but the patient's consent is not verified.
    // 403 CONSENT_PENDING, not a quiet 404: they already know this patient exists.
    if (data.consentPending === true) throw consentPendingError();
    return data.hasAccess === true;
  }

  /**
   * Read access to a profile's clinical record, for either kind of caller.
   *
   * Two ways in, and only two: the account owns the profile, or a provider has
   * an engagement with it (care team membership or active booking). A provider
   * with neither gets the same answer as a stranger — 404, which does not
   * confirm the profile exists.
   */
  async assertCanRead(
    caller: { userId: string; userRole?: string; userRoles?: string[] },
    profileId: string,
  ): Promise<ResolvedProfile | null> {
    const isProvider =
      caller.userRole === UserRole.PROVIDER || (caller.userRoles ?? []).includes(UserRole.PROVIDER);

    if (isProvider) {
      const allowed = await this.providerHasAccess(caller.userId, profileId);
      if (!allowed) throw new NotFoundError('Profile');
      return null;
    }
    // The owner's answer carries the profile's consent label (V-W13-4) for the response to repeat.
    return this.assertOwns(caller.userId, profileId);
  }
}
