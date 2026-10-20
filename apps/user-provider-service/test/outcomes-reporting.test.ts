/**
 * Outcomes and reporting maths (V-W13-2): range defaults and limits, week and month periods,
 * medians, adherence buckets, small-cell suppression and the report builders, on hand-written rows.
 * Pure functions. The proof that the routes return the same numbers from real rows is
 * test/outcomes-reporting.e2e.ts.
 *
 *   bun test apps/user-provider-service/test/outcomes-reporting.test.ts
 */
import { describe, expect, test } from 'bun:test';
import {
  type AdherenceReportProfile,
  type TransitionReportRow,
  adherenceBucket,
  adherenceDistribution,
  buildAdherenceCohort,
  buildTransitionsReport,
  mean,
  median,
  periodEnd,
  periodSeries,
  periodStart,
  resolveReportRange,
  sortWorstFirst,
  suppress,
  suppressAll,
} from '../src/services/outcomes-reporting.js';

const at = (iso: string) => new Date(iso);

describe('resolveReportRange', () => {
  const now = at('2026-10-20T15:30:00Z');

  test('defaults to the last 90 days, today included', () => {
    const r = resolveReportRange({}, now);
    expect(r.to).toBe('2026-10-20');
    expect(r.from).toBe('2026-07-23');
    expect(r.days).toBe(90);
    expect(r.start.toISOString()).toBe('2026-07-23T00:00:00.000Z');
    expect(r.end.toISOString()).toBe('2026-10-21T00:00:00.000Z');
  });

  test('a lone `to` counts back 90 days from it; a lone `from` runs to today', () => {
    expect(resolveReportRange({ to: '2026-03-31' }, now).from).toBe('2026-01-01');
    const r = resolveReportRange({ from: '2026-10-01' }, now);
    expect(r.to).toBe('2026-10-20');
    expect(r.days).toBe(20);
  });

  test('both ends are inclusive, one day is a valid range', () => {
    const r = resolveReportRange({ from: '2026-10-05', to: '2026-10-05' }, now);
    expect(r.days).toBe(1);
    expect(r.end.getTime() - r.start.getTime()).toBe(86_400_000);
  });

  test('reversed is refused', () => {
    expect(() => resolveReportRange({ from: '2026-10-06', to: '2026-10-05' }, now)).toThrow(
      /must not be after/,
    );
    // A lone `from` in the future is reversed against today.
    expect(() => resolveReportRange({ from: '2026-10-21' }, now)).toThrow(/must not be after/);
  });

  test('366 days is the longest, 367 is refused (a leap year included)', () => {
    expect(resolveReportRange({ from: '2025-10-20', to: '2026-10-20' }, now).days).toBe(366);
    expect(() => resolveReportRange({ from: '2025-10-19', to: '2026-10-20' }, now)).toThrow(
      /longest allowed is 366/,
    );
    expect(resolveReportRange({ from: '2024-01-01', to: '2024-12-31' }, now).days).toBe(366);
  });

  test('a future `to` is allowed (the answer is zeros)', () => {
    expect(resolveReportRange({ from: '2026-11-01', to: '2026-11-07' }, now).days).toBe(7);
  });
});

describe('periods', () => {
  test('a week starts on Monday', () => {
    // 2026-10-19 is a Monday.
    expect(periodStart('2026-10-19', 'week')).toBe('2026-10-19');
    expect(periodStart('2026-10-20', 'week')).toBe('2026-10-19');
    expect(periodStart('2026-10-25', 'week')).toBe('2026-10-19'); // Sunday
    expect(periodStart('2026-10-26', 'week')).toBe('2026-10-26');
    expect(periodStart('2026-01-01', 'week')).toBe('2025-12-29'); // a week across the year
  });

  test('a month starts on the 1st', () => {
    expect(periodStart('2026-10-31', 'month')).toBe('2026-10-01');
    expect(periodStart('2026-02-14', 'month')).toBe('2026-02-01');
  });

  test('period ends: week is start + 6, month is the last day (leap February included)', () => {
    expect(periodEnd('2026-10-19', 'week')).toBe('2026-10-25');
    expect(periodEnd('2025-12-29', 'week')).toBe('2026-01-04');
    expect(periodEnd('2026-10-01', 'month')).toBe('2026-10-31');
    expect(periodEnd('2026-02-01', 'month')).toBe('2026-02-28');
    expect(periodEnd('2028-02-01', 'month')).toBe('2028-02-29');
    expect(periodEnd('2026-12-01', 'month')).toBe('2026-12-31');
  });

  test('the series is dense, oldest first, and covers the partial periods at both ends', () => {
    expect(periodSeries('2026-10-14', '2026-10-28', 'week')).toEqual([
      '2026-10-12',
      '2026-10-19',
      '2026-10-26',
    ]);
    expect(periodSeries('2026-10-19', '2026-10-25', 'week')).toEqual(['2026-10-19']);
    expect(periodSeries('2026-08-31', '2026-10-01', 'month')).toEqual([
      '2026-08-01',
      '2026-09-01',
      '2026-10-01',
    ]);
    expect(periodSeries('2025-11-15', '2026-02-02', 'month')).toEqual([
      '2025-11-01',
      '2025-12-01',
      '2026-01-01',
      '2026-02-01',
    ]);
  });

  test('a 366-day range is at most 54 weeks or 13 months', () => {
    expect(periodSeries('2025-10-20', '2026-10-20', 'week').length).toBeLessThanOrEqual(54);
    expect(periodSeries('2025-10-20', '2026-10-20', 'month').length).toBe(13);
  });
});

describe('median and mean', () => {
  test('odd, even, single and empty', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([7])).toBe(7);
    expect(median([])).toBeNull();
  });
  test('rounded to two decimals, input untouched', () => {
    const v = [1, 2, 2.333];
    expect(median([0.1, 0.2, 0.34567, 0.9])).toBe(0.27);
    expect(median(v)).toBe(2);
    expect(v).toEqual([1, 2, 2.333]);
    expect(mean([1, 2, 4])).toBe(2.33);
    expect(mean([])).toBeNull();
  });
});

describe('adherence buckets', () => {
  test('edges: [0,25) [25,50) [50,75) [75,100]', () => {
    expect(adherenceBucket(0)).toBe('0-25');
    expect(adherenceBucket(24.99)).toBe('0-25');
    expect(adherenceBucket(25)).toBe('25-50');
    expect(adherenceBucket(49.99)).toBe('25-50');
    expect(adherenceBucket(50)).toBe('50-75');
    expect(adherenceBucket(74.99)).toBe('50-75');
    expect(adherenceBucket(75)).toBe('75-100');
    expect(adherenceBucket(100)).toBe('75-100');
  });
  test('distribution counts every profile once; null is no data, never 0', () => {
    const d = adherenceDistribution([0, 10, 25, 60, 75, 100, 100, null, null]);
    expect(d.buckets).toEqual({ '0-25': 2, '25-50': 1, '50-75': 1, '75-100': 3 });
    expect(d.no_data).toBe(2);
    expect(adherenceDistribution([])).toEqual({
      buckets: { '0-25': 0, '25-50': 0, '50-75': 0, '75-100': 0 },
      no_data: 0,
    });
  });
});

describe('small-cell suppression', () => {
  test('1 to 4 are masked, 0 and 5 and above are not', () => {
    expect(suppress(0)).toBe(0);
    expect(suppress(1)).toBe('<5');
    expect(suppress(4)).toBe('<5');
    expect(suppress(5)).toBe(5);
    expect(suppress(1000)).toBe(1000);
  });
  test('suppressAll keeps the keys and masks only the small ones', () => {
    expect(suppressAll({ a: 0, b: 3, c: 5, d: 12 })).toEqual({ a: 0, b: '<5', c: 5, d: 12 });
  });
});

let seq = 0;
function move(over: Partial<TransitionReportRow> & { at: Date }): TransitionReportRow {
  seq++;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    profile_id: '11111111-1111-4111-8111-111111111111',
    first_name: 'Asha',
    from_state: 'intake',
    to_state: 'reverse',
    direction: 'forward',
    reason_class: 'physician_confirm',
    actor_role: 'lead',
    override_of_review: false,
    days_in_stage: 2,
    ...over,
  };
}

describe('buildTransitionsReport', () => {
  const range = { from: '2026-10-05', to: '2026-10-25' };
  const rows = [
    move({ at: at('2026-10-06T10:00:00Z'), days_in_stage: 1 }),
    move({
      at: at('2026-10-07T10:00:00Z'),
      from_state: 'reverse',
      to_state: 'restore',
      days_in_stage: 10,
    }),
    move({
      at: at('2026-10-14T10:00:00Z'),
      from_state: 'reverse',
      to_state: 'restore',
      days_in_stage: 20,
    }),
    move({
      at: at('2026-10-14T11:00:00Z'),
      from_state: 'restore',
      to_state: 'optimise',
      direction: 'override_of_review',
      override_of_review: true,
      reason_class: 'review_override',
      days_in_stage: 5,
    }),
    move({
      at: at('2026-10-21T09:00:00Z'),
      from_state: 'optimise',
      to_state: 'reverse',
      direction: 'red_flag_step_back',
      reason_class: 'red_flag_step_back',
      days_in_stage: 8,
    }),
    move({
      at: at('2026-10-21T09:30:00Z'),
      from_state: 'restore',
      to_state: 'reverse',
      direction: 'step_back',
      days_in_stage: 3,
    }),
    // A hold is counted but says nothing about how long a stage lasts.
    move({
      at: at('2026-10-22T09:30:00Z'),
      from_state: 'reverse',
      to_state: 'reverse',
      direction: 'hold',
      days_in_stage: 99,
    }),
    // The entry of the stage is unknown: counted, but not in the median.
    move({ at: at('2026-10-23T09:30:00Z'), days_in_stage: null }),
  ];
  const report = buildTransitionsReport(rows, range, 'week', { limit: 50, offset: 0 });

  test('totals by direction and by stage entered', () => {
    expect(report.totals.transitions).toBe(8);
    expect(report.totals.by_direction).toEqual({
      forward: 4,
      step_back: 1,
      override_of_review: 1,
      red_flag_step_back: 1,
      hold: 1,
    });
    expect(report.totals.by_stage_entered).toEqual({
      intake: 0,
      reverse: 5,
      restore: 2,
      optimise: 1,
    });
  });

  test('weekly periods are dense and add up to the totals', () => {
    expect(report.periods.map((p) => p.period_start)).toEqual([
      '2026-10-05',
      '2026-10-12',
      '2026-10-19',
    ]);
    expect(report.periods.map((p) => p.total)).toEqual([2, 2, 4]);
    expect(report.periods[0]?.by_direction.forward).toBe(2);
    expect(report.periods[1]?.by_direction.override_of_review).toBe(1);
    expect(report.periods[2]?.by_direction).toEqual({
      forward: 1,
      step_back: 1,
      override_of_review: 0,
      red_flag_step_back: 1,
      hold: 1,
    });
    expect(report.periods.reduce((n, p) => n + p.total, 0)).toBe(report.total);
  });

  test('monthly: the same rows in one period', () => {
    const m = buildTransitionsReport(rows, range, 'month', { limit: 50, offset: 0 });
    expect(m.periods).toHaveLength(1);
    expect(m.periods[0]?.period_start).toBe('2026-10-01');
    expect(m.periods[0]?.period_end).toBe('2026-10-31');
    expect(m.periods[0]?.total).toBe(8);
  });

  test('median days in the stage that was left, holds and unknown entries left out', () => {
    expect(report.median_days_in_stage.intake).toEqual({ median_days: 1, transitions: 1 });
    expect(report.median_days_in_stage.reverse).toEqual({ median_days: 15, transitions: 2 });
    expect(report.median_days_in_stage.restore).toEqual({ median_days: 4, transitions: 2 });
    expect(report.median_days_in_stage.optimise).toEqual({ median_days: 8, transitions: 1 });
  });

  test('the list is newest first, shows id and first name only, and pages without gaps', () => {
    expect(report.transitions[0]?.at.toISOString()).toBe('2026-10-23T09:30:00.000Z');
    expect(Object.keys(report.transitions[0]?.profile ?? {}).sort()).toEqual(['first_name', 'id']);
    expect(Object.keys(report.transitions[0] ?? {}).sort()).toEqual([
      'actor_role',
      'at',
      'direction',
      'from_state',
      'id',
      'override_of_review',
      'profile',
      'reason_class',
      'to_state',
    ]);
    const p1 = buildTransitionsReport(rows, range, 'week', { limit: 3, offset: 0 });
    const p2 = buildTransitionsReport(rows, range, 'week', { limit: 3, offset: 3 });
    const p3 = buildTransitionsReport(rows, range, 'week', { limit: 3, offset: 6 });
    expect(p1.total).toBe(8);
    expect([...p1.transitions, ...p2.transitions, ...p3.transitions].map((t) => t.id)).toEqual(
      report.transitions.map((t) => t.id),
    );
  });

  test('equal instants are ordered by id, so a page boundary is stable', () => {
    const t = at('2026-10-10T10:00:00Z');
    const a = move({ at: t });
    const b = move({ at: t });
    const forward = buildTransitionsReport([a, b], range, 'week', { limit: 50, offset: 0 });
    const reversed = buildTransitionsReport([b, a], range, 'week', { limit: 50, offset: 0 });
    expect(forward.transitions.map((x) => x.id)).toEqual(reversed.transitions.map((x) => x.id));
  });

  test('nothing in range: zeros, a dense series, null medians', () => {
    const empty = buildTransitionsReport([], range, 'week', { limit: 50, offset: 0 });
    expect(empty.total).toBe(0);
    expect(empty.periods).toHaveLength(3);
    expect(empty.totals.by_direction).toEqual({
      forward: 0,
      step_back: 0,
      override_of_review: 0,
      red_flag_step_back: 0,
      hold: 0,
    });
    expect(empty.median_days_in_stage.reverse).toEqual({ median_days: null, transitions: 0 });
    expect(empty.transitions).toEqual([]);
  });
});

function profile(over: Partial<AdherenceReportProfile>): AdherenceReportProfile {
  return {
    profile_id: '00000000-0000-4000-8000-000000000001',
    first_name: 'Asha',
    is_lead: true,
    stage: 'reverse',
    adherence_pct: 50,
    check_in_count: 3,
    check_in_streak_days: 1,
    last_check_in_date: '2026-10-20',
    overdue: false,
    tasks: { total: 2, completed: 1, expected_total: 10, done_total: 5 },
    ...over,
  };
}

describe('adherence report', () => {
  const rows = [
    profile({ profile_id: '00000000-0000-4000-8000-00000000000c', adherence_pct: 90 }),
    profile({ profile_id: '00000000-0000-4000-8000-00000000000b', adherence_pct: null }),
    profile({
      profile_id: '00000000-0000-4000-8000-00000000000a',
      adherence_pct: 10,
      overdue: true,
    }),
    profile({ profile_id: '00000000-0000-4000-8000-00000000000d', adherence_pct: 10 }),
    profile({ profile_id: '00000000-0000-4000-8000-00000000000e', adherence_pct: 0 }),
  ];

  test('worst first: lowest percentage, a tie by profile id, no data last', () => {
    const sorted = sortWorstFirst(rows).map((r) => r.profile_id.slice(-1));
    expect(sorted).toEqual(['e', 'a', 'd', 'c', 'b']);
    // The input is not reordered.
    expect(rows[0]?.profile_id.slice(-1)).toBe('c');
  });

  test('0 percent is data, not "no data"', () => {
    const cohort = buildAdherenceCohort(rows);
    expect(cohort.with_data).toBe(4);
    expect(cohort.no_data).toBe(1);
    expect(cohort.distribution['0-25']).toBe(3);
  });

  test('cohort: mean, median, distribution, overdue', () => {
    const cohort = buildAdherenceCohort(rows);
    expect(cohort).toEqual({
      profiles: 5,
      with_data: 4,
      no_data: 1,
      mean_pct: 27.5,
      median_pct: 10,
      distribution: { '0-25': 3, '25-50': 0, '50-75': 0, '75-100': 1 },
      overdue: 1,
    });
  });

  test('an empty cohort has zeros and null statistics, not an error', () => {
    expect(buildAdherenceCohort([])).toEqual({
      profiles: 0,
      with_data: 0,
      no_data: 0,
      mean_pct: null,
      median_pct: null,
      distribution: { '0-25': 0, '25-50': 0, '50-75': 0, '75-100': 0 },
      overdue: 0,
    });
  });
});
