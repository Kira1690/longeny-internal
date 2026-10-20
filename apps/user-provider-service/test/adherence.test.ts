/**
 * computeAdherence unit tests (V-W11-3). The function is pure, so this is the one place where
 * mocks of nothing are needed: inputs in, numbers out. The end-to-end proof that the route
 * returns the same numbers from real check-ins is test/adherence.e2e.ts.
 *
 *   bun test apps/user-provider-service/test/adherence.test.ts
 */
import { describe, expect, test } from 'bun:test';
import {
  type AdherenceCheckIn,
  type AdherenceTask,
  computeAdherence,
  dayNumber,
  expectedFor,
  toDateString,
} from '../src/services/adherence.js';

const task = (
  item_key: string,
  frequency: string,
  target_count: number,
  label = item_key,
): AdherenceTask => ({ item_key, label, frequency, target_count });
const checkIn = (date: string, ...entries: Array<[string, number]>): AdherenceCheckIn => ({
  check_in_date: date,
  entries: entries.map(([item_key, done_count]) => ({ item_key, done_count })),
});

describe('no tasks', () => {
  test('overall is null, not 0, and nothing is expected', () => {
    const r = computeAdherence(
      [],
      [checkIn('2026-10-10', ['walk', 1])],
      '2026-10-01',
      '2026-10-28',
    );
    expect(r.overall_pct).toBeNull();
    expect(r.items).toEqual([]);
    expect(r.expected_total).toBe(0);
    expect(r.done_total).toBe(0);
    expect(r.check_in_count).toBe(1);
  });
});

describe('daily', () => {
  test('28-day window: expected is target x days', () => {
    const r = computeAdherence([task('walk', 'daily', 2)], [], '2026-10-01', '2026-10-28');
    expect(r.days).toBe(28);
    expect(r.items[0]).toMatchObject({ expected: 56, done: 0, pct: 0 });
    expect(r.overall_pct).toBe(0); // expected > 0 and nothing done is 0, which is not null
  });

  test('over-completion is capped at expected', () => {
    const r = computeAdherence(
      [task('walk', 'daily', 1)],
      [checkIn('2026-10-01', ['walk', 40]), checkIn('2026-10-02', ['walk', 40])],
      '2026-10-01',
      '2026-10-07',
    );
    expect(r.items[0]).toMatchObject({ expected: 7, done: 7, pct: 100 });
    expect(r.overall_pct).toBe(100);
  });

  test('a window of one day', () => {
    const r = computeAdherence(
      [task('walk', 'daily', 1), task('stretch', 'daily', 2)],
      [checkIn('2026-10-05', ['walk', 1], ['stretch', 1])],
      '2026-10-05',
      '2026-10-05',
    );
    expect(r.days).toBe(1);
    expect(r.expected_total).toBe(3);
    expect(r.done_total).toBe(2);
    expect(r.overall_pct).toBe(66.67);
    expect(r.items.find((i) => i.item_key === 'stretch')?.pct).toBe(50);
  });
});

describe('weekly, custom, monthly', () => {
  test.each([
    [1, 1],
    [7, 1],
    [8, 2],
    [14, 2],
    [15, 3],
    [28, 4],
    [366, 53],
  ])('weekly over %i days expects target x %i', (days, weeks) => {
    expect(expectedFor('weekly', 3, days)).toBe(3 * weeks);
  });

  test('custom and monthly expect target_count once for the window', () => {
    const r = computeAdherence(
      [task('breathe', 'custom', 5), task('review', 'monthly', 1)],
      [checkIn('2026-10-03', ['breathe', 2]), checkIn('2026-10-20', ['breathe', 1])],
      '2026-10-01',
      '2026-10-28',
    );
    expect(r.items.find((i) => i.item_key === 'breathe')).toMatchObject({
      expected: 5,
      done: 3,
      pct: 60,
    });
    expect(r.items.find((i) => i.item_key === 'review')).toMatchObject({ expected: 1, done: 0 });
    expect(r.overall_pct).toBe(50);
  });

  test('an unrecognised frequency is excluded and reported, the rest still count', () => {
    const r = computeAdherence(
      [task('walk', 'daily', 1), task('odd', 'fortnightly', 1)],
      [checkIn('2026-10-01', ['walk', 1], ['odd', 1])],
      '2026-10-01',
      '2026-10-02',
    );
    expect(r.items.map((i) => i.item_key)).toEqual(['walk']);
    expect(r.excluded).toEqual([{ item_key: 'odd', reason: "unknown frequency 'fortnightly'" }]);
    expect(r.overall_pct).toBe(50);
  });

  test('only unrecognised tasks: overall is null', () => {
    const r = computeAdherence([task('odd', 'hourly', 1)], [], '2026-10-01', '2026-10-02');
    expect(r.overall_pct).toBeNull();
    expect(r.excluded).toHaveLength(1);
  });
});

describe('what counts', () => {
  test('check-ins outside the window and entries for unknown items are ignored', () => {
    const r = computeAdherence(
      [task('walk', 'daily', 1)],
      [
        checkIn('2026-09-30', ['walk', 1]),
        checkIn('2026-10-04', ['walk', 1], ['not_in_plan', 9]),
        checkIn('2026-10-08', ['walk', 1]),
      ],
      '2026-10-01',
      '2026-10-07',
    );
    expect(r.items[0]).toMatchObject({ expected: 7, done: 1 });
    expect(r.check_in_count).toBe(1);
  });

  test('window ends are inclusive', () => {
    const r = computeAdherence(
      [task('walk', 'daily', 1)],
      [checkIn('2026-10-01', ['walk', 1]), checkIn('2026-10-07', ['walk', 1])],
      '2026-10-01',
      '2026-10-07',
    );
    expect(r.items[0]?.done).toBe(2);
    expect(r.check_in_count).toBe(2);
  });

  test('the cap is per item: one over-completed item does not hide a missed one', () => {
    const r = computeAdherence(
      [task('a', 'daily', 1), task('b', 'daily', 1)],
      [checkIn('2026-10-01', ['a', 50])],
      '2026-10-01',
      '2026-10-02',
    );
    expect(r.done_total).toBe(2);
    expect(r.expected_total).toBe(4);
    expect(r.overall_pct).toBe(50);
  });

  test('a zero done_count is a real 0 percent, not null', () => {
    const r = computeAdherence(
      [task('a', 'daily', 1)],
      [checkIn('2026-10-01', ['a', 0])],
      '2026-10-01',
      '2026-10-01',
    );
    expect(r.items[0]?.pct).toBe(0);
    expect(r.overall_pct).toBe(0);
  });

  test('rounds to two decimals', () => {
    const r = computeAdherence(
      [task('a', 'daily', 1)],
      [checkIn('2026-10-01', ['a', 1])],
      '2026-10-01',
      '2026-10-03',
    );
    expect(r.overall_pct).toBe(33.33);
  });

  test('does not mutate its inputs', () => {
    const tasks = [task('b', 'daily', 1), task('a', 'daily', 1)];
    const cis = [checkIn('2026-10-01', ['a', 1])];
    const before = JSON.stringify([tasks, cis]);
    computeAdherence(tasks, cis, '2026-10-01', '2026-10-02');
    expect(JSON.stringify([tasks, cis])).toBe(before);
  });
});

describe('dates', () => {
  test('a leap-day window is counted correctly', () => {
    expect(computeAdherence([], [], '2028-02-27', '2028-03-01').days).toBe(4);
    expect(computeAdherence([], [], '2026-02-27', '2026-03-01').days).toBe(3);
  });

  test('from after to is refused', () => {
    expect(() => computeAdherence([], [], '2026-10-02', '2026-10-01')).toThrow();
  });

  test('malformed and impossible dates are refused', () => {
    expect(() => computeAdherence([], [], '2026-13-01', '2026-13-02')).toThrow();
    expect(() => computeAdherence([], [], '10/01/2026', '2026-10-02')).toThrow();
  });

  test('dayNumber and toDateString round-trip', () => {
    expect(toDateString(dayNumber('2026-10-20'))).toBe('2026-10-20');
    expect(dayNumber('2026-10-21') - dayNumber('2026-10-20')).toBe(1);
  });
});
