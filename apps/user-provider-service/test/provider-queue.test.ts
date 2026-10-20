/**
 * Provider queue derivations (V-W12-1): acute, overdue, plan status, filters, order, paging, and the
 * case detail's small pure helpers. Pure functions, inputs in and answers out. The end-to-end proof
 * that the route returns the same values from real rows is test/provider-queue-case.e2e.ts.
 *
 *   bun test apps/user-provider-service/test/provider-queue.test.ts
 */
import { describe, expect, test } from 'bun:test';
import { benchmarkSubject } from '../src/services/case-detail.service.js';
import {
  type QueueRawRow,
  type QueueRow,
  buildQueuePage,
  compareQueueRows,
  derivePlan,
  deriveQueueRow,
  isCheckInOverdue,
  matchesName,
} from '../src/services/provider-queue.js';

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

let n = 0;
function raw(over: Partial<QueueRawRow> = {}): QueueRawRow {
  n++;
  const id = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  return {
    membership_id: id,
    profile_id: id,
    role: 'lead',
    is_lead: true,
    added_at: day('2026-10-01'),
    first_name: 'Asha',
    last_name: 'Rao',
    relation: 'mother',
    is_self: false,
    gender: 'female',
    current_state: 'reverse',
    goal: null,
    entered_at: day('2026-10-01'),
    review_required: false,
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
    last_activity_at: day('2026-10-10'),
    ...over,
  };
}
const row = (over: Partial<QueueRawRow> = {}): QueueRow =>
  deriveQueueRow(raw(over), '2026-10-20', 2);
const defaults = { limit: 100, offset: 0 };

describe('isCheckInOverdue', () => {
  const base = { today: '2026-10-20', afterDays: 2 };
  test('no active task: never overdue, whatever the dates say', () => {
    expect(isCheckInOverdue({ ...base, lastCheckInDate: null, tasksSince: null })).toBe(false);
    expect(isCheckInOverdue({ ...base, lastCheckInDate: '2026-01-01', tasksSince: null })).toBe(
      false,
    );
  });
  test('measured from the last check-in; the threshold is inclusive', () => {
    const t = day('2026-10-01');
    expect(isCheckInOverdue({ ...base, lastCheckInDate: '2026-10-19', tasksSince: t })).toBe(false);
    expect(isCheckInOverdue({ ...base, lastCheckInDate: '2026-10-18', tasksSince: t })).toBe(true);
    expect(isCheckInOverdue({ ...base, lastCheckInDate: '2026-10-20', tasksSince: t })).toBe(false);
  });
  test('with no check-in yet, measured from when the plan took effect', () => {
    expect(
      isCheckInOverdue({ ...base, lastCheckInDate: null, tasksSince: day('2026-10-19') }),
    ).toBe(false);
    expect(
      isCheckInOverdue({ ...base, lastCheckInDate: null, tasksSince: day('2026-10-18') }),
    ).toBe(true);
  });
});

describe('derivePlan', () => {
  const p = (status: string | null, latest: string | null, pending = 0) =>
    derivePlan({
      plan_status: status,
      plan_current_version: status ? 2 : null,
      plan_latest_version_status: latest,
      plan_pending_clinician_items: pending,
    });
  test('no plan', () => {
    expect(p(null, null)).toEqual({
      status: 'none',
      current_version: null,
      has_draft: false,
      pending_clinician_items: 0,
    });
  });
  test('a draft plan that was never approved', () => {
    expect(p('draft', 'draft', 3)).toEqual({
      status: 'draft',
      current_version: 2,
      has_draft: true,
      pending_clinician_items: 3,
    });
  });
  test('an active plan is approved; a newer draft is flagged beside it', () => {
    expect(p('active', 'approved').status).toBe('approved');
    expect(p('active', 'approved').has_draft).toBe(false);
    const revising = p('active', 'draft', 1);
    expect(revising).toEqual({
      status: 'approved',
      current_version: 2,
      has_draft: true,
      pending_clinician_items: 1,
    });
  });
  test('placeholders only count while the latest version is a draft', () => {
    expect(p('active', 'approved', 4).pending_clinician_items).toBe(0);
  });
});

describe('deriveQueueRow', () => {
  test('acute is an open acute flag OR a confirmed acute domain', () => {
    expect(row({ open_flags: 1, acute_flag: true }).red_flags).toEqual({
      open_count: 1,
      acute: true,
    });
    expect(row({ acute_domain: true }).red_flags).toEqual({ open_count: 0, acute: true });
    expect(row({ open_flags: 2 }).red_flags).toEqual({ open_count: 2, acute: false });
  });
  test('a profile with no RRO state has a null stage and review_required false', () => {
    const r = row({ current_state: null, entered_at: null, review_required: null });
    expect(r.stage).toBeNull();
    expect(r.rro_state).toBeNull();
    expect(r.review_required).toBe(false);
  });
  test('keeps the pre-existing fields exactly', () => {
    const r = row({ goal: 'Reverse type-2 diabetes' });
    expect(r.rro_state).toEqual({
      current_state: 'reverse',
      goal: 'Reverse type-2 diabetes',
      entered_at: day('2026-10-01'),
    });
    expect(Object.keys(r.profile).sort()).toEqual([
      'first_name',
      'gender',
      'id',
      'is_self',
      'last_name',
      'relation',
    ]);
  });
});

describe('order', () => {
  const acute = row({ acute_flag: true, open_flags: 1, last_activity_at: day('2026-10-19') });
  const review = row({ review_required: true, open_flags: 1, last_activity_at: day('2026-10-18') });
  const oldQuiet = row({ last_activity_at: day('2026-09-01') });
  const newQuiet = row({ last_activity_at: day('2026-10-19') });
  test('acute, then review_required, then the longest-waiting patient', () => {
    const sorted = [newQuiet, oldQuiet, review, acute].sort(compareQueueRows);
    expect(sorted.map((r) => r.profile_id)).toEqual(
      [acute, review, oldQuiet, newQuiet].map((r) => r.profile_id),
    );
  });
  test('ties break on profile id, so the order is total and stable across pages', () => {
    const a = row({ last_activity_at: day('2026-10-01') });
    const b = row({ last_activity_at: day('2026-10-01') });
    const first = [a, b].sort(compareQueueRows);
    const second = [b, a].sort(compareQueueRows);
    expect(first.map((r) => r.profile_id)).toEqual(second.map((r) => r.profile_id));
  });
});

describe('filters and paging', () => {
  const rows = [
    row({
      first_name: 'Asha',
      last_name: 'Rao',
      current_state: 'reverse',
      open_flags: 1,
      acute_flag: true,
      review_required: true,
    }),
    row({
      first_name: 'Bimal',
      last_name: 'Das',
      current_state: 'restore',
      open_flags: 1,
      review_required: true,
      is_lead: false,
      role: 'doctor',
    }),
    row({ first_name: 'Chitra', last_name: null, current_state: 'optimise' }),
    row({ first_name: 'Dev', last_name: 'Nair', current_state: 'reverse' }),
  ];
  const names = (q: Partial<typeof defaults> & Record<string, unknown>) =>
    buildQueuePage(rows, { ...defaults, ...q } as never).page.map((r) => r.profile.first_name);

  test('stage', () => expect(names({ stage: 'reverse' }).sort()).toEqual(['Asha', 'Dev']));
  test('flag open / acute / none', () => {
    expect(names({ flag: 'open' }).sort()).toEqual(['Asha', 'Bimal']);
    expect(names({ flag: 'acute' })).toEqual(['Asha']);
    expect(names({ flag: 'none' }).sort()).toEqual(['Chitra', 'Dev']);
  });
  test('review_required true and false', () => {
    expect(names({ review_required: true }).sort()).toEqual(['Asha', 'Bimal']);
    expect(names({ review_required: false }).sort()).toEqual(['Chitra', 'Dev']);
  });
  test('lead_only', () =>
    expect(names({ lead_only: true }).sort()).toEqual(['Asha', 'Chitra', 'Dev']));
  test('filters combine', () => expect(names({ stage: 'reverse', flag: 'none' })).toEqual(['Dev']));
  test('name search is a case-insensitive substring on first, last or both', () => {
    expect(names({ q: 'ASH' })).toEqual(['Asha']);
    expect(names({ q: 'nair' })).toEqual(['Dev']);
    expect(names({ q: 'dev nair' })).toEqual(['Dev']);
    expect(names({ q: 'itra' })).toEqual(['Chitra']);
    expect(names({ q: 'zzz' })).toEqual([]);
  });
  test('a LIKE metacharacter in the search matches literally, not as a pattern', () => {
    expect(matchesName(rows[0] as QueueRow, '%')).toBe(false);
    expect(matchesName(rows[0] as QueueRow, '_')).toBe(false);
  });
  test('total is after filters and before the slice; pages tile the whole result', () => {
    const p1 = buildQueuePage(rows, { ...defaults, limit: 3, offset: 0 });
    const p2 = buildQueuePage(rows, { ...defaults, limit: 3, offset: 3 });
    expect(p1.total).toBe(4);
    expect(p2.total).toBe(4);
    expect(p1.page.length).toBe(3);
    expect(p2.page.length).toBe(1);
    const all = [...p1.page, ...p2.page].map((r) => r.profile_id);
    expect(new Set(all).size).toBe(4);
    expect(buildQueuePage(rows, { ...defaults, offset: 10 }).page).toEqual([]);
  });
});

describe('benchmarkSubject', () => {
  test('sex only for male or female, age only when known', () => {
    expect(benchmarkSubject('male', 41)).toBe('?sex=male&age=41');
    expect(benchmarkSubject('female', null)).toBe('?sex=female');
    expect(benchmarkSubject('non_binary', 30)).toBe('?age=30');
    expect(benchmarkSubject(null, null)).toBe('');
  });
});
