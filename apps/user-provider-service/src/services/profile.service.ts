import { BadRequestError, NotFoundError, UnprocessableEntityError } from '@longeny/errors';
import {
  type CaregiverConsentType,
  type ClassifierRedFlagInput,
  type RroDomain,
  type RroState,
  type RroSuggestionSource,
  isRedFlagStepBackFrom,
  isValidRroTransition,
} from '@longeny/types';
import { createLogger, decrypt, encrypt } from '@longeny/utils';
import { uuidSchema } from '@longeny/validators';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  care_plans,
  care_team_audit,
  care_team_member,
  caregiver_consent,
  caregiver_consent_audit,
  notification_log,
  notification_targets,
  profiles,
  rro_state,
  rro_transition,
  users,
} from '../db/schema.js';
import { supersedeProfileTasks } from './care-plan-task.service.js';
import { consentStateFor, consentStatesFor } from './consent-state.js';
import { lookupHash } from './lookup-hash.js';
import type { MailerService } from './mailer.service.js';
import { ParentNotificationService } from './parent-notification.service.js';
import {
  assertNoOpenRedFlags,
  isClinicalReviewRequired,
  openRedFlags,
  raiseClassifierFlags,
  recordBlockedAttempt,
} from './red-flag-gate.js';
import { notifyLeadOfRedFlags } from './red-flag-notify.js';

const logger = createLogger('profile-service');

// The state union comes from the taxonomy, not a second copy of it.
type RroStateValue = RroState;
type NotifyChannel = 'sms' | 'email' | 'calendar';

/**
 * G77: what the account holder may read of a profile's RRO state (docs/23: "told only how much,
 * not what"). The care team gets the specific text from the red-flag list and the case detail.
 * The shape is unchanged: `review_reason` stays present, generic while a review is open and
 * null otherwise, and a suggestion driven by a red flag does not name the flag in its rationale.
 */
export const OWNER_REVIEW_REASON = 'clinical_review';
export const OWNER_FLAG_RATIONALE = 'Clinical review required';
export function ownerRroView<T extends typeof rro_state.$inferSelect>(state: T): T {
  return {
    ...state,
    review_reason: state.review_required ? OWNER_REVIEW_REASON : null,
    suggested_rationale:
      state.review_required && state.suggested_rationale?.startsWith('Red flag')
        ? OWNER_FLAG_RATIONALE
        : state.suggested_rationale,
  };
}

/** A drizzle transaction handle, so one caller can run several writes atomically. */
export type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * ProfileService — multi-profile / family (RRO) tenancy.
 *
 * One authenticated account (users row, keyed by auth_id from the JWT) owns many
 * profiles. A profile is the SUBJECT of care. Parent/dependent profiles have no
 * login; they are reached only through notification_targets. Every method that
 * takes a profileId first proves the profile belongs to the calling account
 * (ownership guard) before touching any data.
 */
export class ProfileService {
  private readonly parentNotifier: ParentNotificationService;

  constructor(
    private encryptionKey: string,
    private mailer: MailerService,
    parentNotifier?: ParentNotificationService,
  ) {
    this.parentNotifier = parentNotifier ?? new ParentNotificationService(mailer);
  }

  // ── Account resolution ──

  /** Resolve the internal users row for the authenticated account (auth_id → user). */
  private async resolveAccount(authId: string) {
    const [user] = await db.select().from(users).where(eq(users.auth_id, authId)).limit(1);
    if (!user) throw new NotFoundError('Account');
    return user;
  }

  /**
   * The single ownership gate and the one choke point for the "acting-as
   * profile" model. Every profile-scoped read and write goes through it, so the
   * rule lives here rather than in each handler.
   *
   * A deactivated profile is treated as gone. `DELETE` is a soft delete — the row
   * stays for audit — but to the caller the person has been removed, and every
   * route must agree with the list they see. Without the status check a deleted
   * profile stayed readable, editable, consentable and, worst of all,
   * contactable: a notification target could be added to it and a message
   * actually delivered to someone the account had removed.
   *
   * `includeInactive` exists for the few callers that must reach a deactivated
   * row on purpose — deactivation itself, so a repeated DELETE stays idempotent
   * rather than answering 404 the second time. It is opt-in precisely so that
   * adding a new route cannot pick it up by accident.
   *
   * Wrong owner, missing, and deactivated all raise the same NotFoundError: a
   * 403 would confirm the row exists.
   */
  async assertOwnership(
    authId: string,
    profileId: string,
    { includeInactive = false }: { includeInactive?: boolean } = {},
  ) {
    // Postgres raises on a malformed uuid cast, which surfaced as a 500 for any
    // client that passed a bad route parameter. Reject it here, before the
    // query, so every {id} route answers the same way. 400 rather than 404: the
    // id is syntactically not an id, which tells the caller nothing about
    // whether any profile exists.
    if (!uuidSchema.safeParse(profileId).success) {
      throw new BadRequestError('profileId must be a UUID');
    }

    const account = await this.resolveAccount(authId);
    const [profile] = await db.select().from(profiles).where(eq(profiles.id, profileId)).limit(1);
    if (!profile || profile.account_user_id !== account.id) {
      throw new NotFoundError('Profile');
    }
    if (!includeInactive && profile.status !== 'active') {
      throw new NotFoundError('Profile');
    }
    return { account, profile };
  }

  /**
   * The ownership question, answered for another service.
   *
   * ai-content, booking and payment store profile-scoped rows in their own
   * databases and cannot join to `profiles`. They ask here instead, over HMAC,
   * so the rule that decides who may act as a profile exists once — in
   * `assertOwnership` above — rather than once per service.
   *
   * No `profileId` means the account owner's own `self` profile, matching a
   * request that carries no `X-Active-Profile-Id`.
   *
   * The reply carries no PII: an id, the relation and whether the profile is
   * still active. The caller needs to scope a query, not to render a person.
   */
  async resolveForService(authId: string, profileId?: string) {
    let resolved: {
      profileId: string;
      accountUserId: string;
      relation: string;
      isSelf: boolean;
      status: string;
    };
    if (!profileId) {
      const selfId = await this.getSelfProfileId(authId);
      const [self] = await db.select().from(profiles).where(eq(profiles.id, selfId)).limit(1);
      resolved = {
        profileId: selfId,
        accountUserId: self.account_user_id,
        relation: self.relation,
        isSelf: true,
        status: self.status,
      };
    } else {
      const { profile } = await this.assertOwnership(authId, profileId);
      resolved = {
        profileId: profile.id,
        accountUserId: profile.account_user_id,
        relation: profile.relation,
        isSelf: profile.is_self,
        status: profile.status,
      };
    }

    // The care stage travels with the ownership answer so a caller that
    // records "what stage was this person in" (a report upload) needs no second
    // call, and cannot read the stage of a profile it does not own.
    const [state] = await db
      .select({ current: rro_state.current_state })
      .from(rro_state)
      .where(eq(rro_state.profile_id, resolved.profileId))
      .limit(1);
    // V-W13-4: the label travels with the ownership answer, so ai-content can say what a profile's
    // consent is without a second call. It is the owner's own information.
    const consent = await consentStateFor(resolved.profileId);
    return {
      ...resolved,
      rroState: state?.current ?? null,
      consentStatus: consent.status,
      consentBlocks: consent.blocks,
    };
  }

  /**
   * Ensure the account owner always has exactly one active 'self' profile (V-W13-9, G114).
   *
   * Safe under concurrency, including two user-provider instances consuming the same registration
   * event: the check-then-insert runs under a per-account transaction advisory lock, and the insert
   * is `ON CONFLICT DO NOTHING`, so the partial unique index `profiles_one_active_self_idx` (when
   * present) turns a lost race into a no-op rather than a second profile. No conflict target is
   * named, so the code still works on a database where the migration left the index out because an
   * account held duplicate data. The creation rows (rro_state, first transition) are written in the
   * same transaction, and only by the caller that actually inserted.
   */
  private async ensureSelfProfile(
    accountUserId: string,
    firstName: string,
    lastName: string | null,
  ) {
    const findActiveSelf = (conn: Pick<typeof db, 'select'>) =>
      conn
        .select()
        .from(profiles)
        .where(
          and(
            eq(profiles.account_user_id, accountUserId),
            eq(profiles.is_self, true),
            eq(profiles.status, 'active'),
          ),
        )
        .orderBy(asc(profiles.created_at), asc(profiles.id))
        .limit(1);

    // Fast path, no transaction: the self profile almost always exists already.
    const [existing] = await findActiveSelf(db);
    if (existing) return existing;

    return db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`self-profile:${accountUserId}`}, 0))`,
      );
      const [raced] = await findActiveSelf(tx);
      if (raced) return raced;

      const [created] = await tx
        .insert(profiles)
        .values({
          account_user_id: accountUserId,
          relation: 'self',
          is_self: true,
          first_name: firstName,
          last_name: lastName,
          status: 'active',
        })
        .onConflictDoNothing()
        .returning();
      if (!created) {
        const [winner] = await findActiveSelf(tx);
        if (winner) return winner;
        throw new Error('Self profile insert conflicted but no active self profile exists');
      }
      await this.initRroState(created.id, undefined, 'system', tx);
      return created;
    });
  }

  // ── Profiles CRUD ──

  /**
   * The account owner's own profile id, creating it if this is the first call.
   * Requests that carry no X-Active-Profile-Id act as this profile.
   */
  async getSelfProfileId(authId: string): Promise<string> {
    const account = await this.resolveAccount(authId);
    const self = await this.ensureSelfProfile(account.id, account.first_name, account.last_name);
    return self.id;
  }

  async listProfiles(authId: string) {
    const account = await this.resolveAccount(authId);
    await this.ensureSelfProfile(account.id, account.first_name, account.last_name);
    // Deactivated profiles are kept for audit, not shown. Without this filter a
    // DELETE reported success and the profile stayed in the caller's list.
    // `profiles_account_status_idx` covers exactly this pair.
    const rows = await db
      .select()
      .from(profiles)
      .where(and(eq(profiles.account_user_id, account.id), eq(profiles.status, 'active')))
      .orderBy(desc(profiles.is_self), desc(profiles.created_at));
    const states = await consentStatesFor(rows.map((p) => p.id));
    return rows.map((p) => ({
      ...this.sanitizeProfile(p),
      consent_status: states.get(p.id)?.status ?? 'not_requested',
    }));
  }

  async getProfile(authId: string, profileId: string) {
    const { profile } = await this.assertOwnership(authId, profileId);
    const [state] = await db
      .select()
      .from(rro_state)
      .where(eq(rro_state.profile_id, profileId))
      .limit(1);
    const consent = await consentStateFor(profileId);
    return {
      ...this.sanitizeProfile(profile),
      rroState: state ? ownerRroView(state) : null,
      consent_status: consent.status,
    };
  }

  async createProfile(
    authId: string,
    data: {
      relation: string;
      firstName: string;
      lastName?: string;
      email?: string;
      phone?: string;
      dateOfBirth?: string;
      gender?: string;
      avatarUrl?: string;
      notes?: string;
      goal?: string;
    },
  ) {
    const account = await this.resolveAccount(authId);
    await this.ensureSelfProfile(account.id, account.first_name, account.last_name);

    if (data.relation === 'self') {
      const [selfExists] = await db
        .select({ id: profiles.id })
        .from(profiles)
        .where(and(eq(profiles.account_user_id, account.id), eq(profiles.is_self, true)))
        .limit(1);
      if (selfExists) throw new BadRequestError('A self profile already exists for this account');
    }

    const [created] = await db
      .insert(profiles)
      .values({
        account_user_id: account.id,
        relation: data.relation as any,
        is_self: false,
        first_name: data.firstName,
        last_name: data.lastName ?? null,
        email: data.email ?? null,
        phone_encrypted: data.phone ? encrypt(data.phone, this.encryptionKey) : null,
        phone_hash: data.phone ? lookupHash(data.phone, this.encryptionKey) : null,
        date_of_birth_encrypted: data.dateOfBirth
          ? encrypt(data.dateOfBirth, this.encryptionKey)
          : null,
        gender: (data.gender as any) ?? null,
        avatar_url: data.avatarUrl ?? null,
        notes: data.notes ?? null,
        status: 'active',
      })
      .returning();

    await this.initRroState(created.id, data.goal, 'system');
    logger.info(`Profile created ${created.id} (${data.relation}) for account ${account.id}`);
    return this.getProfile(authId, created.id);
  }

  async updateProfile(authId: string, profileId: string, data: Record<string, any>) {
    await this.assertOwnership(authId, profileId);

    const update: Record<string, unknown> = { updated_at: new Date() };
    if (data.relation !== undefined) update.relation = data.relation;
    if (data.firstName !== undefined) update.first_name = data.firstName;
    if (data.lastName !== undefined) update.last_name = data.lastName;
    if (data.email !== undefined) update.email = data.email;
    if (data.gender !== undefined) update.gender = data.gender;
    if (data.avatarUrl !== undefined) update.avatar_url = data.avatarUrl;
    if (data.notes !== undefined) update.notes = data.notes;
    if (data.phone !== undefined) {
      update.phone_encrypted = data.phone ? encrypt(data.phone, this.encryptionKey) : null;
      update.phone_hash = data.phone ? lookupHash(data.phone, this.encryptionKey) : null;
    }
    if (data.dateOfBirth !== undefined) {
      update.date_of_birth_encrypted = data.dateOfBirth
        ? encrypt(data.dateOfBirth, this.encryptionKey)
        : null;
    }

    await db
      .update(profiles)
      .set(update as any)
      .where(eq(profiles.id, profileId));
    return this.getProfile(authId, profileId);
  }

  /**
   * Soft-deactivate a profile. The self profile cannot be deactivated.
   *
   * Reaches inactive rows so that deleting twice stays idempotent — a caller
   * retrying a request it already made should not be told the person never
   * existed.
   */
  async deactivateProfile(authId: string, profileId: string) {
    const { account, profile } = await this.assertOwnership(authId, profileId, {
      includeInactive: true,
    });
    if (profile.is_self)
      throw new BadRequestError('The account owner (self) profile cannot be deactivated');
    // One transaction: a deactivated profile with a clinician still holding
    // standing access, or a live care plan, is worse than an unwanted email.
    // Rows are kept for audit; the access is not. Re-running on an already
    // inactive profile finds nothing live and writes nothing.
    await db.transaction(async (tx) => {
      const now = new Date();
      await tx
        .update(profiles)
        .set({ status: 'inactive', updated_at: now })
        .where(eq(profiles.id, profileId));

      const ended = await tx
        .update(care_team_member)
        .set({
          status: 'removed',
          removed_reason: 'profile_deactivated',
          removed_by: account.id,
          removed_at: now,
          updated_at: now,
        })
        .where(
          and(
            eq(care_team_member.profile_id, profileId),
            inArray(care_team_member.status, ['active', 'pending_consent']),
          ),
        )
        .returning({ id: care_team_member.id });
      if (ended.length > 0) {
        await tx.insert(care_team_audit).values(
          ended.map((m) => ({
            membership_id: m.id,
            profile_id: profileId,
            action: 'removed',
            actor_user_id: account.id,
            metadata: { reason: 'profile_deactivated' },
          })),
        );
      }

      await tx
        .update(care_plans)
        .set({ status: 'archived', updated_at: now })
        .where(and(eq(care_plans.profile_id, profileId), eq(care_plans.status, 'active')));
      // The plan's tasks end with it: nothing is left to check in against.
      await supersedeProfileTasks(tx, profileId, now);
    });
    return { id: profileId, status: 'inactive' as const };
  }

  /**
   * Validate that the account may act as this profile and return the active
   * context. The model is stateless — the client sends X-Active-Profile-Id on
   * subsequent requests; this endpoint proves ownership up front.
   */
  async activateProfile(authId: string, profileId: string) {
    const { account, profile } = await this.assertOwnership(authId, profileId);
    if (profile.status !== 'active')
      throw new BadRequestError('Cannot switch to an inactive profile');
    const [state] = await db
      .select()
      .from(rro_state)
      .where(eq(rro_state.profile_id, profileId))
      .limit(1);
    const consent = await consentStateFor(profileId);
    return {
      accountUserId: account.id,
      activeProfileId: profile.id,
      profile: { ...this.sanitizeProfile(profile), consent_status: consent.status },
      rroState: state ? ownerRroView(state) : null,
    };
  }

  // ── Caregiver consent ──

  async recordConsent(
    authId: string,
    profileId: string,
    data: {
      // The taxonomy, not `string`. The validator already rejects anything else,
      // but typing it loosely here is what let the free-text column survive: a
      // second caller could reach this method without going through the route.
      consentType: CaregiverConsentType;
      status?: 'granted' | 'revoked';
      documentUrl?: string;
      notes?: string;
    },
  ) {
    const { account } = await this.assertOwnership(authId, profileId);
    const status = data.status ?? 'granted';

    const [existing] = await db
      .select()
      .from(caregiver_consent)
      .where(
        and(
          eq(caregiver_consent.profile_id, profileId),
          eq(caregiver_consent.consent_type, data.consentType),
        ),
      )
      .limit(1);

    let record: typeof caregiver_consent.$inferSelect;
    if (existing) {
      [record] = await db
        .update(caregiver_consent)
        .set({
          status,
          document_url: data.documentUrl ?? existing.document_url,
          notes: data.notes ?? existing.notes,
          revoked_at: status === 'revoked' ? new Date() : null,
          granted_at: status === 'granted' ? new Date() : existing.granted_at,
          granted_by: account.id,
          updated_at: new Date(),
        })
        .where(eq(caregiver_consent.id, existing.id))
        .returning();
    } else {
      [record] = await db
        .insert(caregiver_consent)
        .values({
          profile_id: profileId,
          account_user_id: account.id,
          consent_type: data.consentType,
          status,
          granted_by: account.id,
          revoked_at: status === 'revoked' ? new Date() : null,
          document_url: data.documentUrl ?? null,
          notes: data.notes ?? null,
        })
        .returning();
    }

    await db.insert(caregiver_consent_audit).values({
      consent_id: record.id,
      profile_id: profileId,
      action: existing ? 'updated' : status,
      actor_user_id: account.id,
      metadata: { consentType: data.consentType, status },
    });

    return record;
  }

  async getConsent(authId: string, profileId: string) {
    await this.assertOwnership(authId, profileId);
    const rows = await db
      .select()
      .from(caregiver_consent)
      .where(eq(caregiver_consent.profile_id, profileId))
      .orderBy(desc(caregiver_consent.updated_at));
    return rows;
  }

  // ── RRO state ──

  private async initRroState(
    profileId: string,
    goal: string | undefined,
    source: string,
    conn: Pick<typeof db, 'insert'> = db,
  ) {
    await conn.insert(rro_state).values({
      profile_id: profileId,
      current_state: 'intake',
      goal: goal ?? null,
    });
    await conn.insert(rro_transition).values({
      profile_id: profileId,
      from_state: null,
      to_state: 'intake',
      reason: 'Profile created',
      source,
    });
  }

  async getRroState(authId: string, profileId: string) {
    await this.assertOwnership(authId, profileId);
    const [state] = await db
      .select()
      .from(rro_state)
      .where(eq(rro_state.profile_id, profileId))
      .limit(1);
    if (!state) throw new NotFoundError('RRO state');
    const history = await db
      .select()
      .from(rro_transition)
      .where(eq(rro_transition.profile_id, profileId))
      .orderBy(desc(rro_transition.created_at))
      .limit(20);
    // The account holder learns that review is required and how many flags are open, not what
    // the clinicians wrote (the flags themselves are the care team's: GET /profiles/:id/red-flags).
    const open = await openRedFlags(db, profileId);
    return { ...ownerRroView(state), open_red_flag_count: open.length, history };
  }

  /**
   * Current RRO state and recent history for a trusted service caller.
   *
   * The classifier needs the profile's history to see a regression, and it
   * authenticates with HMAC rather than a user token, so it cannot use the
   * account-scoped read above. Ownership was already established by whichever
   * request triggered the classification.
   */
  async getRroStateForService(profileId: string) {
    await this.assertActiveProfileForService(profileId);

    const [state] = await db
      .select()
      .from(rro_state)
      .where(eq(rro_state.profile_id, profileId))
      .limit(1);

    const history = await db
      .select({
        state: rro_transition.to_state,
        enteredAt: rro_transition.created_at,
        source: rro_transition.source,
      })
      .from(rro_transition)
      .where(eq(rro_transition.profile_id, profileId))
      .orderBy(rro_transition.created_at)
      .limit(50);

    return {
      profileId,
      currentState: state?.current_state ?? null,
      goal: state?.goal ?? null,
      enteredAt: state?.entered_at ?? null,
      reviewRequired: state?.review_required ?? false,
      history,
    };
  }

  /**
   * The service-caller equivalent of `assertOwnership`.
   *
   * The internal HMAC routes are reached by another service, not by the account
   * holder, so there is no account to check ownership against and they never
   * pass through `assertOwnership`. What they still owe is its *status* rule: a
   * deactivated profile is gone. Three of them looked the row up directly and
   * checked only that it existed, so a removed person stayed reachable through
   * exactly the paths that act on their behalf — including the one that emails
   * a human being.
   *
   * It lives here, in one place, because the reason it was missed is that the
   * rule was written out by hand at each call site and one copy simply never
   * grew it.
   */
  async assertActiveProfileForService(profileId: string) {
    const [profile] = await db
      .select({ id: profiles.id, status: profiles.status })
      .from(profiles)
      .where(eq(profiles.id, profileId))
      .limit(1);
    // Missing and deactivated answer the same way, as everywhere else.
    if (!profile || profile.status !== 'active') throw new NotFoundError('Profile');
    return profile;
  }

  /**
   * Record an RRO transition (internal — called by the AI classifier or a
   * clinician action via HMAC). Updates the current state and appends history.
   * No auth guard here: the caller is a trusted service. Profile existence is
   * still verified.
   *
   * The move itself is validated against the taxonomy. Care can advance, hold or
   * fall back one step; it cannot skip from `intake` to `optimise`. That rule
   * lived in `@longeny/types` and was called from nowhere, so any caller — the
   * classifier included — could write any state it liked. A move the model does
   * not permit is refused here, at the one place every caller passes through,
   * rather than in each caller.
   */
  async recordTransition(
    data: {
      profileId: string;
      toState: RroStateValue;
      reason?: string;
      source?: string;
      goal?: string;
      metadata?: Record<string, unknown>;
      /** V-W12-6: the transition review the lead saw; stored on the transition row. */
      reviewSnapshot?: unknown;
      /** V-W12-6: the lead confirmed a stage the review did not support. */
      overrideOfReview?: boolean;
      /**
       * Carry-forward D19, passed only by the lead's confirm: while a red flag is open,
       * optimise may fall back to reverse in one step, and that one move is not refused by the
       * clinical-review gate (it is the answer to the flag).
       */
      redFlagStepBack?: boolean;
    },
    /** Run inside the caller's transaction (the physician confirm), otherwise on its own. */
    tx?: DbTx,
  ) {
    // The physician-confirm gate (framework section 13): an AI result is a suggestion, never a
    // move. Refused here, at the one place every writer passes through; the database has
    // the same rule as a CHECK constraint so a path that bypasses this class still fails.
    if (data.source === 'ai_classifier') {
      throw new UnprocessableEntityError(
        "'ai_classifier' may not move an RRO state; send a suggestion and let the lead physician confirm",
        'AI_SOURCE_NOT_ALLOWED',
      );
    }
    await this.assertActiveProfileForService(data.profileId);

    const run = async (q: DbTx) => {
      const [current] = await q
        .select()
        .from(rro_state)
        .where(eq(rro_state.profile_id, data.profileId))
        .for('update')
        .limit(1);
      // Framework section 8: no routine stage change while a red flag is open, whoever asks.
      // The one exception is D19: the lead's step back from restore or optimise to reverse under an open flag.
      const fromState = current?.current_state ?? null;
      let openFlagStepBack = false;
      if (current) {
        if (
          data.redFlagStepBack === true &&
          data.source === 'clinician' &&
          isRedFlagStepBackFrom(fromState) &&
          data.toState === 'reverse'
        ) {
          openFlagStepBack = (await openRedFlags(q, data.profileId)).length > 0;
        }
        if (!openFlagStepBack) await assertNoOpenRedFlags(q, data.profileId);
      }

      if (
        fromState &&
        fromState !== data.toState &&
        !isValidRroTransition(fromState, data.toState, { openRedFlag: openFlagStepBack })
      ) {
        throw new UnprocessableEntityError(
          `RRO state cannot move from '${fromState}' to '${data.toState}'`,
          'INVALID_TRANSITION',
          { from: fromState, to: data.toState },
        );
      }

      if (current) {
        await q
          .update(rro_state)
          .set({
            current_state: data.toState,
            goal: data.goal ?? current.goal,
            entered_at: new Date(),
            // Any move makes a pending suggestion stale.
            suggested_state: null,
            suggested_by: null,
            suggested_at: null,
            suggested_classification_id: null,
            suggested_rationale: null,
            updated_at: new Date(),
          })
          .where(eq(rro_state.profile_id, data.profileId));
      } else {
        await q.insert(rro_state).values({
          profile_id: data.profileId,
          current_state: data.toState,
          goal: data.goal ?? null,
        });
      }

      const [transition] = await q
        .insert(rro_transition)
        .values({
          profile_id: data.profileId,
          from_state: fromState,
          to_state: data.toState,
          reason: data.reason ?? null,
          source: data.source ?? 'system',
          metadata: data.metadata ?? null,
          review_snapshot: data.reviewSnapshot ?? null,
          override_of_review: data.overrideOfReview ?? false,
        })
        .returning();
      if (!transition) throw new Error('rro_transition insert returned no row');
      return { fromState, transitionId: transition.id };
    };

    let moved: Awaited<ReturnType<typeof run>>;
    try {
      moved = tx ? await run(tx) : await db.transaction(run);
    } catch (error) {
      // A caller with its own transaction (the lead's confirm) records the refusal itself.
      if (!tx && isClinicalReviewRequired(error)) {
        await recordBlockedAttempt({
          profileId: data.profileId,
          operation: 'rro_transition',
          error,
        });
      }
      throw error;
    }
    const { fromState, transitionId } = moved;

    logger.info(
      `RRO transition ${data.profileId}: ${fromState ?? 'none'} → ${data.toState} (${data.source ?? 'system'})`,
    );
    return {
      profileId: data.profileId,
      fromState,
      toState: data.toState,
      transitionId,
    };
  }

  /**
   * Record a suggestion on `rro_state` (internal, HMAC). This is the only thing the AI
   * classifier and the rules engine may do to a profile's stage: put a proposal in front of
   * the lead physician. It never touches `current_state` and never writes a transition.
   *
   * - A suggestion equal to the current state records nothing and clears nothing: there
   *   is nothing to decide, and an earlier suggestion for another state stays pending.
   * - A state the taxonomy cannot reach from the current one is refused (422), same rule as
   *   a move, so the lead is never offered a state they could not confirm.
   * - A newer suggestion replaces an older one.
   */
  async recordSuggestion(data: {
    profileId: string;
    suggestedState: Exclude<RroStateValue, 'intake'>;
    suggestedBy: RroSuggestionSource;
    classificationId: string;
    rationale: string;
    redFlags?: ClassifierRedFlagInput[];
    acuteDomains?: RroDomain[];
  }) {
    await this.assertActiveProfileForService(data.profileId);

    // Red flags first, in a transaction of their own: a flag is true whatever becomes of the
    // stage suggestion (a profile in `optimise` cannot be offered Reverse, but is still flagged).
    const hasFlags = (data.redFlags?.length ?? 0) > 0 || (data.acuteDomains?.length ?? 0) > 0;
    const flagOutcome = hasFlags
      ? await db.transaction((tx) =>
          raiseClassifierFlags(tx, data.profileId, {
            classificationId: data.classificationId,
            redFlags: data.redFlags,
            acuteDomains: data.acuteDomains,
          }),
        )
      : null;
    if (flagOutcome && flagOutcome.created.length > 0) {
      await notifyLeadOfRedFlags(this.mailer, data.profileId, flagOutcome.created);
      // The account holder of a dependent, if they agreed to notifications (V-W13-8). One message
      // per call however many flags were raised; the flag ids only key it, they are not in it.
      const ids = flagOutcome.created.map((f) => f.id).sort();
      await this.parentNotifier.notify(data.profileId, {
        type: 'red_flag_raised',
        eventId: ids[0] as string,
        acute: flagOutcome.created.some((f) => f.flag_key === 'acute'),
        flagIds: ids,
      });
    }

    const result = await db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(rro_state)
        .where(eq(rro_state.profile_id, data.profileId))
        .for('update')
        .limit(1);
      if (!current) throw new NotFoundError('RRO state');

      // Section 7: while a red flag is open the overall suggestion is Reverse, whatever this
      // classification says. The stage itself still moves only on the lead's confirm.
      const flagged = current.review_required;
      const target: Exclude<RroStateValue, 'intake'> = flagged ? 'reverse' : data.suggestedState;

      if (current.current_state === target) {
        return {
          profileId: data.profileId,
          recorded: false as const,
          reason: 'same_as_current' as const,
          currentState: current.current_state,
        };
      }
      // D19: with a flag open, optimise may fall back to reverse in one step.
      if (!isValidRroTransition(current.current_state, target, { openRedFlag: flagged })) {
        // A flagged profile is still flagged: say the suggestion was not placed, do not fail.
        if (flagged) {
          return {
            profileId: data.profileId,
            recorded: false as const,
            reason: 'not_reachable_from_current' as const,
            currentState: current.current_state,
          };
        }
        throw new UnprocessableEntityError(
          `RRO state cannot move from '${current.current_state}' to '${target}'`,
          'INVALID_TRANSITION',
          { from: current.current_state, to: target },
        );
      }

      const now = new Date();
      await tx
        .update(rro_state)
        .set({
          suggested_state: target,
          suggested_by: data.suggestedBy,
          suggested_at: now,
          suggested_classification_id: data.classificationId,
          suggested_rationale: data.rationale,
          updated_at: now,
        })
        .where(eq(rro_state.profile_id, data.profileId));

      logger.info(
        `RRO suggestion ${data.profileId}: ${current.current_state} → ${target} (${data.suggestedBy})`,
      );
      return {
        profileId: data.profileId,
        recorded: true as const,
        currentState: current.current_state,
        suggestedState: target,
        suggestedBy: data.suggestedBy,
        suggestedAt: now,
        classificationId: data.classificationId,
      };
    });

    return flagOutcome
      ? {
          ...result,
          redFlags: {
            raised: flagOutcome.created.length,
            duplicates: flagOutcome.duplicates,
            openCount: flagOutcome.openCount,
            reviewRequired: flagOutcome.reviewRequired,
          },
        }
      : result;
  }

  // ── Notification targets + parent notifications ──

  async addNotificationTarget(
    authId: string,
    profileId: string,
    data: {
      channel: NotifyChannel;
      destination: string;
      calendarId?: string;
    },
  ) {
    await this.assertOwnership(authId, profileId);
    const [target] = await db
      .insert(notification_targets)
      .values({
        profile_id: profileId,
        channel: data.channel,
        destination_encrypted: encrypt(data.destination, this.encryptionKey),
        destination_hash: lookupHash(data.destination, this.encryptionKey),
        calendar_id: data.calendarId ?? null,
      })
      .returning({
        id: notification_targets.id,
        profile_id: notification_targets.profile_id,
        channel: notification_targets.channel,
        is_active: notification_targets.is_active,
        created_at: notification_targets.created_at,
      });
    return target;
  }

  /**
   * Route a notification to a dependent profile that has no login.
   *
   * Fans out to the profile's active targets — every channel unless one is
   * named — and records each attempt in the log.
   *
   * Delivery is real for `email` and `calendar`: the message is sent and the log
   * row moves to `sent` or to `failed` with the reason. It used to stop at
   * `queued`, with nothing consuming the queue, so every message a family
   * believed had gone out had never left the building.
   *
   * `sms` has no transport yet, and is recorded as `failed` with that reason
   * rather than `queued`. A row that says queued is a promise that something
   * will send it; there is nothing to make that true, and a visible gap is worth
   * more than a comforting status.
   */
  async notifyProfile(data: {
    profileId: string;
    channel?: NotifyChannel;
    subject?: string;
    body: string;
    metadata?: Record<string, unknown>;
    /** An ICS invite, for the calendar channel. */
    attachment?: { filename: string; contentType: string; content: string; method?: string };
  }) {
    // A deactivated profile keeps its notification targets — the rows are
    // audit, not reach. Without this the account removed someone and a
    // scheduler still emailed them; verified live before the guard existed.
    await this.assertActiveProfileForService(data.profileId);

    const conditions = [
      eq(notification_targets.profile_id, data.profileId),
      eq(notification_targets.is_active, true),
    ];
    if (data.channel) conditions.push(eq(notification_targets.channel, data.channel));
    const targets = await db
      .select()
      .from(notification_targets)
      .where(and(...conditions));

    if (targets.length === 0) {
      const [entry] = await db
        .insert(notification_log)
        .values({
          profile_id: data.profileId,
          channel: data.channel ?? 'email',
          subject: data.subject ?? null,
          body: data.body,
          status: 'failed',
          error: 'No active notification target for this profile/channel',
          metadata: data.metadata ?? null,
        })
        .returning();
      return { profileId: data.profileId, delivered: 0, entries: [entry] };
    }

    const entries = [];
    let deliveredCount = 0;

    for (const target of targets) {
      // Recorded before the attempt, so a crash mid-send leaves evidence that
      // something was tried rather than no trace at all.
      const [entry] = await db
        .insert(notification_log)
        .values({
          profile_id: data.profileId,
          target_id: target.id,
          channel: target.channel,
          subject: data.subject ?? null,
          body: data.body,
          status: 'queued',
          metadata: data.metadata ?? null,
        })
        .returning();

      const outcome = await this.deliver(target, data);
      const [settled] = await db
        .update(notification_log)
        .set({
          status: outcome.delivered ? 'sent' : 'failed',
          error: outcome.error ?? null,
          sent_at: outcome.delivered ? new Date() : null,
        })
        .where(eq(notification_log.id, entry.id))
        .returning();

      if (outcome.delivered) deliveredCount++;
      entries.push(settled);
    }

    logger.info(
      `Notified profile ${data.profileId}: ${deliveredCount}/${entries.length} delivered`,
    );
    return {
      profileId: data.profileId,
      delivered: deliveredCount,
      attempted: entries.length,
      entries,
    };
  }

  /**
   * Send one notification on one target's channel.
   *
   * The destination is decrypted here and nowhere else, held only for the length
   * of the send, and never returned or logged.
   */
  private async deliver(
    target: typeof notification_targets.$inferSelect,
    data: {
      subject?: string;
      body: string;
      attachment?: { filename: string; contentType: string; content: string; method?: string };
    },
  ): Promise<{ delivered: boolean; error?: string }> {
    if (target.channel === 'sms') {
      return { delivered: false, error: 'No SMS transport is configured' };
    }

    let destination: string;
    try {
      destination = decrypt(target.destination_encrypted, this.encryptionKey);
    } catch {
      return { delivered: false, error: 'Stored destination could not be decrypted' };
    }

    return this.mailer.send({
      to: destination,
      subject: data.subject ?? 'A message from Longeny',
      text: data.body,
      attachment: data.attachment,
    });
  }

  async getNotifications(authId: string, profileId: string) {
    await this.assertOwnership(authId, profileId);
    const rows = await db
      .select()
      .from(notification_log)
      .where(
        and(
          eq(notification_log.profile_id, profileId),
          // Messages to the care team (a red-flag alert to the lead) are not the family's to read.
          sql`COALESCE(${notification_log.metadata}->>'audience', '') <> 'care_team'`,
        ),
      )
      .orderBy(desc(notification_log.created_at))
      .limit(50);
    return rows;
  }

  // ── Helpers ──

  private sanitizeProfile(p: typeof profiles.$inferSelect) {
    // Never leak PII: drop the encrypted blobs AND phone_hash. The hash is a
    // keyed digest, not plaintext, but it is still a correlation key — the same
    // number produces the same digest for every account. Expose only presence
    // booleans.
    const { phone_encrypted, date_of_birth_encrypted, phone_hash, ...rest } = p;
    return {
      ...rest,
      has_phone: Boolean(phone_encrypted),
      has_date_of_birth: Boolean(date_of_birth_encrypted),
    };
  }
}
