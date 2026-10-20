import { BadRequestError, ConflictError, ForbiddenError } from '@longeny/errors';
import { buildPaginationMeta } from '@longeny/utils';
import { type SQL, and, desc, eq, gte, lte, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { care_plan_check_in, care_plan_task } from '../db/schema.js';
import type { CheckInInput } from '../validators/index.js';
import { dayNumber, toDateString } from './adherence.js';
import {
  type Caller,
  type ProfileActor,
  isUniqueViolation,
  resolveProfileActor,
} from './profile-actor.js';
import { queueReassessmentQuietly } from './reassessment.service.js';

type CheckInRow = typeof care_plan_check_in.$inferSelect;

/** How far back a check-in may be dated. */
export const CHECK_IN_BACKDATE_DAYS = 14;

/** The UTC calendar date of an instant. Every date in the check-in feature is a UTC date. */
export function utcDate(at: Date): string {
  return at.toISOString().slice(0, 10);
}

export function toCheckInView(row: CheckInRow) {
  return {
    id: row.id,
    profile_id: row.profile_id,
    care_plan_id: row.care_plan_id,
    checked_in_by_user_id: row.checked_in_by_user_id,
    check_in_date: row.check_in_date,
    entries: row.entries,
    wellbeing_score: row.wellbeing_score,
    note: row.note,
    source: row.source,
    created_at: row.created_at,
  };
}

/**
 * CheckInService — the daily record of what was done against the care plan.
 *
 * Who may submit: the account holder of the profile and active members of its
 * care team. Admins may not (403): a check-in is a first-hand account. The
 * `source` is derived from who is calling and cannot be sent: the owner of their
 * own (self) profile is the `patient`, the owner of a dependent is the
 * `caregiver`, a team member is the `clinician`.
 *
 * Check-ins are append-only. One per profile per calendar day; a mistake is not
 * corrected by editing but is visible as the record it was.
 */
export class CheckInService {
  private requireParticipant(actor: ProfileActor) {
    if (!actor.isOwner && !actor.membership) {
      throw new ForbiddenError('Only the account holder or the care team can use check-ins');
    }
  }

  async create(caller: Caller, profileId: string, input: CheckInInput, now = new Date()) {
    const actor = await resolveProfileActor(caller, profileId);
    this.requireParticipant(actor);
    const checkedInBy = actor.userId as string; // owner or member implies a users row

    const today = utcDate(now);
    const date = input.check_in_date ?? today;
    const age = dayNumber(today) - dayNumber(date);
    if (age < 0) {
      throw new BadRequestError(
        'A check-in cannot be dated in the future',
        'INVALID_CHECK_IN_DATE',
      );
    }
    if (age > CHECK_IN_BACKDATE_DAYS) {
      throw new BadRequestError(
        `A check-in cannot be dated more than ${CHECK_IN_BACKDATE_DAYS} days ago (earliest ${toDateString(dayNumber(today) - CHECK_IN_BACKDATE_DAYS)})`,
        'INVALID_CHECK_IN_DATE',
      );
    }

    // Only the lines of the plan in effect now can be reported on. A line from an
    // older version (superseded) is no longer asked about.
    const tasks = await db
      .select({ item_key: care_plan_task.item_key, care_plan_id: care_plan_task.care_plan_id })
      .from(care_plan_task)
      .where(and(eq(care_plan_task.profile_id, profileId), eq(care_plan_task.status, 'active')));
    if (tasks.length === 0) {
      throw new ConflictError(
        'This profile has no active care plan tasks to check in against',
        'NO_ACTIVE_CARE_PLAN',
      );
    }
    const known = new Set(tasks.map((t) => t.item_key));
    const unknown = input.entries.map((e) => e.item_key).filter((k) => !known.has(k));
    if (unknown.length > 0) {
      throw new BadRequestError(
        `Unknown item_key for the active care plan: ${unknown.join(', ')}`,
        'UNKNOWN_ITEM_KEYS',
        { unknown_item_keys: unknown },
      );
    }

    const exists = async () => {
      const [row] = await db
        .select({ id: care_plan_check_in.id })
        .from(care_plan_check_in)
        .where(
          and(
            eq(care_plan_check_in.profile_id, profileId),
            eq(care_plan_check_in.check_in_date, date),
          ),
        )
        .limit(1);
      return Boolean(row);
    };
    const duplicate = () =>
      new ConflictError(`A check-in already exists for ${date}`, 'CHECK_IN_EXISTS');
    if (await exists()) throw duplicate();

    try {
      const [row] = await db
        .insert(care_plan_check_in)
        .values({
          profile_id: profileId,
          care_plan_id: tasks[0].care_plan_id,
          checked_in_by_user_id: checkedInBy,
          check_in_date: date,
          entries: input.entries,
          wellbeing_score: input.wellbeing_score ?? null,
          note: input.note ? input.note : null,
          source: actor.isOwner ? (actor.profile.is_self ? 'patient' : 'caregiver') : 'clinician',
        })
        .returning();
      // Framework section 12 step 9: every new check-in queues a reassessment for the care team.
      // Best effort and idempotent (one pending at a time); it never fails the check-in.
      await queueReassessmentQuietly(profileId, 'check_in', row.id);
      return toCheckInView(row);
    } catch (err) {
      // Two simultaneous submissions for one day: the unique key decides.
      if (isUniqueViolation(err)) throw duplicate();
      throw err;
    }
  }

  async list(
    caller: Caller,
    profileId: string,
    query: { from?: string; to?: string; page: number; limit: number },
  ) {
    const actor = await resolveProfileActor(caller, profileId);
    this.requireParticipant(actor);
    if (query.from && query.to && query.from > query.to) {
      throw new BadRequestError('from must not be after to', 'INVALID_RANGE');
    }

    const conditions: SQL[] = [eq(care_plan_check_in.profile_id, profileId)];
    if (query.from) conditions.push(gte(care_plan_check_in.check_in_date, query.from));
    if (query.to) conditions.push(lte(care_plan_check_in.check_in_date, query.to));

    const [{ total }] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(care_plan_check_in)
      .where(and(...conditions));
    const rows = await db
      .select()
      .from(care_plan_check_in)
      .where(and(...conditions))
      .orderBy(desc(care_plan_check_in.check_in_date))
      .limit(query.limit)
      .offset((query.page - 1) * query.limit);
    return {
      data: rows.map(toCheckInView),
      pagination: buildPaginationMeta(total, query.page, query.limit),
    };
  }
}
