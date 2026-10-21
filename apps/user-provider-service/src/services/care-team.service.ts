import { randomUUID } from 'node:crypto';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnprocessableEntityError,
} from '@longeny/errors';
import { createLogger, createServiceClient } from '@longeny/utils';
import { type CareTeamChangeInput, uuidSchema } from '@longeny/validators';
import { and, asc, eq, inArray, ne } from 'drizzle-orm';
import { config } from '../config/index.js';
import { db } from '../db/index.js';
import {
  care_team_audit,
  care_team_member,
  caregiver_consent,
  caregiver_consent_audit,
  profiles,
  providers,
  users,
} from '../db/schema.js';

import { assertConsentOpen, consentStateFor } from './consent-state.js';
const logger = createLogger('care-team-service');

type TxHandle = Parameters<Parameters<typeof db.transaction>[0]>[0];
type MemberRow = typeof care_team_member.$inferSelect;
type CareTeamRole = MemberRow['role'];
type RemovedReason = NonNullable<MemberRow['removed_reason']>;

/** How long the resolver waits for booking before treating it as unreachable. */
const BOOKING_TIMEOUT_MS = 3_000;

/** Who is asking, as read from the verified token. */
export interface CareTeamActor {
  /** JWT `sub`. */
  authId: string;
  roles: readonly string[];
  permissions: readonly string[];
}

export type AccessBasis = 'membership' | 'booking';

export interface ProviderAccess {
  hasAccess: boolean;
  basis: AccessBasis | null;
  /** The membership role; null when access is booking-derived or absent. */
  role: CareTeamRole | null;
  /**
   * V-W13-4: true when the provider WOULD have access but the patient's verified consent blocks it
   * (pending, declined, expired or revoked). `hasAccess` is false; the caller answers 403
   * CONSENT_PENDING instead of 404. Absent otherwise, so existing readers are unaffected.
   */
  consentPending?: boolean;
}

/** What the actor is to this profile. Decides which operations they may attempt. */
type Standing = { kind: 'admin' } | { kind: 'owner' } | { kind: 'member'; membership: MemberRow };

/** Set when a row is written on behalf of a change request, so the audit trail can group and explain it. */
interface ChangeAudit {
  changeId: string;
  reason: string;
}

interface Context {
  actorUserId: string;
  profile: typeof profiles.$inferSelect;
  standing: Standing;
}

/** The slice of the HMAC client the resolver needs; swappable in tests. */
export interface BookingAccessClient {
  get<T>(path: string): Promise<T>;
}

function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } };
  return e?.code === '23505' || e?.cause?.code === '23505';
}

function timeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * CareTeamService — who looks after a patient.
 *
 * A team belongs to a PROFILE, never an account: a nutritionist added for the
 * father must not see the mother. Adding a member only proposes; the account
 * owner's consent is what grants access, so a lead can refer freely and the
 * patient still decides who reads their data.
 *
 * Authority is layered. The route's permission (`care_team:manage`) is
 * necessary and never sufficient: the service also checks the membership row —
 * a provider holding the permission who is not the lead of *this* profile
 * manages nothing. Anyone who has no standing on the profile at all gets 404,
 * never 403, so the answer does not confirm the profile exists.
 */
export class CareTeamService {
  constructor(
    private readonly booking: BookingAccessClient = createServiceClient(
      'user-provider-service',
      config.BOOKING_SERVICE_URL,
      config.HMAC_SECRET,
    ),
  ) {}

  // ── Standing ──

  private isAdmin(actor: CareTeamActor) {
    return actor.roles.includes('admin') || actor.roles.includes('super_admin');
  }

  private can(actor: CareTeamActor, permission: string) {
    return actor.permissions.includes(permission);
  }

  /**
   * The choke point for every route under `/profiles/:id/care-team`. Resolves
   * the actor's users row and their standing on the profile, or raises 404.
   *
   * Deactivated profiles are gone to every caller: an admin cannot read or edit
   * the team of a person the account removed.
   */
  private async context(actor: CareTeamActor, profileId: string): Promise<Context> {
    if (!uuidSchema.safeParse(profileId).success) {
      throw new BadRequestError('profileId must be a UUID');
    }
    const [account] = await db.select().from(users).where(eq(users.auth_id, actor.authId)).limit(1);
    if (!account) throw new NotFoundError('Profile');

    const [profile] = await db.select().from(profiles).where(eq(profiles.id, profileId)).limit(1);
    if (!profile || profile.status !== 'active') throw new NotFoundError('Profile');

    if (this.isAdmin(actor))
      return { actorUserId: account.id, profile, standing: { kind: 'admin' } };
    if (profile.account_user_id === account.id) {
      return { actorUserId: account.id, profile, standing: { kind: 'owner' } };
    }

    // Only an ACTIVE seat counts. pending_consent resolves to no access at all.
    const [membership] = await db
      .select()
      .from(care_team_member)
      .where(
        and(
          eq(care_team_member.profile_id, profileId),
          eq(care_team_member.provider_user_id, account.id),
          eq(care_team_member.status, 'active'),
        ),
      )
      .limit(1);
    if (!membership) throw new NotFoundError('Profile');
    // V-W13-4: a seat on the team reads nothing until the patient's consent is verified.
    await assertConsentOpen(profileId);
    return { actorUserId: account.id, profile, standing: { kind: 'member', membership } };
  }

  /**
   * Admin or the active lead, holding `care_team:manage`. Permission alone is
   * never enough; the owner and non-lead members are refused with 403 (they can
   * already see the profile, so 403 reveals nothing).
   */
  private assertManager(actor: CareTeamActor, ctx: Context) {
    const isLead = ctx.standing.kind === 'member' && ctx.standing.membership.is_lead;
    if (ctx.standing.kind !== 'admin' && !isLead) {
      throw new ForbiddenError('Only the care team lead or an admin may do this');
    }
    if (!this.can(actor, 'care_team:manage')) {
      throw new ForbiddenError('Requires permission: care_team:manage');
    }
  }

  /**
   * `context()` read the actor's seat before the transaction took its locks. A
   * lead who was demoted or removed in between must not get to finish what they
   * started, so the seat is judged again against the locked rows.
   */
  private assertStillManager(ctx: Context, locked: MemberRow[]) {
    if (ctx.standing.kind !== 'member') return;
    const seat = ctx.standing.membership.id;
    const current = locked.find((m) => m.id === seat);
    if (!current || current.status !== 'active') throw new NotFoundError('Profile');
    if (!current.is_lead)
      throw new ForbiddenError('Only the care team lead or an admin may do this');
  }

  // ── Physician confirm (framework section 13) ──

  /**
   * Is this caller the ACTIVE LEAD of the profile? Resolves the answer for routes whose
   * authority is the lead's alone (the RRO confirm).
   *
   * 404: no relationship at all (unknown, deactivated, someone else's patient), same as every
   *      care-team route. 403: the caller can already see the profile but may not decide:
   *      the owner, an admin, a non-lead member, and anyone who HOLDS or HELD a seat on this
   *      team without being its active lead (pending, removed): they know the profile exists, so
   *      403 reveals nothing.
   */
  async resolveActiveLead(
    actor: CareTeamActor,
    profileId: string,
    purpose = 'confirm an RRO state',
    /** G108: when true, a pending or removed seat has no standing (404), as on the health map read. */
    opts: { activeSeatOnly?: boolean } = {},
  ) {
    if (!uuidSchema.safeParse(profileId).success) {
      throw new BadRequestError('profileId must be a UUID');
    }
    const [account] = await db.select().from(users).where(eq(users.auth_id, actor.authId)).limit(1);
    if (!account) throw new NotFoundError('Profile');
    const [profile] = await db.select().from(profiles).where(eq(profiles.id, profileId)).limit(1);
    if (!profile || profile.status !== 'active') throw new NotFoundError('Profile');

    const seats = await db
      .select()
      .from(care_team_member)
      .where(
        and(
          eq(care_team_member.profile_id, profileId),
          eq(care_team_member.provider_user_id, account.id),
        ),
      );
    const lead = seats.find((m) => m.status === 'active' && m.is_lead);
    if (lead) {
      await assertConsentOpen(profileId);
      return { actorUserId: account.id, membership: lead, profile };
    }

    const hasStanding =
      this.isAdmin(actor) ||
      profile.account_user_id === account.id ||
      (opts.activeSeatOnly ? seats.some((m) => m.status === 'active') : seats.length > 0);
    if (!hasStanding) throw new NotFoundError('Profile');
    throw new ForbiddenError(`Only the active lead of the care team may ${purpose}`);
  }

  /**
   * The lead's seat judged again inside the caller's transaction, under a shared lock, so a
   * lead who was demoted or removed between `resolveActiveLead` and the write cannot finish.
   */
  async assertStillActiveLead(tx: TxHandle, profileId: string, providerUserId: string) {
    const [seat] = await tx
      .select()
      .from(care_team_member)
      .where(
        and(
          eq(care_team_member.profile_id, profileId),
          eq(care_team_member.provider_user_id, providerUserId),
          eq(care_team_member.status, 'active'),
          eq(care_team_member.is_lead, true),
        ),
      )
      .for('share')
      .limit(1);
    if (!seat) {
      throw new ForbiddenError('Only the active lead of the care team may confirm an RRO state');
    }
    return seat;
  }

  // ── Reads ──

  async list(actor: CareTeamActor, profileId: string) {
    const ctx = await this.context(actor, profileId);

    // Pending seats are proposals the owner has yet to confirm. The owner, an
    // admin and the lead see them; other members see only who is actually on
    // the team.
    const seesPending = ctx.standing.kind !== 'member' || ctx.standing.membership.is_lead;
    const statuses: MemberRow['status'][] = seesPending
      ? ['active', 'pending_consent']
      : ['active'];

    const rows = await db
      .select({
        member: care_team_member,
        first_name: users.first_name,
        last_name: users.last_name,
        provider_id: providers.id,
        display_name: providers.display_name,
        business_name: providers.business_name,
      })
      .from(care_team_member)
      .innerJoin(users, eq(users.id, care_team_member.provider_user_id))
      .leftJoin(providers, eq(providers.user_id, care_team_member.provider_user_id))
      .where(
        and(eq(care_team_member.profile_id, profileId), inArray(care_team_member.status, statuses)),
      )
      .orderBy(asc(care_team_member.created_at));

    const consentedAt = new Map<string, Date>();
    const consents = await db
      .select({ id: care_team_audit.membership_id, at: care_team_audit.created_at })
      .from(care_team_audit)
      .where(
        and(eq(care_team_audit.profile_id, profileId), eq(care_team_audit.action, 'consented')),
      );
    for (const c of consents) consentedAt.set(c.id, c.at);

    return rows.map(({ member: m, ...p }) => ({
      id: m.id,
      profile_id: m.profile_id,
      role: m.role,
      is_lead: m.is_lead,
      status: m.status,
      provider: {
        user_id: m.provider_user_id,
        provider_id: p.provider_id,
        name: p.display_name ?? p.business_name ?? `${p.first_name} ${p.last_name}`,
      },
      added_at: m.created_at,
      // Null until the owner confirms: that is when the seat starts to mean something.
      since: consentedAt.get(m.id) ?? null,
    }));
  }

  // ── Mutations ──

  async add(
    actor: CareTeamActor,
    profileId: string,
    data: { providerId: string; role: CareTeamRole },
  ) {
    const ctx = await this.context(actor, profileId);
    this.assertManager(actor, ctx);
    const provider = await this.findProposableProvider(data.providerId);

    try {
      return await db.transaction(async (tx) => {
        const live = await this.lockLive(tx, profileId);
        this.assertStillManager(ctx, live);
        return this.applyAdd(tx, ctx, live, provider.user_id, data.role);
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError('This provider is already on the care team', 'ALREADY_ON_TEAM');
      }
      throw error;
    }
  }

  private async findProposableProvider(providerId: string) {
    const [provider] = await db
      .select({ id: providers.id, user_id: providers.user_id, status: providers.status })
      .from(providers)
      .where(eq(providers.id, providerId))
      .limit(1);
    if (!provider || ['suspended', 'rejected', 'deactivated'].includes(provider.status)) {
      throw new NotFoundError('Provider');
    }
    return provider;
  }

  /** Every live (not removed) row of the team, locked: concurrent writers on one team serialise. */
  private lockLive(tx: TxHandle, profileId: string) {
    return tx
      .select()
      .from(care_team_member)
      .where(
        and(eq(care_team_member.profile_id, profileId), ne(care_team_member.status, 'removed')),
      )
      .for('update');
  }

  /** What a change audit row records about a seat before or after the change. */
  private seatView(m: MemberRow | null) {
    return m ? { role: m.role, is_lead: m.is_lead, status: m.status } : null;
  }

  /** The extra audit fields of a row written by a change request; nothing for the single-step routes. */
  private changeMeta(
    audit: ChangeAudit | undefined,
    before: MemberRow | null,
    after: MemberRow | null,
  ) {
    return audit
      ? {
          change_id: audit.changeId,
          change_reason: audit.reason,
          before: this.seatView(before),
          after: this.seatView(after),
        }
      : {};
  }

  private async applyAdd(
    tx: TxHandle,
    ctx: Context,
    live: MemberRow[],
    providerUserId: string,
    role: CareTeamRole,
    audit?: ChangeAudit,
  ): Promise<MemberRow> {
    if (live.some((m) => m.provider_user_id === providerUserId)) {
      throw new ConflictError('This provider is already on the care team', 'ALREADY_ON_TEAM');
    }
    const hasLead = live.some((m) => m.is_lead);
    if (role === 'lead' && hasLead) {
      throw new ConflictError(
        'This profile already has a lead. Use `transfer_lead` to change it',
        'LEAD_EXISTS',
      );
    }
    // A team with nobody in charge is the state the model exists to prevent:
    // the first seat an admin fills is the lead's.
    if (role !== 'lead' && !hasLead && ctx.standing.kind === 'admin') {
      throw new UnprocessableEntityError(
        'The first member of a care team must be its lead',
        'LEAD_REQUIRED',
      );
    }

    const [member] = await tx
      .insert(care_team_member)
      .values({
        profile_id: ctx.profile.id,
        provider_user_id: providerUserId,
        role,
        is_lead: role === 'lead',
        status: 'pending_consent',
        added_by: ctx.actorUserId,
      })
      .returning();

    await tx.insert(care_team_audit).values({
      membership_id: member.id,
      profile_id: ctx.profile.id,
      action: 'added',
      actor_user_id: ctx.actorUserId,
      metadata: { role, added_as: ctx.standing.kind, ...this.changeMeta(audit, null, member) },
    });
    live.push(member);
    return member;
  }

  /**
   * The account owner confirms a proposed member.
   *
   * Until verified consent ships this is the owner's own word, recorded through
   * the same caregiver-consent tables everything else uses. One consent row per
   * member, so withdrawing from one clinician is not withdrawing from all.
   */
  async consent(actor: CareTeamActor, profileId: string, memberId: string) {
    const ctx = await this.context(actor, profileId);
    if (ctx.standing.kind !== 'owner') {
      throw new ForbiddenError('Only the account that owns this profile can confirm a member');
    }

    try {
      return await db.transaction(async (tx) => {
        const [member] = await this.lockMember(tx, profileId, memberId);
        if (!member || member.status === 'removed') throw new NotFoundError('Care team member');
        if (member.status === 'active') {
          throw new ConflictError('This member is already confirmed', 'ALREADY_ACTIVE');
        }

        // V-W14-1: where the patient's consent is VERIFIED (their own word, or a guardian
        // attestation), the seat rests on that verification and no new self-attested row is
        // written. Otherwise the owner's own word is recorded as before. Seats confirmed earlier
        // are not re-pointed (no backfill; G143).
        const state = await consentStateFor(profileId);
        const onVerified = state.status === 'verified' && state.verification_id !== null;
        let consentId: string;
        let basis: 'verified_consent' | 'caregiver_consent';
        if (onVerified) {
          consentId = state.verification_id as string;
          basis = 'verified_consent';
        } else {
          const [consent] = await tx
            .insert(caregiver_consent)
            .values({
              profile_id: profileId,
              account_user_id: ctx.actorUserId,
              consent_type: 'care_coordination',
              status: 'granted',
              granted_by: ctx.actorUserId,
              verification_method: 'self_attested',
              notes: `care_team_member:${member.id}`,
            })
            .returning();
          await tx.insert(caregiver_consent_audit).values({
            consent_id: consent.id,
            profile_id: profileId,
            action: 'granted',
            actor_user_id: ctx.actorUserId,
            metadata: { consentType: 'care_coordination', careTeamMemberId: member.id },
          });
          consentId = consent.id;
          basis = 'caregiver_consent';
        }

        const [updated] = await tx
          .update(care_team_member)
          .set({
            status: 'active',
            consent_id: consentId,
            consent_basis: basis,
            updated_at: new Date(),
          })
          .where(eq(care_team_member.id, member.id))
          .returning();
        await tx.insert(care_team_audit).values({
          membership_id: member.id,
          profile_id: profileId,
          action: 'consented',
          actor_user_id: ctx.actorUserId,
          metadata: { consent_id: consentId, consent_basis: basis },
        });
        return updated;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError('This profile already has an active lead', 'LEAD_EXISTS');
      }
      throw error;
    }
  }

  /** A role change, or the lead moving to another active member in one transaction. */
  async update(
    actor: CareTeamActor,
    profileId: string,
    memberId: string,
    data: { role?: CareTeamRole; transfer_lead?: true; previous_lead_role?: CareTeamRole },
  ) {
    const ctx = await this.context(actor, profileId);
    this.assertManager(actor, ctx);

    try {
      return await db.transaction(async (tx) => {
        // Lock every live row of the team: two concurrent transfers must
        // serialise, or each would see itself as the lead and both succeed.
        const live = await this.lockLive(tx, profileId);
        this.assertStillManager(ctx, live);
        if (data.transfer_lead) {
          return this.applyTransferLead(
            tx,
            ctx,
            live,
            memberId,
            data.previous_lead_role ?? 'doctor',
          );
        }
        return this.applyRoleChange(tx, ctx, live, memberId, data.role as CareTeamRole);
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError('This profile already has an active lead', 'LEAD_EXISTS');
      }
      throw error;
    }
  }

  private async applyTransferLead(
    tx: TxHandle,
    ctx: Context,
    live: MemberRow[],
    memberId: string,
    previousRole: CareTeamRole,
    audit?: ChangeAudit,
  ): Promise<MemberRow> {
    const target = live.find((m) => m.id === memberId);
    if (!target) throw new NotFoundError('Care team member');
    if (target.status !== 'active') {
      throw new ConflictError(
        'The new lead must be a confirmed member of the team',
        'MEMBER_NOT_ACTIVE',
      );
    }
    if (target.is_lead) {
      throw new ConflictError('This member is already the lead', 'ALREADY_LEAD');
    }
    const outgoing = live.find((m) => m.is_lead && m.status === 'active');
    const now = new Date();

    // Demote first: the one-lead index is checked per statement, so the
    // new lead cannot be written while the old one still holds the flag.
    if (outgoing) {
      const [demoted] = await tx
        .update(care_team_member)
        .set({ is_lead: false, role: previousRole, updated_at: now })
        .where(eq(care_team_member.id, outgoing.id))
        .returning();
      live[live.indexOf(outgoing)] = demoted;
    }
    const [promoted] = await tx
      .update(care_team_member)
      .set({ is_lead: true, role: 'lead', updated_at: now })
      .where(eq(care_team_member.id, target.id))
      .returning();
    live[live.indexOf(target)] = promoted;
    await tx.insert(care_team_audit).values({
      membership_id: target.id,
      profile_id: ctx.profile.id,
      action: 'lead_transferred',
      actor_user_id: ctx.actorUserId,
      metadata: {
        from_membership_id: outgoing?.id ?? null,
        previous_lead_role: outgoing ? previousRole : null,
        ...this.changeMeta(audit, target, promoted),
        ...(audit ? { outgoing_before: this.seatView(outgoing ?? null) } : {}),
      },
    });
    return promoted;
  }

  private async applyRoleChange(
    tx: TxHandle,
    ctx: Context,
    live: MemberRow[],
    memberId: string,
    role: CareTeamRole,
    audit?: ChangeAudit,
  ): Promise<MemberRow> {
    const target = live.find((m) => m.id === memberId);
    if (!target) throw new NotFoundError('Care team member');
    if (target.is_lead) {
      throw new ConflictError(
        'The lead keeps the lead role. Use `transfer_lead` on another member instead',
        'LEAD_ROLE_FIXED',
      );
    }
    if (role === 'lead') {
      throw new UnprocessableEntityError(
        'A member becomes lead through `transfer_lead`, not a role change',
        'USE_TRANSFER_LEAD',
      );
    }
    const [changed] = await tx
      .update(care_team_member)
      .set({ role, updated_at: new Date() })
      .where(eq(care_team_member.id, target.id))
      .returning();
    live[live.indexOf(target)] = changed;
    await tx.insert(care_team_audit).values({
      membership_id: target.id,
      profile_id: ctx.profile.id,
      action: 'role_changed',
      actor_user_id: ctx.actorUserId,
      metadata: { from: target.role, to: role, ...this.changeMeta(audit, target, changed) },
    });
    return changed;
  }

  /**
   * Remove a member.
   *
   * The account owner needs no permission: it is their family member's data.
   * Anyone else must be an admin or the lead and hold `care_team:manage`.
   * Removing the lead while other active members remain is refused for everyone
   * — a team must never be left with members and nobody in charge.
   */
  async remove(actor: CareTeamActor, profileId: string, memberId: string) {
    const ctx = await this.context(actor, profileId);

    let reason: RemovedReason;
    if (ctx.standing.kind === 'owner') {
      reason = 'owner_removed';
    } else {
      this.assertManager(actor, ctx);
      reason = ctx.standing.kind === 'admin' ? 'admin_removed' : 'lead_removed';
    }

    return db.transaction(async (tx) => {
      const live = await this.lockLive(tx, profileId);
      this.assertStillManager(ctx, live);
      return this.applyRemove(tx, ctx, live, memberId, reason);
    });
  }

  private async applyRemove(
    tx: TxHandle,
    ctx: Context,
    live: MemberRow[],
    memberId: string,
    reason: RemovedReason,
    audit?: ChangeAudit,
  ): Promise<MemberRow> {
    const target = live.find((m) => m.id === memberId);
    if (!target) throw new NotFoundError('Care team member');

    if (target.is_lead && target.status === 'active') {
      const others = live.filter((m) => m.id !== target.id && m.status === 'active');
      if (others.length > 0) {
        throw new ConflictError(
          'Transfer the lead role, or remove the other members first',
          'LEAD_HAS_TEAM',
        );
      }
    }

    const now = new Date();
    const [removed] = await tx
      .update(care_team_member)
      .set({
        status: 'removed',
        removed_reason: reason,
        removed_by: ctx.actorUserId,
        removed_at: now,
        updated_at: now,
      })
      .where(eq(care_team_member.id, target.id))
      .returning();
    live.splice(live.indexOf(target), 1);
    await tx.insert(care_team_audit).values({
      membership_id: target.id,
      profile_id: ctx.profile.id,
      action: 'removed',
      actor_user_id: ctx.actorUserId,
      metadata: { reason, role: target.role, ...this.changeMeta(audit, target, removed) },
    });
    return removed;
  }

  // ── Change request (framework section 12 step 6, "care team assignment") ──

  /**
   * One auditable change to the team: add, remove, change a role and hand the lead role over,
   * in any order, all applied or none. It delegates to the same rules as the single-step routes
   * (propose, role change, transfer, removal), so the consent flow is untouched: an added member
   * is `pending_consent` and has no access until the account owner confirms, and the new lead
   * must already be a confirmed member.
   *
   * Lead or admin, with `care_team:manage`. The team is never left without its lead: when it had
   * an active lead before the request it has exactly one after it, or the whole request is
   * refused 409 `LAST_LEAD`. An open red flag does not block it (a team must be able to change
   * precisely when a patient is in trouble).
   */
  async change(
    actor: CareTeamActor,
    profileId: string,
    input: CareTeamChangeInput,
  ): Promise<{
    change_id: string;
    reason: string;
    applied: Array<{
      op: string;
      membership_id: string;
      before: ReturnType<CareTeamService['seatView']>;
      after: ReturnType<CareTeamService['seatView']>;
    }>;
    team: Awaited<ReturnType<CareTeamService['list']>>;
  }> {
    const ctx = await this.context(actor, profileId);
    this.assertManager(actor, ctx);
    const removedReason: RemovedReason =
      ctx.standing.kind === 'admin' ? 'admin_removed' : 'lead_removed';

    // Provider lookups do not need the team's locks.
    const providerUserIds = new Map<number, string>();
    for (const [i, op] of input.changes.entries()) {
      if (op.op === 'add')
        providerUserIds.set(i, (await this.findProposableProvider(op.providerId)).user_id);
    }

    const audit: ChangeAudit = { changeId: randomUUID(), reason: input.reason };
    let applied: Array<{
      op: string;
      membership_id: string;
      before: ReturnType<CareTeamService['seatView']>;
      after: ReturnType<CareTeamService['seatView']>;
    }>;
    try {
      applied = await db.transaction(async (tx) => {
        const live = await this.lockLive(tx, profileId);
        this.assertStillManager(ctx, live);
        const leadBefore = live.filter((m) => m.is_lead && m.status === 'active');
        const out: typeof applied = [];

        for (const [i, op] of input.changes.entries()) {
          if (op.op === 'add') {
            const m = await this.applyAdd(
              tx,
              ctx,
              live,
              providerUserIds.get(i) as string,
              op.role,
              audit,
            );
            out.push({ op: 'add', membership_id: m.id, before: null, after: this.seatView(m) });
            continue;
          }
          const before = live.find((m) => m.id === op.memberId) ?? null;
          let after: MemberRow;
          if (op.op === 'remove') {
            after = await this.applyRemove(tx, ctx, live, op.memberId, removedReason, audit);
          } else if (op.op === 'change_role') {
            after = await this.applyRoleChange(tx, ctx, live, op.memberId, op.role, audit);
          } else {
            after = await this.applyTransferLead(
              tx,
              ctx,
              live,
              op.memberId,
              op.previous_lead_role ?? 'doctor',
              audit,
            );
          }
          out.push({
            op: op.op,
            membership_id: op.memberId,
            before: this.seatView(before),
            after: this.seatView(after),
          });
        }

        // "Exactly one active lead at all times": a team that had one still has exactly one.
        const leadAfter = live.filter((m) => m.is_lead && m.status === 'active');
        if (leadBefore.length === 1 && leadAfter.length !== 1) {
          throw new ConflictError(
            'The team must keep exactly one active lead: hand the lead role over before removing the lead',
            'LAST_LEAD',
          );
        }

        await tx.insert(care_team_audit).values({
          membership_id:
            ctx.standing.kind === 'member'
              ? ctx.standing.membership.id
              : (out[0]?.membership_id as string),
          profile_id: profileId,
          action: 'team_change',
          actor_user_id: ctx.actorUserId,
          metadata: {
            change_id: audit.changeId,
            reason: audit.reason,
            acted_as: ctx.standing.kind,
            operations: out,
            lead_before: leadBefore[0]?.id ?? null,
            lead_after: leadAfter[0]?.id ?? null,
          },
        });
        return out;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError('The change collides with the current team', 'ALREADY_ON_TEAM');
      }
      throw error;
    }

    return {
      change_id: audit.changeId,
      reason: audit.reason,
      applied,
      team: await this.list(actor, profileId),
    };
  }

  private lockMember(
    tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
    profileId: string,
    memberId: string,
  ) {
    // A member id that is not a UUID would raise inside Postgres and surface as 500.
    if (!uuidSchema.safeParse(memberId).success) {
      throw new BadRequestError('memberId must be a UUID');
    }
    return tx
      .select()
      .from(care_team_member)
      .where(and(eq(care_team_member.id, memberId), eq(care_team_member.profile_id, profileId)))
      .for('update');
  }

  // ── Access resolver ──

  /** Access that exists but is held back by the patient's unverified consent (V-W13-4). */
  private async withConsent(profileId: string, access: ProviderAccess): Promise<ProviderAccess> {
    const state = await consentStateFor(profileId);
    if (!state.blocks) return access;
    return { hasAccess: false, basis: null, role: null, consentPending: true };
  }

  /**
   * May this provider see this profile's clinical record, and on what basis?
   *
   * Three steps, in order, none of them cached:
   *  1. the profile must be active — re-read on every call, never inferred from
   *     a membership row that may be stale;
   *  2. an `active` membership grants access with its role;
   *  3. otherwise an engagement booking (booking-service) grants access for the
   *     one-off consultation. That basis is unchanged, not loosened.
   *
   * An unanswerable question is a refusal. If booking cannot be reached, a
   * membership still stands; with no membership the answer is "no", never an error.
   */
  async resolveProviderAccess(
    provider: { authId: string } | { userId: string },
    profileId: string,
  ): Promise<ProviderAccess> {
    const none: ProviderAccess = { hasAccess: false, basis: null, role: null };

    const [profile] = await db
      .select({ status: profiles.status })
      .from(profiles)
      .where(eq(profiles.id, profileId))
      .limit(1);
    if (!profile || profile.status !== 'active') return none;

    const [account] = await db
      .select({ id: users.id, auth_id: users.auth_id })
      .from(users)
      .where(
        'authId' in provider ? eq(users.auth_id, provider.authId) : eq(users.id, provider.userId),
      )
      .limit(1);

    if (account) {
      const [membership] = await db
        .select({ role: care_team_member.role })
        .from(care_team_member)
        .where(
          and(
            eq(care_team_member.profile_id, profileId),
            eq(care_team_member.provider_user_id, account.id),
            eq(care_team_member.status, 'active'),
          ),
        )
        .limit(1);
      if (membership) {
        return this.withConsent(profileId, {
          hasAccess: true,
          basis: 'membership',
          role: membership.role,
        });
      }
    }

    // Booking identifies a provider by the JWT subject. A caller that gave a
    // users.id and has no users row has no subject to ask about.
    const authId = 'authId' in provider ? provider.authId : account?.auth_id;
    if (!authId) return none;

    try {
      const response = await timeout(
        this.booking.get<{ data: { hasAccess: boolean } }>(
          `/internal/bookings/access?providerId=${encodeURIComponent(authId)}&profileId=${encodeURIComponent(profileId)}`,
        ),
        BOOKING_TIMEOUT_MS,
      );
      if (response.data?.hasAccess === true) {
        return this.withConsent(profileId, { hasAccess: true, basis: 'booking', role: null });
      }
    } catch (error) {
      logger.error({ error, profileId }, 'Booking access check failed; treating as no access');
    }
    return none;
  }
}
