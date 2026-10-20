import { createLogger } from '@longeny/utils';
import { and, eq } from 'drizzle-orm';
import { config } from '../config/index.js';
import {
  type ParentEventType,
  renderParentNotification,
} from '../config/parent-notification-wording.js';
import { db } from '../db/index.js';
import { caregiver_consent, notification_log, profiles, users } from '../db/schema.js';
import { consentStateFor } from './consent-state.js';
import type { MailerService } from './mailer.service.js';

const logger = createLogger('parent-notification');

/** `metadata.kind` of the log rows this service writes. */
export const PARENT_NOTIFICATION_KIND = 'parent_notification';

export type ParentEvent =
  | { type: 'care_plan_approved'; eventId: string }
  | { type: 'red_flag_raised'; eventId: string; acute?: boolean; flagIds?: string[] };

export type ParentNotifyOutcome =
  | { outcome: 'sent' | 'failed'; logId: string; error?: string }
  | {
      outcome: 'skipped';
      reason:
        | 'self_profile'
        | 'profile_inactive'
        | 'no_consent'
        | 'consent_blocked'
        | 'duplicate'
        | 'error';
    };

/**
 * Tell the ACCOUNT HOLDER about two events on a DEPENDENT profile (V-W13-8, reviewer decision
 * D21 / G92 / G93; CARRY-FORWARD A4; framework section 12 step 8 "Delivery & monitoring"):
 *
 *   - the care plan is approved,
 *   - a red flag is raised (a clinician's, or the classifier's incl. acute).
 *
 * The rules, in the order they are judged:
 *   1. a self profile sends nothing (the account holder is the actor, and the lead alert exists);
 *   2. an inactive profile sends nothing;
 *   3. only with a `notifications` caregiver consent that is GRANTED for the profile by this
 *      account holder (G93: the consent was never checked before). No consent: no email AND no
 *      `notification_log` row (the status enum has no 'skipped' value, and a row would put an
 *      unsent message in the family's notification list);
 *   4. not while verified consent blocks the profile (pending, declined, expired or revoked): a
 *      clinical-event email about someone whose own consent is unanswered or refused is exactly
 *      what the block exists to stop. Conservative; Vijay may relax it;
 *   5. once per event: a unique key on `notification_log.metadata.idempotency_key` is claimed with
 *      INSERT ... ON CONFLICT DO NOTHING before anything is sent, so a retry, a replay or two
 *      concurrent calls send once. A failed send keeps its key (best effort, no automatic retry).
 *
 * The message carries the profile's FIRST name and the event type, nothing else
 * (config/parent-notification-wording.ts, PROPOSED). Best effort: this method never throws and
 * the caller's own work (an approval, a flag) is already committed; a failed send is a `failed`
 * row with the reason.
 */
export class ParentNotificationService {
  constructor(private readonly mailer: MailerService) {}

  async notify(profileId: string, event: ParentEvent): Promise<ParentNotifyOutcome> {
    try {
      return await this.run(profileId, event);
    } catch (error) {
      logger.error({ error, profileId, type: event.type }, 'Account-holder notification failed');
      return { outcome: 'skipped', reason: 'error' };
    }
  }

  private async run(profileId: string, event: ParentEvent): Promise<ParentNotifyOutcome> {
    const [profile] = await db
      .select({
        id: profiles.id,
        first_name: profiles.first_name,
        is_self: profiles.is_self,
        status: profiles.status,
        account_user_id: profiles.account_user_id,
      })
      .from(profiles)
      .where(eq(profiles.id, profileId))
      .limit(1);
    if (!profile) return { outcome: 'skipped', reason: 'profile_inactive' };
    if (profile.is_self) return { outcome: 'skipped', reason: 'self_profile' };
    if (profile.status !== 'active') return { outcome: 'skipped', reason: 'profile_inactive' };

    const [consent] = await db
      .select({ id: caregiver_consent.id })
      .from(caregiver_consent)
      .where(
        and(
          eq(caregiver_consent.profile_id, profileId),
          eq(caregiver_consent.consent_type, 'notifications'),
          eq(caregiver_consent.status, 'granted'),
          eq(caregiver_consent.account_user_id, profile.account_user_id),
        ),
      )
      .limit(1);
    if (!consent) return { outcome: 'skipped', reason: 'no_consent' };

    const verified = await consentStateFor(profileId);
    if (verified.blocks) return { outcome: 'skipped', reason: 'consent_blocked' };

    const idempotencyKey = `${event.type}:${event.eventId}`;
    const { subject, body } = renderParentNotification(
      event.type satisfies ParentEventType,
      profile.first_name,
      config.APP_LINK_BASE_URL,
    );
    const [holder] = await db
      .select({ id: users.id, email: users.email, status: users.status })
      .from(users)
      .where(eq(users.id, profile.account_user_id))
      .limit(1);

    const metadata = {
      kind: PARENT_NOTIFICATION_KIND,
      audience: 'owner',
      event_type: event.type,
      idempotency_key: idempotencyKey,
      event_ref: event.eventId,
      recipient_user_id: holder?.id ?? profile.account_user_id,
      ...(event.type === 'red_flag_raised'
        ? { acute: event.acute === true, flag_ids: event.flagIds ?? [event.eventId] }
        : {}),
    };

    // Claim the event. The partial unique index decides, not a prior SELECT.
    const [claim] = await db
      .insert(notification_log)
      .values({
        profile_id: profileId,
        channel: 'email',
        subject,
        body,
        status: 'queued',
        metadata,
      })
      // No conflict target: the only unique index on this table besides the primary key is the
      // idempotency one (notification_log_idempotency_idx), and a primary-key clash cannot happen.
      .onConflictDoNothing()
      .returning({ id: notification_log.id });
    if (!claim) return { outcome: 'skipped', reason: 'duplicate' };

    if (!holder || holder.status !== 'active') {
      const error = 'Account holder has no active account email';
      await db
        .update(notification_log)
        .set({ status: 'failed', error })
        .where(eq(notification_log.id, claim.id));
      return { outcome: 'failed', logId: claim.id, error };
    }

    const result = await this.mailer.send({ to: holder.email, subject, text: body });
    await db
      .update(notification_log)
      .set({
        status: result.delivered ? 'sent' : 'failed',
        error: result.error ?? null,
        sent_at: result.delivered ? new Date() : null,
      })
      .where(eq(notification_log.id, claim.id));
    return result.delivered
      ? { outcome: 'sent', logId: claim.id }
      : { outcome: 'failed', logId: claim.id, error: result.error };
  }
}
