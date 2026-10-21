import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '@longeny/errors';
import { uuidSchema } from '@longeny/validators';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  care_plan_versions,
  care_plans,
  care_team_audit,
  care_team_member,
  profiles,
  users,
} from '../db/schema.js';
import {
  type CarePlanContent,
  type CarePlanDraftInput,
  URGENT_CARE_LINE_KEY,
  URGENT_CARE_LINE_MIN_LENGTH,
  carePlanItemSchema,
} from '../validators/index.js';
import { createTasksForVersion, supersedePlanTasks } from './care-plan-task.service.js';
import { assertConsentOpen } from './consent-state.js';
import type { ParentNotificationService } from './parent-notification.service.js';
import type { ProfileService } from './profile.service.js';
import {
  assertNoOpenRedFlags,
  isClinicalReviewRequired,
  lockRroState,
  recordBlockedAttempt,
} from './red-flag-gate.js';

type PlanRow = typeof care_plans.$inferSelect;
type VersionRow = typeof care_plan_versions.$inferSelect;
type MemberRow = typeof care_team_member.$inferSelect;

/** Roles that may draft. Nutrition, coach and ancillary members read the approved version only. */
const DRAFTING_ROLES: ReadonlyArray<MemberRow['role']> = ['lead', 'doctor', 'physiotherapist'];
const ADMIN_ROLES = ['admin', 'super_admin'];

export interface CarePlanCaller {
  /** JWT `sub`. */
  authId: string;
  roles: string[];
}

interface Actor {
  /** users.id of the caller, null when the token has no users row (an admin-only identity). */
  userId: string | null;
  isOwner: boolean;
  isAdmin: boolean;
  membership: MemberRow | null;
}

/** A plan with the versions the caller is allowed to see. */
export interface CarePlanView {
  id: string;
  profile_id: string;
  status: PlanRow['status'];
  current_version: number;
  created_at: Date;
  updated_at: Date;
  versions: VersionView[];
}

export interface VersionView {
  id: string;
  version: number;
  status: VersionRow['status'];
  title: string;
  summary: string | null;
  items: unknown;
  notes_for_patient: string | null;
  created_by?: string;
  /** Provenance of an AI-drafted version; null for one a clinician wrote. Staff only. */
  generation?: unknown;
  approved_by: string | null;
  approved_at: Date | null;
  created_at: Date;
}

/**
 * CarePlanService — versioned care plans for one profile.
 *
 * Who may do what is decided here, against the membership row, never by role
 * alone (spec 12 §1.4). The route layer only proves the caller holds the
 * coarse `care_plan:*` permission.
 *
 *  - owner (account holder): reads the approved version of an active plan only.
 *  - active member: reads every version, including drafts. Role lead, doctor or
 *    physiotherapist may draft; only the active lead may approve.
 *  - admin: reads everything, may archive. Cannot draft or approve.
 *  - anyone else: 404, exactly like a profile that does not exist.
 *
 * Version rules:
 *  - An approved version is never updated. Editing creates version n+1 as a draft.
 *  - If the latest version is still a draft, an edit replaces that draft's
 *    content instead of opening a second draft. At most one draft exists per plan.
 *  - `care_plans.current_version` is the version in effect: the latest approved
 *    one, or 1 while the plan has never been approved.
 */
export class CarePlanService {
  constructor(
    private profileService: ProfileService,
    private parentNotifier?: ParentNotificationService,
  ) {}

  // ── Access ──

  /**
   * The one place that asks "is this provider on this patient's care team".
   * It reads `care_team_member` directly; swap the body for the access resolver
   * once the care team service ships so the rule is not stated twice.
   */
  private async findActiveMembership(
    providerUserId: string,
    profileId: string,
  ): Promise<MemberRow | null> {
    const [row] = await db
      .select()
      .from(care_team_member)
      .where(
        and(
          eq(care_team_member.provider_user_id, providerUserId),
          eq(care_team_member.profile_id, profileId),
          eq(care_team_member.status, 'active'),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  private assertUuid(value: string, name: string) {
    if (!uuidSchema.safeParse(value).success) throw new BadRequestError(`${name} must be a UUID`);
  }

  /**
   * Resolve who the caller is relative to this profile. A profile the caller has
   * no relationship with, a missing one and a deactivated one all answer 404.
   */
  private async resolveActor(caller: CarePlanCaller, profileId: string): Promise<Actor> {
    this.assertUuid(profileId, 'profileId');

    const [profile] = await db.select().from(profiles).where(eq(profiles.id, profileId)).limit(1);
    if (!profile || profile.status !== 'active') throw new NotFoundError('Profile');

    const [account] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.auth_id, caller.authId))
      .limit(1);

    const isAdmin = caller.roles.some((role) => ADMIN_ROLES.includes(role));
    const isOwner = !!account && profile.account_user_id === account.id;
    const membership = account ? await this.findActiveMembership(account.id, profileId) : null;

    if (!isOwner && !isAdmin && !membership) throw new NotFoundError('Profile');
    // V-W13-4: care plans are read and drafted by the care team only once consent is verified.
    if (!isOwner) await assertConsentOpen(profileId);
    return { userId: account?.id ?? null, isOwner, isAdmin, membership };
  }

  /** Members and admins read drafts; the owner reads what was approved for them. */
  private seesDrafts(actor: Actor) {
    return actor.isAdmin || actor.membership !== null;
  }

  private requireDrafter(actor: Actor): MemberRow {
    if (!actor.membership || !DRAFTING_ROLES.includes(actor.membership.role)) {
      throw new ForbiddenError('Your role on this care team cannot draft care plans');
    }
    return actor.membership;
  }

  private requireLead(actor: Actor): MemberRow {
    if (!actor.membership?.is_lead) {
      throw new ForbiddenError('Only the lead of this care team can do this');
    }
    return actor.membership;
  }

  private async loadPlan(profileId: string, planId: string): Promise<PlanRow> {
    this.assertUuid(planId, 'planId');
    const [plan] = await db
      .select()
      .from(care_plans)
      .where(and(eq(care_plans.id, planId), eq(care_plans.profile_id, profileId)))
      .limit(1);
    if (!plan) throw new NotFoundError('Care plan');
    return plan;
  }

  // ── Views ──

  /** `created_by` is a staff detail; the account holder is not shown who drafted. */
  private toVersionView(row: VersionRow, staff: boolean): VersionView {
    return {
      id: row.id,
      version: row.version,
      status: row.status,
      title: row.title,
      summary: row.summary,
      items: row.items,
      notes_for_patient: row.notes_for_patient,
      ...(staff ? { created_by: row.created_by, generation: row.generation ?? null } : {}),
      approved_by: row.approved_by,
      approved_at: row.approved_at,
      created_at: row.created_at,
    };
  }

  private toPlanView(plan: PlanRow, versions: VersionRow[], staff: boolean): CarePlanView {
    return {
      id: plan.id,
      profile_id: plan.profile_id,
      status: plan.status,
      current_version: plan.current_version,
      created_at: plan.created_at,
      updated_at: plan.updated_at,
      versions: versions.map((v) => this.toVersionView(v, staff)),
    };
  }

  // ── Reads ──

  /**
   * Plans for a profile, newest first, each with the versions the caller may see.
   * The owner gets only active plans, and in them only the approved version —
   * never a draft, never a superseded version.
   */
  async listPlans(caller: CarePlanCaller, profileId: string): Promise<CarePlanView[]> {
    const actor = await this.resolveActor(caller, profileId);
    const staff = this.seesDrafts(actor);

    const plans = await db
      .select()
      .from(care_plans)
      .where(
        staff
          ? eq(care_plans.profile_id, profileId)
          : and(eq(care_plans.profile_id, profileId), eq(care_plans.status, 'active')),
      )
      .orderBy(desc(care_plans.created_at));

    const result: CarePlanView[] = [];
    for (const plan of plans) {
      const versions = await db
        .select()
        .from(care_plan_versions)
        .where(
          staff
            ? eq(care_plan_versions.care_plan_id, plan.id)
            : and(
                eq(care_plan_versions.care_plan_id, plan.id),
                eq(care_plan_versions.status, 'approved'),
              ),
        )
        .orderBy(asc(care_plan_versions.version));
      if (!staff && versions.length === 0) continue;
      result.push(this.toPlanView(plan, versions, staff));
    }
    return result;
  }

  async getPlan(caller: CarePlanCaller, profileId: string, planId: string): Promise<CarePlanView> {
    const actor = await this.resolveActor(caller, profileId);
    const staff = this.seesDrafts(actor);
    const plan = await this.loadPlan(profileId, planId);
    if (!staff && plan.status !== 'active') throw new NotFoundError('Care plan');

    const versions = await db
      .select()
      .from(care_plan_versions)
      .where(
        staff
          ? eq(care_plan_versions.care_plan_id, plan.id)
          : and(
              eq(care_plan_versions.care_plan_id, plan.id),
              eq(care_plan_versions.status, 'approved'),
            ),
      )
      .orderBy(asc(care_plan_versions.version));
    if (!staff && versions.length === 0) throw new NotFoundError('Care plan');
    return this.toPlanView(plan, versions, staff);
  }

  async getVersion(
    caller: CarePlanCaller,
    profileId: string,
    planId: string,
    version: number,
  ): Promise<VersionView> {
    const actor = await this.resolveActor(caller, profileId);
    const staff = this.seesDrafts(actor);
    const plan = await this.loadPlan(profileId, planId);
    if (!staff && plan.status !== 'active') throw new NotFoundError('Care plan version');

    const [row] = await db
      .select()
      .from(care_plan_versions)
      .where(
        and(eq(care_plan_versions.care_plan_id, plan.id), eq(care_plan_versions.version, version)),
      )
      .limit(1);
    // A draft the owner may not see answers the same as a version that does not exist.
    if (!row || (!staff && row.status !== 'approved')) {
      throw new NotFoundError('Care plan version');
    }
    return this.toVersionView(row, staff);
  }

  // ── Writes ──

  /**
   * Open a plan with version 1 as a draft. Refused while the profile already has
   * a draft or active plan: that plan is revised with PUT, so two parallel plans
   * can never both reach approval.
   */
  async createPlan(
    caller: CarePlanCaller,
    profileId: string,
    content: CarePlanContent,
  ): Promise<CarePlanView> {
    const actor = await this.resolveActor(caller, profileId);
    const member = this.requireDrafter(actor);

    return db.transaction(async (tx) => {
      // Serialise creates per profile so the existing-plan check cannot race.
      await tx.execute(sql`SELECT id FROM profiles WHERE id = ${profileId} FOR UPDATE`);
      const [open] = await tx
        .select({ id: care_plans.id })
        .from(care_plans)
        .where(and(eq(care_plans.profile_id, profileId), sql`${care_plans.status} <> 'archived'`))
        .limit(1);
      if (open) {
        throw new ConflictError(
          'This profile already has a care plan in progress — revise it with PUT instead',
          'CARE_PLAN_EXISTS',
        );
      }

      const [plan] = await tx
        .insert(care_plans)
        .values({
          profile_id: profileId,
          status: 'draft',
          current_version: 1,
          created_by: member.provider_user_id,
        })
        .returning();
      const [version] = await tx
        .insert(care_plan_versions)
        .values({
          care_plan_id: plan.id,
          version: 1,
          status: 'draft',
          title: content.title,
          summary: content.summary ?? null,
          items: content.items,
          notes_for_patient: content.notes_for_patient ?? null,
          created_by: member.provider_user_id,
        })
        .returning();
      return this.toPlanView(plan, [version], true);
    });
  }

  /**
   * Revise a plan. Never touches an approved version: it either opens version
   * n+1 as a draft, or — when the latest version is already a draft — replaces
   * that draft's content.
   */
  async updatePlan(
    caller: CarePlanCaller,
    profileId: string,
    planId: string,
    content: CarePlanContent,
  ): Promise<VersionView> {
    const actor = await this.resolveActor(caller, profileId);
    const member = this.requireDrafter(actor);
    await this.loadPlan(profileId, planId);

    return db.transaction(async (tx) => {
      const [plan] = await tx
        .select()
        .from(care_plans)
        .where(eq(care_plans.id, planId))
        .for('update')
        .limit(1);
      if (plan.status === 'archived') {
        throw new ConflictError('An archived care plan cannot be revised', 'CARE_PLAN_ARCHIVED');
      }

      const [latest] = await tx
        .select()
        .from(care_plan_versions)
        .where(eq(care_plan_versions.care_plan_id, planId))
        .orderBy(desc(care_plan_versions.version))
        .limit(1);

      const fields = {
        title: content.title,
        summary: content.summary ?? null,
        items: content.items,
        notes_for_patient: content.notes_for_patient ?? null,
      };

      let row: VersionRow;
      if (latest.status === 'draft') {
        [row] = await tx
          .update(care_plan_versions)
          .set(fields)
          .where(and(eq(care_plan_versions.id, latest.id), eq(care_plan_versions.status, 'draft')))
          .returning();
      } else {
        [row] = await tx
          .insert(care_plan_versions)
          .values({
            care_plan_id: planId,
            version: latest.version + 1,
            status: 'draft',
            ...fields,
            created_by: member.provider_user_id,
          })
          .returning();
      }
      await tx.update(care_plans).set({ updated_at: new Date() }).where(eq(care_plans.id, planId));
      return this.toVersionView(row, true);
    });
  }

  /**
   * Approve the current draft. Lead only, and the lead is checked against the
   * membership row on THIS profile: holding `care_plan:approve` is necessary,
   * not sufficient. The previous approved version becomes superseded and the
   * plan becomes the profile's one active plan.
   */
  async approvePlan(
    caller: CarePlanCaller,
    profileId: string,
    planId: string,
  ): Promise<CarePlanView> {
    const actor = await this.resolveActor(caller, profileId);
    const lead = this.requireLead(actor);
    await this.loadPlan(profileId, planId);

    let approvedVersionId: string | null = null;
    try {
      const view = await db.transaction(async (tx) => {
        const [plan] = await tx
          .select()
          .from(care_plans)
          .where(eq(care_plans.id, planId))
          .for('update')
          .limit(1);
        if (plan.status === 'archived') {
          throw new ConflictError('An archived care plan cannot be approved', 'CARE_PLAN_ARCHIVED');
        }
        // Framework section 8: no routine plan approval while a red flag is open. Judged under
        // the rro_state lock so a flag raised in parallel is either seen here or waits.
        await lockRroState(tx, profileId, 'share');
        await assertNoOpenRedFlags(tx, profileId);

        const [latest] = await tx
          .select()
          .from(care_plan_versions)
          .where(eq(care_plan_versions.care_plan_id, planId))
          .orderBy(desc(care_plan_versions.version))
          .limit(1);
        if (latest.status !== 'draft') {
          throw new ConflictError('There is no draft version to approve', 'NO_DRAFT_VERSION');
        }
        // A placeholder the AI left for the clinician (the prescription line) is not a plan
        // item: the lead completes it or takes it out, then approves.
        const pending = carePlanItemSchema.array().safeParse(latest.items);
        if (pending.success && pending.data.some((item) => item.clinician_to_complete === true)) {
          throw new ConflictError(
            'This draft still holds a line the lead clinician must complete or remove before approval',
            'CARE_PLAN_CLINICIAN_ITEMS_PENDING',
          );
        }
        // Every patient-facing plan carries the "when to seek urgent care" line, and a
        // clinician wrote it: the item exists, is no longer a placeholder and holds text.
        const urgent = pending.success
          ? pending.data.find((item) => item.item_key === URGENT_CARE_LINE_KEY)
          : undefined;
        if (
          !urgent ||
          urgent.clinician_to_complete === true ||
          (urgent.instructions ?? '').trim().length < URGENT_CARE_LINE_MIN_LENGTH
        ) {
          throw new ConflictError(
            'The plan must carry the "when to seek urgent care" line, written by the lead clinician, before approval',
            'CARE_PLAN_URGENT_CARE_LINE_REQUIRED',
          );
        }

        await tx
          .update(care_plan_versions)
          .set({ status: 'superseded' })
          .where(
            and(
              eq(care_plan_versions.care_plan_id, planId),
              eq(care_plan_versions.status, 'approved'),
            ),
          );
        await tx
          .update(care_plan_versions)
          .set({ status: 'approved', approved_by: lead.provider_user_id, approved_at: new Date() })
          .where(eq(care_plan_versions.id, latest.id));
        approvedVersionId = latest.id;
        const [updated] = await tx
          .update(care_plans)
          .set({ status: 'active', current_version: latest.version, updated_at: new Date() })
          .where(eq(care_plans.id, planId))
          .returning();

        // Tasks follow the approval in the same transaction: the previous version's
        // tasks end and the approved items become the tasks check-ins refer to.
        const taskTime = new Date();
        await supersedePlanTasks(tx, planId, taskTime);
        await createTasksForVersion(tx, profileId, planId, latest, taskTime);

        await tx.insert(care_team_audit).values({
          membership_id: lead.id,
          profile_id: profileId,
          action: 'care_plan_approved',
          actor_user_id: lead.provider_user_id,
          metadata: { care_plan_id: planId, version: latest.version },
        });

        const versions = await tx
          .select()
          .from(care_plan_versions)
          .where(eq(care_plan_versions.care_plan_id, planId))
          .orderBy(asc(care_plan_versions.version));
        return this.toPlanView(updated, versions, true);
      });
      // After the commit, best effort (V-W13-8): the approval stands whether or not the account
      // holder's email goes. The notifier never throws; it also judges consent and idempotency.
      if (approvedVersionId && this.parentNotifier) {
        await this.parentNotifier.notify(profileId, {
          type: 'care_plan_approved',
          eventId: approvedVersionId,
        });
      }
      return view;
    } catch (err) {
      if (isClinicalReviewRequired(err)) {
        await recordBlockedAttempt({
          profileId,
          operation: 'care_plan_approve',
          membershipId: lead.id,
          actorUserId: lead.provider_user_id,
          error: err,
        });
      }
      // The one-active-plan index is the backstop for a second plan on the profile.
      if ((err as { code?: string }).code === '23505') {
        throw new ConflictError('This profile already has an active care plan', 'CARE_PLAN_EXISTS');
      }
      throw err;
    }
  }

  /** Retire a plan. The lead or an admin; versions are left exactly as they were. */
  async archivePlan(
    caller: CarePlanCaller,
    profileId: string,
    planId: string,
  ): Promise<CarePlanView> {
    const actor = await this.resolveActor(caller, profileId);
    if (!actor.isAdmin && !actor.membership?.is_lead) {
      throw new ForbiddenError('Only the lead of this care team or an admin can archive a plan');
    }
    await this.loadPlan(profileId, planId);

    return db.transaction(async (tx) => {
      const [plan] = await tx
        .select()
        .from(care_plans)
        .where(eq(care_plans.id, planId))
        .for('update')
        .limit(1);
      if (plan.status === 'archived') {
        throw new ConflictError('This care plan is already archived', 'CARE_PLAN_ARCHIVED');
      }

      const [updated] = await tx
        .update(care_plans)
        .set({ status: 'archived', updated_at: new Date() })
        .where(eq(care_plans.id, planId))
        .returning();
      await supersedePlanTasks(tx, planId, new Date());

      // The audit table is keyed on a membership; an admin has none, so the
      // plan id stands in and the actor column still names who acted.
      await tx.insert(care_team_audit).values({
        membership_id: actor.membership?.id ?? planId,
        profile_id: profileId,
        action: 'care_plan_archived',
        actor_user_id: actor.userId ?? actor.membership?.provider_user_id ?? planId,
        metadata: { care_plan_id: planId, version: plan.current_version },
      });

      const versions = await tx
        .select()
        .from(care_plan_versions)
        .where(eq(care_plan_versions.care_plan_id, planId))
        .orderBy(asc(care_plan_versions.version));
      return this.toPlanView(updated, versions, true);
    });
  }

  // ── Service callers ──

  /**
   * Store an AI-drafted version (P-W11-2), asked for by a clinician through ai-content.
   *
   * It never approves anything and never touches an approved version: it opens plan +
   * version 1, or version n+1 on a plan whose latest version is approved, always as a
   * draft. A plan whose latest version is already a draft answers 409
   * `CARE_PLAN_DRAFT_EXISTS` (the lead edits that draft; the AI does not overwrite it).
   *
   * The clinician is checked against the membership row here, whatever ai-content
   * checked: an ACTIVE member whose role may draft. A booking-only provider, a removed
   * or pending member and an unknown account all answer 404, like everywhere else.
   */
  async createAiDraft(profileId: string, input: CarePlanDraftInput) {
    this.assertUuid(profileId, 'profileId');
    await this.profileService.assertActiveProfileForService(profileId);
    // V-W13-4: the AI draft and what feeds it wait for the patient's verified consent.
    await assertConsentOpen(profileId);

    const [account] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.auth_id, input.requestedByAuthId))
      .limit(1);
    const member = account ? await this.findActiveMembership(account.id, profileId) : null;
    if (!account || !member) throw new NotFoundError('Profile');
    if (!DRAFTING_ROLES.includes(member.role)) {
      throw new ForbiddenError('Your role on this care team cannot draft care plans');
    }

    const generation = { ...input.generatedBy, generatedAt: new Date().toISOString() };

    return db.transaction(async (tx) => {
      // Serialise per profile so two requests cannot both open a draft.
      await tx.execute(sql`SELECT id FROM profiles WHERE id = ${profileId} FOR UPDATE`);
      const [open] = await tx
        .select()
        .from(care_plans)
        .where(and(eq(care_plans.profile_id, profileId), sql`${care_plans.status} <> 'archived'`))
        .limit(1);

      let plan: PlanRow;
      let versionNumber = 1;
      if (!open) {
        [plan] = await tx
          .insert(care_plans)
          .values({
            profile_id: profileId,
            status: 'draft',
            current_version: 1,
            created_by: account.id,
          })
          .returning();
      } else {
        plan = open;
        const [latest] = await tx
          .select()
          .from(care_plan_versions)
          .where(eq(care_plan_versions.care_plan_id, plan.id))
          .orderBy(desc(care_plan_versions.version))
          .limit(1);
        if (latest?.status === 'draft') {
          throw new ConflictError(
            'This plan already has a draft — the lead edits that draft instead',
            'CARE_PLAN_DRAFT_EXISTS',
          );
        }
        versionNumber = (latest?.version ?? 0) + 1;
        await tx
          .update(care_plans)
          .set({ updated_at: new Date() })
          .where(eq(care_plans.id, plan.id));
      }

      const [row] = await tx
        .insert(care_plan_versions)
        .values({
          care_plan_id: plan.id,
          version: versionNumber,
          status: 'draft',
          title: input.title,
          summary: input.summary ?? null,
          items: input.items,
          notes_for_patient: null,
          generation,
          created_by: account.id,
        })
        .returning();

      await tx.insert(care_team_audit).values({
        membership_id: member.id,
        profile_id: profileId,
        action: 'care_plan_draft_generated',
        actor_user_id: account.id,
        metadata: {
          care_plan_id: plan.id,
          version: versionNumber,
          version_id: row.id,
          provider: input.generatedBy.provider,
          model: input.generatedBy.model,
          prompt_version: input.generatedBy.promptVersion,
          items_count: input.items.length,
        },
      });
      return {
        care_plan_id: plan.id,
        plan_status: plan.status,
        version: this.toVersionView(row, true),
      };
    });
  }

  /**
   * Whether the profile's open plan already has a draft, so ai-content can refuse before it
   * spends a model call. Advisory: `createAiDraft` still decides under a lock.
   */
  async getDraftStateForService(profileId: string) {
    this.assertUuid(profileId, 'profileId');
    await this.profileService.assertActiveProfileForService(profileId);
    // V-W13-4: the AI draft and what feeds it wait for the patient's verified consent.
    await assertConsentOpen(profileId);
    const [plan] = await db
      .select()
      .from(care_plans)
      .where(and(eq(care_plans.profile_id, profileId), sql`${care_plans.status} <> 'archived'`))
      .limit(1);
    if (!plan) return { care_plan_id: null, has_draft: false, latest_version: null };
    const [latest] = await db
      .select({ version: care_plan_versions.version, status: care_plan_versions.status })
      .from(care_plan_versions)
      .where(eq(care_plan_versions.care_plan_id, plan.id))
      .orderBy(desc(care_plan_versions.version))
      .limit(1);
    return {
      care_plan_id: plan.id,
      has_draft: latest?.status === 'draft',
      latest_version: latest?.version ?? null,
    };
  }

  /**
   * The approved, in-effect version of the profile's active plan, for another
   * service (narrative, Week 11 adherence). The profile must still be active.
   */
  async getActiveForService(profileId: string) {
    this.assertUuid(profileId, 'profileId');
    await this.profileService.assertActiveProfileForService(profileId);
    // V-W13-4: the AI draft and what feeds it wait for the patient's verified consent.
    await assertConsentOpen(profileId);

    const [plan] = await db
      .select()
      .from(care_plans)
      .where(and(eq(care_plans.profile_id, profileId), eq(care_plans.status, 'active')))
      .limit(1);
    if (!plan) throw new NotFoundError('Care plan');

    const [version] = await db
      .select()
      .from(care_plan_versions)
      .where(
        and(
          eq(care_plan_versions.care_plan_id, plan.id),
          eq(care_plan_versions.version, plan.current_version),
          eq(care_plan_versions.status, 'approved'),
        ),
      )
      .limit(1);
    if (!version) throw new NotFoundError('Care plan');

    return {
      care_plan_id: plan.id,
      profile_id: profileId,
      version: version.version,
      title: version.title,
      summary: version.summary,
      items: version.items,
      notes_for_patient: version.notes_for_patient,
      approved_by: version.approved_by,
      approved_at: version.approved_at,
    };
  }
}
