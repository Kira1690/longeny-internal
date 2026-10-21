import { ForbiddenError } from '@longeny/errors';
import { and, asc, desc, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { care_plan_task, type care_plan_versions } from '../db/schema.js';
import { URGENT_CARE_LINE_KEY, carePlanItemSchema } from '../validators/index.js';
import { type Caller, resolveProfileActor } from './profile-actor.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type VersionRow = typeof care_plan_versions.$inferSelect;
type TaskRow = typeof care_plan_task.$inferSelect;

/**
 * Supersede every active task of one plan. Called inside the transaction that
 * approves a new version or archives the plan, so a reader never sees the old
 * and the new tasks at once, or tasks of a plan that no longer applies.
 */
export async function supersedePlanTasks(tx: Tx, carePlanId: string, now: Date) {
  await tx
    .update(care_plan_task)
    .set({ status: 'superseded', superseded_at: now })
    .where(and(eq(care_plan_task.care_plan_id, carePlanId), eq(care_plan_task.status, 'active')));
}

/** Supersede every active task of a profile (profile deactivation). */
export async function supersedeProfileTasks(tx: Tx, profileId: string, now: Date) {
  await tx
    .update(care_plan_task)
    .set({ status: 'superseded', superseded_at: now })
    .where(and(eq(care_plan_task.profile_id, profileId), eq(care_plan_task.status, 'active')));
}

/**
 * Copy the items of a just-approved version into task rows. The version's own
 * items stay untouched (an approved version is immutable); the tasks are what
 * a check-in refers to.
 */
export async function createTasksForVersion(
  tx: Tx,
  profileId: string,
  carePlanId: string,
  version: Pick<VersionRow, 'id' | 'version' | 'items'>,
  now: Date,
) {
  // The urgent-care line is shown to the patient in the plan but is not something to tick.
  const items = carePlanItemSchema
    .array()
    .parse(version.items)
    .filter((item) => item.item_key !== URGENT_CARE_LINE_KEY);
  if (items.length === 0) return;
  await tx.insert(care_plan_task).values(
    items.map((item) => ({
      profile_id: profileId,
      care_plan_id: carePlanId,
      plan_version_id: version.id,
      version: version.version,
      item_key: item.item_key,
      label: item.label,
      category: item.category ?? null,
      frequency: item.frequency,
      target_count: item.target_count,
      instructions: item.instructions ?? null,
      status: 'active' as const,
      active_from: now,
    })),
  );
}

export function toTaskView(row: TaskRow) {
  return {
    id: row.id,
    profile_id: row.profile_id,
    care_plan_id: row.care_plan_id,
    plan_version_id: row.plan_version_id,
    version: row.version,
    item_key: row.item_key,
    label: row.label,
    category: row.category,
    frequency: row.frequency,
    target_count: row.target_count,
    instructions: row.instructions,
    status: row.status,
    active_from: row.active_from,
    superseded_at: row.superseded_at,
  };
}

/** CarePlanTaskService — read access to the tasks of an approved care plan. */
export class CarePlanTaskService {
  /**
   * The profile's tasks. The account holder, active team members and admins read
   * the active tasks; `status=all` (superseded tasks too) is team and admin only,
   * because a superseded line is history the account holder was never shown.
   */
  async listTasks(caller: Caller, profileId: string, status: 'active' | 'all') {
    const actor = await resolveProfileActor(caller, profileId);
    const staff = actor.isAdmin || actor.membership !== null;
    if (status === 'all' && !staff) {
      throw new ForbiddenError('Only the care team or an admin can read superseded tasks');
    }

    const rows = await db
      .select()
      .from(care_plan_task)
      .where(
        status === 'all'
          ? eq(care_plan_task.profile_id, profileId)
          : and(eq(care_plan_task.profile_id, profileId), eq(care_plan_task.status, 'active')),
      )
      .orderBy(desc(care_plan_task.version), asc(care_plan_task.item_key));
    return rows.map(toTaskView);
  }
}
