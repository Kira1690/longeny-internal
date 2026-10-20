import { ConflictError, ForbiddenError, NotFoundError } from '@longeny/errors';
import type { RedFlagClearInput, RedFlagRaiseInput } from '@longeny/validators';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { care_team_audit, care_team_member, profile_red_flags, rro_state } from '../db/schema.js';
import type { MailerService } from './mailer.service.js';
import type { ParentNotificationService } from './parent-notification.service.js';
import { type Caller, assertUuid, resolveProfileActor } from './profile-actor.js';
import { type RedFlagRow, lockRroState, openRedFlags, syncReviewState } from './red-flag-gate.js';
import { notifyLeadOfRedFlags } from './red-flag-notify.js';

export type RedFlagStatusFilter = 'open' | 'cleared' | 'all';

/** The API view of a flag: exactly the table's columns. */
export function toRedFlagView(row: RedFlagRow) {
  return {
    id: row.id,
    profile_id: row.profile_id,
    flag_key: row.flag_key,
    source: row.source,
    raised_by_auth_id: row.raised_by_auth_id,
    raised_at: row.raised_at,
    note: row.note,
    classification_id: row.classification_id,
    status: row.status,
    cleared_by_auth_id: row.cleared_by_auth_id,
    cleared_at: row.cleared_at,
    clear_note: row.clear_note,
  };
}

/**
 * RedFlagService — the clinician side of the red-flag override (framework section 8).
 *
 *  - raise: any ACTIVE care team member of the profile (with `red_flag:raise`). The account
 *    holder and admins are refused (403): a flag is a clinician's judgment. A caller with no
 *    relationship to the profile gets 404, like everywhere.
 *  - clear: the ACTIVE LEAD only (with `red_flag:clear`), with a note. Everyone else who can
 *    see the profile gets 403.
 *  - list: the active care team and admins. The account holder is told only that review is
 *    required and how many flags are open (on the RRO state), not what they say.
 *
 * Every write takes the `rro_state` lock first, judges the actor's seat again under it, and
 * writes the flag, the `care_team_audit` row and the profile's `review_required` state in one
 * transaction.
 */
export class RedFlagService {
  constructor(
    private readonly mailer: MailerService,
    private readonly parentNotifier?: ParentNotificationService,
  ) {}

  async raise(caller: Caller, profileId: string, input: RedFlagRaiseInput) {
    const actor = await resolveProfileActor(caller, profileId);
    const member = actor.membership;
    if (!member) {
      throw new ForbiddenError('Only the active care team of this profile can raise a red flag');
    }

    const row = await db.transaction(async (tx) => {
      await lockRroState(tx, profileId);
      // The seat was read before the lock; a member removed in between must not finish.
      const [seat] = await tx
        .select()
        .from(care_team_member)
        .where(and(eq(care_team_member.id, member.id), eq(care_team_member.status, 'active')))
        .for('share')
        .limit(1);
      if (!seat) throw new NotFoundError('Profile');

      const [flag] = await tx
        .insert(profile_red_flags)
        .values({
          profile_id: profileId,
          flag_key: input.flag,
          source: 'clinician',
          raised_by_auth_id: caller.authId,
          note: input.note,
        })
        .returning();
      if (!flag) throw new Error('profile_red_flags insert returned no row');

      await tx.insert(care_team_audit).values({
        membership_id: member.id,
        profile_id: profileId,
        action: 'red_flag_raised',
        actor_user_id: member.provider_user_id,
        metadata: { flag_id: flag.id, flag_key: flag.flag_key, source: 'clinician' },
      });
      await syncReviewState(tx, profileId);
      return flag;
    });

    // After the commit: the flag stands whether or not the email goes.
    await notifyLeadOfRedFlags(this.mailer, profileId, [row], {
      exceptUserId: member.provider_user_id,
    });
    // And the account holder of a dependent, if they agreed to notifications (V-W13-8).
    await this.parentNotifier?.notify(profileId, {
      type: 'red_flag_raised',
      eventId: row.id,
      acute: row.flag_key === 'acute',
      flagIds: [row.id],
    });
    return toRedFlagView(row);
  }

  async clear(caller: Caller, profileId: string, flagId: string, input: RedFlagClearInput) {
    const actor = await resolveProfileActor(caller, profileId);
    const lead = actor.membership;
    if (!lead?.is_lead) {
      throw new ForbiddenError('Only the active lead of the care team can clear a red flag');
    }
    assertUuid(flagId, 'flagId');

    const row = await db.transaction(async (tx) => {
      await lockRroState(tx, profileId);
      const [seat] = await tx
        .select()
        .from(care_team_member)
        .where(
          and(
            eq(care_team_member.id, lead.id),
            eq(care_team_member.status, 'active'),
            eq(care_team_member.is_lead, true),
          ),
        )
        .for('share')
        .limit(1);
      if (!seat)
        throw new ForbiddenError('Only the active lead of the care team can clear a red flag');

      const [flag] = await tx
        .select()
        .from(profile_red_flags)
        .where(and(eq(profile_red_flags.id, flagId), eq(profile_red_flags.profile_id, profileId)))
        .for('update')
        .limit(1);
      if (!flag) throw new NotFoundError('Red flag');
      if (flag.status === 'cleared') {
        throw new ConflictError('This red flag is already cleared', 'RED_FLAG_ALREADY_CLEARED');
      }

      const [cleared] = await tx
        .update(profile_red_flags)
        .set({
          status: 'cleared',
          cleared_by_auth_id: caller.authId,
          cleared_at: new Date(),
          clear_note: input.note,
        })
        .where(eq(profile_red_flags.id, flagId))
        .returning();
      if (!cleared) throw new Error('profile_red_flags update returned no row');

      const state = await syncReviewState(tx, profileId);
      await tx.insert(care_team_audit).values({
        membership_id: lead.id,
        profile_id: profileId,
        action: 'red_flag_cleared',
        actor_user_id: lead.provider_user_id,
        metadata: {
          flag_id: cleared.id,
          flag_key: cleared.flag_key,
          remaining_open: state.openCount,
        },
      });
      return cleared;
    });
    return toRedFlagView(row);
  }

  async list(caller: Caller, profileId: string, status: RedFlagStatusFilter) {
    const actor = await resolveProfileActor(caller, profileId);
    if (!actor.membership && !actor.isAdmin) {
      throw new ForbiddenError('Only the care team of this profile can read its red flags');
    }

    const [state] = await db
      .select({
        review_required: rro_state.review_required,
        review_reason: rro_state.review_reason,
      })
      .from(rro_state)
      .where(eq(rro_state.profile_id, profileId))
      .limit(1);
    const rows = await db
      .select()
      .from(profile_red_flags)
      .where(
        status === 'all'
          ? eq(profile_red_flags.profile_id, profileId)
          : and(eq(profile_red_flags.profile_id, profileId), eq(profile_red_flags.status, status)),
      )
      .orderBy(desc(profile_red_flags.raised_at), desc(profile_red_flags.id))
      .limit(200);
    const open = status === 'open' ? rows : await openRedFlags(db, profileId);
    return {
      review_required: state?.review_required ?? false,
      review_reason: state?.review_reason ?? null,
      open_count: open.length,
      flags: rows.map(toRedFlagView),
    };
  }
}
