import { createLogger } from '@longeny/utils';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { notification_log, profiles, users } from '../db/schema.js';
import type { MailerService } from './mailer.service.js';
import { type RedFlagRow, activeLeadSeat } from './red-flag-gate.js';

const logger = createLogger('red-flag-notify');

/** `very_abnormal_glucose` -> `very abnormal glucose`. */
const label = (key: string) => key.replace(/_/g, ' ');

/**
 * Tell the lead clinician that a profile needs clinical review (framework section 7 acute and
 * section 8 red flag; open decision F3: flag and notify the lead, no geographic routing).
 *
 * The message is an email to the lead's own address, recorded in `notification_log` under
 * the patient's profile with `audience: care_team`, which the account holder's notification
 * list hides. It names the flags but not the clinical text: the note lives in the record.
 * Best effort: the flag is already stored, so a failed send is a `failed` row with its
 * reason, never an error to the caller. With no active lead there is nobody to tell, and the
 * row says so.
 *
 * Returns the log row ids. `exceptUserId` skips telling a lead about a flag they raised.
 */
export async function notifyLeadOfRedFlags(
  mailer: MailerService,
  profileId: string,
  flags: RedFlagRow[],
  options: { exceptUserId?: string | null } = {},
): Promise<string[]> {
  if (flags.length === 0) return [];
  try {
    const lead = await activeLeadSeat(db, profileId);
    const acute = flags.some((f) => f.flag_key === 'acute');
    const keys = [...new Set(flags.map((f) => f.flag_key))];
    const [profile] = await db
      .select({ first_name: profiles.first_name })
      .from(profiles)
      .where(eq(profiles.id, profileId))
      .limit(1);

    const subject = `${acute ? 'ACUTE: ' : ''}Clinical review required for ${profile?.first_name ?? 'a patient'}`;
    const metadata = {
      kind: 'red_flag_lead_alert',
      audience: 'care_team',
      acute,
      flag_ids: flags.map((f) => f.id),
      flag_keys: keys,
      recipient_user_id: lead?.provider_user_id ?? null,
    };

    if (!lead) {
      const [row] = await db
        .insert(notification_log)
        .values({
          profile_id: profileId,
          channel: 'email',
          subject,
          body: `Red flag recorded (${keys.map(label).join(', ')}) but the profile has no active lead.`,
          status: 'failed',
          error: 'No active lead on the care team',
          metadata,
        })
        .returning({ id: notification_log.id });
      return row ? [row.id] : [];
    }
    if (options.exceptUserId && lead.provider_user_id === options.exceptUserId) return [];

    const [recipient] = await db
      .select({ email: users.email, first_name: users.first_name })
      .from(users)
      .where(eq(users.id, lead.provider_user_id))
      .limit(1);
    const body = [
      `Hello ${recipient?.first_name ?? ''},`.trim(),
      '',
      `${acute ? 'An ACUTE finding was recorded' : 'A red flag was recorded'} on ${profile?.first_name ?? 'a patient'} you lead: ${keys.map(label).join(', ')}.`,
      '',
      'Plan approval and RRO stage changes are paused until you review the case and clear the flag.',
      '',
      'Longeny',
    ].join('\n');

    const [entry] = await db
      .insert(notification_log)
      .values({
        profile_id: profileId,
        channel: 'email',
        subject,
        body,
        status: 'queued',
        metadata,
      })
      .returning({ id: notification_log.id });
    if (!entry) return [];
    const outcome = recipient
      ? await mailer.send({ to: recipient.email, subject, text: body })
      : { delivered: false, error: 'Lead has no account email' };
    await db
      .update(notification_log)
      .set({
        status: outcome.delivered ? 'sent' : 'failed',
        error: outcome.error ?? null,
        sent_at: outcome.delivered ? new Date() : null,
      })
      .where(eq(notification_log.id, entry.id));
    return [entry.id];
  } catch (error) {
    logger.error({ error, profileId }, 'Lead red-flag notification failed');
    return [];
  }
}
