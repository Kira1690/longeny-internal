import type { ProviderQueueQuery } from '@longeny/validators';
import { dayNumber } from './adherence.js';

/**
 * The provider queue's derivations. Pure on purpose (no database, no clock, no config): the
 * definitions of "acute", "overdue" and the queue order are stated once, here, and unit-tested
 * on their own. The service feeds this the aggregated rows of ONE query set.
 *
 * DEFINITIONS (proposed; reviewed in VG-W12-1):
 *  - open red flags: `profile_red_flags` rows with status `open`.
 *  - acute: an open flag with key `acute` (the classifier scored a domain 4), OR a confirmed
 *    domain whose status is `acute`.
 *  - check-in overdue: the profile has at least one ACTIVE care plan task, and the days since its
 *    last check-in (or, with none yet, since its earliest active task began) reached the
 *    reminder threshold (`CHECKIN_REMINDER_AFTER_DAYS`, the same number the reminder job uses).
 *    A profile with no active task cannot be overdue: nothing is being asked of it.
 *  - last activity: the latest of the membership start, the RRO state's last update, the last
 *    check-in and the last clinician note.
 *  - order: acute first, then review_required, then oldest last activity (the longest-waiting
 *    patient first), then profile id so the order is total and a page boundary is stable.
 */

export interface QueueRawRow {
  membership_id: string;
  profile_id: string;
  role: string;
  is_lead: boolean;
  added_at: Date;
  first_name: string;
  last_name: string | null;
  relation: string;
  is_self: boolean;
  gender: string | null;
  current_state: string | null;
  goal: string | null;
  entered_at: Date | null;
  review_required: boolean | null;
  open_flags: number;
  acute_flag: boolean;
  acute_domain: boolean;
  pending_reassessments: number;
  last_check_in_date: string | null;
  tasks_since: Date | null;
  plan_status: string | null;
  plan_current_version: number | null;
  plan_latest_version_status: string | null;
  plan_pending_clinician_items: number;
  last_activity_at: Date;
  /** V-W13-4: verified-consent status of the patient; absent means nothing blocks. */
  consent_status?: string;
  consent_blocked?: boolean;
}

/**
 * V-W13-4: while the patient's verified consent blocks (pending, declined, expired, revoked) the
 * provider still sees THAT the patient is on their list (name, relation, their own seat) and why
 * nothing else is shown, but no clinical data: stage, goal, flags, reassessments, check-ins, plan,
 * gender and activity are blanked BEFORE ordering, so the order cannot leak them either.
 */
export function withoutClinicalData(raw: QueueRawRow): QueueRawRow {
  return {
    ...raw,
    gender: null,
    current_state: null,
    goal: null,
    entered_at: null,
    review_required: null,
    open_flags: 0,
    acute_flag: false,
    acute_domain: false,
    pending_reassessments: 0,
    last_check_in_date: null,
    tasks_since: null,
    plan_status: null,
    plan_current_version: null,
    plan_latest_version_status: null,
    plan_pending_clinician_items: 0,
    last_activity_at: raw.added_at,
  };
}

export interface QueueRow {
  membership_id: string;
  profile_id: string;
  role: string;
  is_lead: boolean;
  added_at: Date;
  profile: {
    id: string;
    first_name: string;
    last_name: string | null;
    relation: string;
    is_self: boolean;
    gender: string | null;
  };
  rro_state: { current_state: string; goal: string | null; entered_at: Date } | null;
  stage: string | null;
  review_required: boolean;
  red_flags: { open_count: number; acute: boolean };
  reassessments: { pending_count: number };
  check_in: { last_check_in_date: string | null; overdue: boolean };
  plan: {
    status: 'none' | 'draft' | 'approved';
    current_version: number | null;
    has_draft: boolean;
    pending_clinician_items: number;
  };
  last_classification_at: string | null;
  last_activity_at: Date;
  /** pending | declined | expired | revoked | verified | self_attested | not_requested. */
  consent_status: string;
  /** True while consent blocks: the row carries no clinical data (docs/32). */
  consent_pending: boolean;
}

/** UTC calendar date of an instant. */
export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

export function isCheckInOverdue(input: {
  lastCheckInDate: string | null;
  tasksSince: Date | null;
  today: string;
  afterDays: number;
}): boolean {
  if (!input.tasksSince) return false;
  const reference = input.lastCheckInDate ?? utcDay(input.tasksSince);
  return dayNumber(input.today) - dayNumber(reference) >= input.afterDays;
}

/** `approved` when a plan is in effect; else `draft` when one is being written; else `none`. */
export function derivePlan(
  row: Pick<
    QueueRawRow,
    | 'plan_status'
    | 'plan_current_version'
    | 'plan_latest_version_status'
    | 'plan_pending_clinician_items'
  >,
): QueueRow['plan'] {
  if (!row.plan_status) {
    return { status: 'none', current_version: null, has_draft: false, pending_clinician_items: 0 };
  }
  const hasDraft = row.plan_latest_version_status === 'draft';
  return {
    status: row.plan_status === 'active' ? 'approved' : 'draft',
    current_version: row.plan_current_version,
    has_draft: hasDraft,
    pending_clinician_items: hasDraft ? row.plan_pending_clinician_items : 0,
  };
}

export function deriveQueueRow(raw: QueueRawRow, today: string, afterDays: number): QueueRow {
  return {
    membership_id: raw.membership_id,
    profile_id: raw.profile_id,
    role: raw.role,
    is_lead: raw.is_lead,
    added_at: raw.added_at,
    profile: {
      id: raw.profile_id,
      first_name: raw.first_name,
      last_name: raw.last_name,
      relation: raw.relation,
      is_self: raw.is_self,
      gender: raw.gender,
    },
    rro_state:
      raw.current_state && raw.entered_at
        ? { current_state: raw.current_state, goal: raw.goal, entered_at: raw.entered_at }
        : null,
    stage: raw.current_state,
    review_required: raw.review_required ?? false,
    red_flags: { open_count: raw.open_flags, acute: raw.acute_flag || raw.acute_domain },
    reassessments: { pending_count: raw.pending_reassessments },
    check_in: {
      last_check_in_date: raw.last_check_in_date,
      overdue: isCheckInOverdue({
        lastCheckInDate: raw.last_check_in_date,
        tasksSince: raw.tasks_since,
        today,
        afterDays,
      }),
    },
    plan: derivePlan(raw),
    last_classification_at: null,
    last_activity_at: raw.last_activity_at,
    consent_status: raw.consent_status ?? 'not_requested',
    consent_pending: raw.consent_blocked ?? false,
  };
}

export function matchesName(row: QueueRow, q: string): boolean {
  const needle = q.trim().toLowerCase();
  const first = row.profile.first_name.toLowerCase();
  const last = (row.profile.last_name ?? '').toLowerCase();
  return (
    first.includes(needle) || last.includes(needle) || `${first} ${last}`.trim().includes(needle)
  );
}

export function matchesFilters(
  row: QueueRow,
  f: Omit<ProviderQueueQuery, 'limit' | 'offset'>,
): boolean {
  if (f.stage && row.stage !== f.stage) return false;
  if (f.review_required !== undefined && row.review_required !== f.review_required) return false;
  if (f.lead_only && !row.is_lead) return false;
  if (f.flag === 'open' && row.red_flags.open_count === 0) return false;
  if (f.flag === 'acute' && !row.red_flags.acute) return false;
  if (f.flag === 'none' && row.red_flags.open_count !== 0) return false;
  if (f.q && !matchesName(row, f.q)) return false;
  return true;
}

export function compareQueueRows(a: QueueRow, b: QueueRow): number {
  if (a.red_flags.acute !== b.red_flags.acute) return a.red_flags.acute ? -1 : 1;
  if (a.review_required !== b.review_required) return a.review_required ? -1 : 1;
  const byActivity = a.last_activity_at.getTime() - b.last_activity_at.getTime();
  if (byActivity !== 0) return byActivity;
  return a.profile_id < b.profile_id ? -1 : a.profile_id > b.profile_id ? 1 : 0;
}

/** Filter, order and slice. `total` is the count after filtering, before the slice. */
export function buildQueuePage(
  rows: QueueRow[],
  query: ProviderQueueQuery,
): { page: QueueRow[]; total: number } {
  const { limit, offset, ...filters } = query;
  const filtered = rows.filter((r) => matchesFilters(r, filters)).sort(compareQueueRows);
  return { page: filtered.slice(offset, offset + limit), total: filtered.length };
}
