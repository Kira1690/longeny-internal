/**
 * Pure rules of V-W13-1 (the user dashboard): where each task stands today (including the `overdue`
 * bucket, which the end-to-end suite cannot reach because a task's `active_from` cannot be moved
 * through the API), the check-in streak, the review-pending flag, the next check-in date, the
 * stage wording and the readings highlights. No database, no clock: every list is written by hand.
 */
import { describe, expect, test } from 'bun:test';
import { DASHBOARD_LIMITS, DASHBOARD_STAGE_TEXT, RRO_STATES } from '@longeny/types';
import {
  type DashTaskInput,
  type HighlightMarker,
  checkInStreak,
  classifyTasks,
  countTasks,
  nextCheckInDue,
  nextTasks,
  periodDays,
  pickHighlights,
  reviewPending,
  stageText,
} from '../src/services/dashboard.js';

const TODAY = '2026-11-20';
const task = (
  item_key: string,
  frequency: string,
  target_count: number,
  active_from_day = '2026-01-01',
): DashTaskInput => ({
  item_key,
  label: item_key.toUpperCase(),
  frequency,
  target_count,
  active_from_day,
});
const ci = (date: string, ...keys: string[]) => ({
  check_in_date: date,
  entries: keys.map((k) => ({ item_key: k, done_count: 1 })),
});
const bucketOf = (list: ReturnType<typeof classifyTasks>, key: string) =>
  list.find((t) => t.item_key === key)?.bucket;

describe('periods', () => {
  test('daily is 1 day, weekly 7, everything else 28', () => {
    expect(periodDays('daily')).toBe(1);
    expect(periodDays('weekly')).toBe(7);
    expect(periodDays('custom')).toBe(28);
    expect(periodDays('monthly')).toBe(28);
  });
});

describe('classifyTasks', () => {
  test('daily: done today / due today / overdue when yesterday closed short', () => {
    const tasks = [task('a', 'daily', 1), task('b', 'daily', 1), task('c', 'daily', 1)];
    const checkIns = [
      ci('2026-11-19', 'a', 'b'), // yesterday: a and b done, c missed
      ci('2026-11-20', 'a'), // today: a done
    ];
    const list = classifyTasks(tasks, checkIns, TODAY);
    expect(bucketOf(list, 'a')).toBe('done');
    expect(bucketOf(list, 'b')).toBe('due_today'); // yesterday done, today still to do
    expect(bucketOf(list, 'c')).toBe('overdue'); // yesterday missed
    expect(list.map((t) => t.item_key)).toEqual(['c', 'b', 'a']); // overdue, due today, done
  });
  test('a task that became active today (or after the previous period began) is never overdue', () => {
    const list = classifyTasks([task('n', 'daily', 1, TODAY)], [], TODAY);
    expect(bucketOf(list, 'n')).toBe('due_today');
    const started = classifyTasks([task('n', 'daily', 1, '2026-11-19')], [], TODAY);
    expect(bucketOf(started, 'n')).toBe('overdue'); // active for the whole of yesterday
    const mid = classifyTasks([task('n', 'weekly', 2, '2026-11-18')], [], TODAY);
    expect(bucketOf(mid, 'n')).toBe('upcoming'); // the previous week began before it started
  });
  test('weekly: the current 7 days decide upcoming / done, the 7 before decide overdue', () => {
    const t = [task('w', 'weekly', 2)];
    // current week 14-20 Nov, previous week 7-13 Nov
    expect(
      bucketOf(classifyTasks(t, [ci('2026-11-08', 'w'), ci('2026-11-10', 'w')], TODAY), 'w'),
    ).toBe('upcoming'); // last week complete, this week not yet
    expect(bucketOf(classifyTasks(t, [ci('2026-11-08', 'w')], TODAY), 'w')).toBe('overdue'); // last week 1 of 2
    expect(
      bucketOf(
        classifyTasks(
          t,
          [
            ci('2026-11-08', 'w'),
            ci('2026-11-10', 'w'),
            ci('2026-11-15', 'w'),
            ci('2026-11-16', 'w'),
          ],
          TODAY,
        ),
        'w',
      ),
    ).toBe('done');
  });
  test('a custom/monthly task is judged over 28 days', () => {
    const t = [task('m', 'custom', 1)];
    expect(
      bucketOf(classifyTasks(t, [ci('2026-10-10', 'm'), ci('2026-10-30', 'm')], TODAY), 'm'),
    ).toBe('done'); // both 28-day periods covered
    expect(bucketOf(classifyTasks(t, [ci('2026-10-20', 'm')], TODAY), 'm')).toBe('upcoming'); // previous period (26 Sep - 23 Oct) done, this one open
    expect(bucketOf(classifyTasks(t, [], TODAY), 'm')).toBe('overdue'); // previous 28 days empty
  });
  test('done counts are capped at the target and reported with expected', () => {
    const list = classifyTasks(
      [task('a', 'daily', 2)],
      [ci('2026-11-20', 'a'), ci('2026-11-19', 'a', 'a')],
      TODAY,
    );
    expect(list[0]).toMatchObject({ done: 1, expected: 2 });
  });
  test('an unknown frequency is neither counted nor listed as a bucket', () => {
    // periodDays maps it to 28 days, computeAdherence excludes it
    const list = classifyTasks([task('x', 'hourly', 1)], [], TODAY);
    expect(list).toEqual([]);
  });
  test('counts and next', () => {
    const tasks = [
      task('a', 'daily', 1),
      task('b', 'daily', 1),
      task('c', 'daily', 1),
      task('w', 'weekly', 2),
    ];
    const list = classifyTasks(tasks, [ci('2026-11-19', 'a'), ci('2026-11-20', 'a')], TODAY);
    expect(countTasks(list)).toEqual({ overdue: 3, due_today: 0, upcoming: 0, done: 1, total: 4 });
    const counts = countTasks(list);
    expect(counts.total).toBe(4);
    expect(counts.overdue + counts.due_today + counts.upcoming + counts.done).toBe(4);
    expect(nextTasks(list, 2)).toHaveLength(2);
    expect(nextTasks(list, 10).every((t) => t.bucket !== 'done')).toBe(true);
    expect(nextTasks(list, 10).length).toBe(counts.total - counts.done);
  });
});

describe('checkInStreak', () => {
  test('counts back from today', () => {
    expect(checkInStreak(['2026-11-20', '2026-11-19', '2026-11-18'], TODAY)).toBe(3);
  });
  test('is alive on the day after the last check-in', () => {
    expect(checkInStreak(['2026-11-19', '2026-11-18'], TODAY)).toBe(2);
  });
  test('is broken by a gap, and 0 when the last check-in is older than yesterday', () => {
    expect(checkInStreak(['2026-11-20', '2026-11-18'], TODAY)).toBe(1);
    expect(checkInStreak(['2026-11-18'], TODAY)).toBe(0);
    expect(checkInStreak([], TODAY)).toBe(0);
  });
  test('crosses month and year ends', () => {
    expect(checkInStreak(['2027-01-01', '2026-12-31', '2026-12-30'], '2027-01-01')).toBe(3);
  });
});

describe('reviewPending', () => {
  const base = { review_required: false, suggested_state: null, current_state: 'reverse' };
  test('false when nothing waits', () => {
    expect(reviewPending(base)).toBe(false);
  });
  test('true for an open red flag (review required)', () => {
    expect(reviewPending({ ...base, review_required: true })).toBe(true);
  });
  test('true for a suggestion that differs from the stage, false for one equal to it', () => {
    expect(reviewPending({ ...base, suggested_state: 'restore' })).toBe(true);
    expect(reviewPending({ ...base, suggested_state: 'reverse' })).toBe(false);
  });
});

describe('stage wording and the next check-in', () => {
  test('every stage has a label and a description; none is the raw key shouted', () => {
    for (const s of RRO_STATES) {
      const t = stageText(s);
      expect(t.key).toBe(s);
      expect(t.label).toBe(DASHBOARD_STAGE_TEXT[s].label);
      expect((t.description ?? '').length).toBeGreaterThan(20);
    }
    expect(stageText(null)).toEqual({ key: null, label: null, description: null });
  });
  test('next check-in is the last one (else the day the first task began) plus the interval', () => {
    expect(nextCheckInDue('2026-11-18', '2026-11-01', 2)).toBe('2026-11-20');
    expect(nextCheckInDue(null, '2026-11-18', 2)).toBe('2026-11-20');
    expect(nextCheckInDue(null, null, 2)).toBeNull();
    expect(nextCheckInDue('2026-12-31', null, 2)).toBe('2027-01-02');
  });
});

describe('pickHighlights', () => {
  const m = (
    id: string,
    code: string,
    tier: string | null,
    measured: string | null,
    provisional = false,
  ): HighlightMarker => ({
    id,
    report_id: 'r1',
    marker_code: code,
    marker_name: code,
    panel: 'P',
    value: 1,
    unit: 'u',
    measured_at: measured,
    created_at: '2026-11-01T00:00:00.000Z',
    provisional,
    benchmark: { tier },
  });
  test('only confirmed readings placed outside the optimal tier', () => {
    const out = pickHighlights(
      [
        {
          markers: [
            m('1', 'a', 'high', '2026-10-01T00:00:00.000Z'),
            m('2', 'b', 'optimal', '2026-10-02T00:00:00.000Z'),
            m('3', 'c', null, '2026-10-03T00:00:00.000Z'),
            m('4', 'd', 'low', '2026-10-04T00:00:00.000Z', true),
            m('5', 'e', 'sub_optimal', '2026-10-05T00:00:00.000Z'),
          ],
        },
      ],
      5,
    );
    expect(out.map((h) => h.reading_id)).toEqual(['5', '1']);
  });
  test('newest first across panels, capped at the limit, ties broken by marker code', () => {
    const many = Array.from({ length: 7 }, (_, i) =>
      m(`${i}`, `m${i}`, 'high', `2026-10-0${i + 1}T00:00:00.000Z`),
    );
    const out = pickHighlights(
      [{ markers: many.slice(0, 4) }, { markers: many.slice(4) }],
      DASHBOARD_LIMITS.readings,
    );
    expect(out).toHaveLength(5);
    expect(out.map((h) => h.reading_id)).toEqual(['6', '5', '4', '3', '2']);
    const tie = pickHighlights(
      [{ markers: [m('x', 'zz', 'high', null), m('y', 'aa', 'high', null)] }],
      5,
    );
    expect(tie.map((h) => h.marker_code)).toEqual(['aa', 'zz']);
  });
  test('a reading with no measurement date uses its creation time; nothing in, nothing out', () => {
    expect(pickHighlights([], 5)).toEqual([]);
    const out = pickHighlights([{ markers: [m('1', 'a', 'high', null)] }], 5);
    expect(out[0]).toMatchObject({ reading_id: '1', tier: 'high', measured_at: null });
  });
});
