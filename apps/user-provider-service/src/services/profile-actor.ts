import { BadRequestError, NotFoundError } from '@longeny/errors';
import { uuidSchema } from '@longeny/validators';
import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { care_team_member, profiles, users } from '../db/schema.js';
import { assertConsentOpen } from './consent-state.js';

export type ProfileRow = typeof profiles.$inferSelect;
export type MemberRow = typeof care_team_member.$inferSelect;

const ADMIN_ROLES = ['admin', 'super_admin'];

/** Who is calling: the JWT `sub` and roles. */
export interface Caller {
  authId: string;
  roles: string[];
}

/** The caller's relationship to one profile. */
export interface ProfileActor {
  /** users.id of the caller; null for an admin-only identity with no users row. */
  userId: string | null;
  profile: ProfileRow;
  isOwner: boolean;
  isAdmin: boolean;
  /** The caller's ACTIVE seat on this profile's care team. */
  membership: MemberRow | null;
}

export function assertUuid(value: string, name: string) {
  if (!uuidSchema.safeParse(value).success) throw new BadRequestError(`${name} must be a UUID`);
}

/**
 * Resolve who the caller is relative to a profile, for the Week 11 routes (tasks,
 * notes, check-ins, adherence, outcomes). Same rule as the care plan routes: a
 * profile that is missing, deactivated, or has no relationship to the caller is
 * one and the same 404. Each service then narrows what the relationship may do.
 */
export async function resolveProfileActor(
  caller: Caller,
  profileId: string,
): Promise<ProfileActor> {
  assertUuid(profileId, 'profileId');

  const [profile] = await db.select().from(profiles).where(eq(profiles.id, profileId)).limit(1);
  if (!profile || profile.status !== 'active') throw new NotFoundError('Profile');

  const [account] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.auth_id, caller.authId))
    .limit(1);

  const isAdmin = caller.roles.some((role) => ADMIN_ROLES.includes(role));
  const isOwner = !!account && profile.account_user_id === account.id;

  let membership: MemberRow | null = null;
  if (account) {
    const [row] = await db
      .select()
      .from(care_team_member)
      .where(
        and(
          eq(care_team_member.provider_user_id, account.id),
          eq(care_team_member.profile_id, profileId),
          eq(care_team_member.status, 'active'),
        ),
      )
      .limit(1);
    membership = row ?? null;
  }

  if (!isOwner && !isAdmin && !membership) throw new NotFoundError('Profile');
  // V-W13-4: the owner's own surfaces stay open. Everyone else (a care team member, an admin) is a
  // reader of the patient's record, and that waits for the patient's verified consent. After the
  // 404 above so a stranger still learns nothing.
  if (!isOwner) await assertConsentOpen(profileId);
  return { userId: account?.id ?? null, profile, isOwner, isAdmin, membership };
}

/** True when a Postgres unique violation, however the driver wrapped it. */
export function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code === '23505' || e?.cause?.code === '23505';
}
