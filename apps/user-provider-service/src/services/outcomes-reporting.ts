import { BadRequestError } from '@longeny/errors';
import {
  ADHERENCE_BUCKETS,
  ADHERENCE_BUCKET_EDGES,
  type AdherenceBucket,
  REPORT_DEFAULT_RANGE_DAYS,
  REPORT_MAX_RANGE_DAYS,
  RRO_STATES,
  type ReportGranularity,
  SMALL_CELL_MASK,
  SMALL_CELL_THRESHOLD,
  TRANSITION_DIRECTIONS,
  type TransitionDirection,
} from '@longeny/types';
import { dayNumber, toDateString } from './adherence.js';
import { utcDay } from './provider-queue.js';

/**
 * Outcomes and reporting maths (V-W13-2). Pure on purpose: no database, no clock, no config, so the
 * definitions are stated once, here, and unit-tested with hand-written rows. The services feed it
 * the rows of a fixed number of set-based queries.
 *
 * DEFINITIONS (proposed; G123 to G133 in plan/rro/week-10-gaps.md):
 *  - range: UTC calendar dates, both ends inclusive. A transition is in range when its instant is
 *    on or after `from` 00:00:00Z and before the day after `to`. Default: the last 90 days ending
 *    today. At most 366 days. A lone `to` counts back 90 days from it; a lone `from` runs to today.
 *  - period: a week starts on Monday (ISO), a month on the 1st, both UTC. The series is dense:
 *    every period that touches the range is present, with zeros.
 *  - median: the middle value, or the mean of the two middle ones; null when there is nothing.
 *  - adherence bucket: [0,25) [25,50) [50,75) [75,100]; a profile with no adherence is `no data`,
 *    never 0.
 *  - suppression (admin only): a count of 1..4 is the string '<5'; 0 stays 0; no total is
 *    published next to a breakdown, so one masked cell cannot be recovered by subtraction.
 */

const DAY_MS = 86_400_000;

export interface ReportRange {
  from: string;
  to: string;
  days: number;
  /** Inclusive start instant (from 00:00:00Z). */
  start: Date;
  /** Exclusive end instant (the day after `to` at 00:00:00Z). */
  end: Date;
}

/** Fill in the defaults and judge the range. Throws 400 INVALID_RANGE. */
export function resolveReportRange(
  input: { from?: string | undefined; to?: string | undefined },
  now: Date,
): ReportRange {
  const today = utcDay(now);
  const to = input.to ?? today;
  const from = input.from ?? toDateString(dayNumber(to) - (REPORT_DEFAULT_RANGE_DAYS - 1));
  if (from > to) throw new BadRequestError('from must not be after to', 'INVALID_RANGE');
  const days = dayNumber(to) - dayNumber(from) + 1;
  if (days > REPORT_MAX_RANGE_DAYS) {
    throw new BadRequestError(
      `The range is ${days} days; the longest allowed is ${REPORT_MAX_RANGE_DAYS}`,
      'INVALID_RANGE',
    );
  }
  return {
    from,
    to,
    days,
    start: new Date(`${from}T00:00:00Z`),
    end: new Date((dayNumber(to) + 1) * DAY_MS),
  };
}

/** First day (YYYY-MM-DD) of the week (Monday) or month holding `date`. */
export function periodStart(date: string, granularity: ReportGranularity): string {
  const d = dayNumber(date);
  if (granularity === 'week') return toDateString(d - ((d + 3) % 7));
  return `${date.slice(0, 7)}-01`;
}

/** Last day of the period that starts on `start`. */
export function periodEnd(start: string, granularity: ReportGranularity): string {
  if (granularity === 'week') return toDateString(dayNumber(start) + 6);
  const y = Number(start.slice(0, 4));
  const m = Number(start.slice(5, 7));
  return toDateString(Math.floor(Date.UTC(y, m, 1) / DAY_MS) - 1);
}

/** Every period start that touches `from`..`to`, oldest first. */
export function periodSeries(from: string, to: string, granularity: ReportGranularity): string[] {
  const out: string[] = [];
  let cursor = periodStart(from, granularity);
  const last = periodStart(to, granularity);
  while (cursor <= last) {
    out.push(cursor);
    cursor = toDateString(dayNumber(periodEnd(cursor, granularity)) + 1);
  }
  return out;
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value =
    sorted.length % 2 === 1
      ? (sorted[mid] as number)
      : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
  return Math.round(value * 100) / 100;
}

export function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 100) / 100;
}

/** The bucket of a percentage (0-100). */
export function adherenceBucket(pct: number): AdherenceBucket {
  const index = ADHERENCE_BUCKET_EDGES.filter((edge) => pct >= edge).length;
  return ADHERENCE_BUCKETS[index] as AdherenceBucket;
}

export interface AdherenceDistribution {
  buckets: Record<AdherenceBucket, number>;
  no_data: number;
}

/** Counts per bucket over a cohort; `null` is a profile with no adherence. */
export function adherenceDistribution(pcts: Array<number | null>): AdherenceDistribution {
  const buckets = Object.fromEntries(ADHERENCE_BUCKETS.map((b) => [b, 0])) as Record<
    AdherenceBucket,
    number
  >;
  let noData = 0;
  for (const pct of pcts) {
    if (pct === null) noData++;
    else buckets[adherenceBucket(pct)]++;
  }
  return { buckets, no_data: noData };
}

/** A count for the admin report: 1..4 become '<5'. */
export function suppress(count: number): number | typeof SMALL_CELL_MASK {
  return count > 0 && count < SMALL_CELL_THRESHOLD ? SMALL_CELL_MASK : count;
}

export function suppressAll<K extends string>(
  counts: Record<K, number>,
): Record<K, number | typeof SMALL_CELL_MASK> {
  return Object.fromEntries(
    Object.entries<number>(counts).map(([k, v]) => [k, suppress(v)]),
  ) as Record<K, number | typeof SMALL_CELL_MASK>;
}

const zeroed = <T extends string>(keys: readonly T[]) =>
  Object.fromEntries(keys.map((k) => [k, 0])) as Record<T, number>;

export const emptyDirections = () => zeroed(TRANSITION_DIRECTIONS);
export const emptyStages = () => zeroed(RRO_STATES);

// ── Provider transitions report ──

/** One transition of a provider's profile, as the query returns it (direction already classified). */
export interface TransitionReportRow {
  id: string;
  profile_id: string;
  first_name: string;
  from_state: (typeof RRO_STATES)[number];
  to_state: (typeof RRO_STATES)[number];
  direction: TransitionDirection;
  at: Date;
  reason_class: string;
  actor_role: string;
  override_of_review: boolean;
  /** Days between entering `from_state` and this transition; null when the entry is unknown. */
  days_in_stage: number | null;
}

export function buildTransitionsReport(
  rows: TransitionReportRow[],
  range: Pick<ReportRange, 'from' | 'to'>,
  granularity: ReportGranularity,
  page: { limit: number; offset: number },
) {
  const newestFirst = [...rows].sort(
    (a, b) => b.at.getTime() - a.at.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
  );

  const periods = new Map(
    periodSeries(range.from, range.to, granularity).map((start) => [
      start,
      {
        period_start: start,
        period_end: periodEnd(start, granularity),
        total: 0,
        by_direction: emptyDirections(),
        by_stage_entered: emptyStages(),
      },
    ]),
  );
  const totals = emptyDirections();
  const stagesEntered = emptyStages();
  const daysByStage = new Map<string, number[]>(RRO_STATES.map((s) => [s, []]));

  for (const row of rows) {
    const bucket = periods.get(periodStart(row.at.toISOString().slice(0, 10), granularity));
    if (bucket) {
      bucket.total++;
      bucket.by_direction[row.direction]++;
      bucket.by_stage_entered[row.to_state]++;
    }
    totals[row.direction]++;
    stagesEntered[row.to_state]++;
    if (row.direction !== 'hold' && row.days_in_stage !== null) {
      daysByStage.get(row.from_state)?.push(row.days_in_stage);
    }
  }

  return {
    totals: { transitions: rows.length, by_direction: totals, by_stage_entered: stagesEntered },
    periods: [...periods.values()],
    median_days_in_stage: Object.fromEntries(
      RRO_STATES.map((s) => {
        const values = daysByStage.get(s) ?? [];
        return [s, { median_days: median(values), transitions: values.length }];
      }),
    ) as Record<(typeof RRO_STATES)[number], { median_days: number | null; transitions: number }>,
    transitions: newestFirst.slice(page.offset, page.offset + page.limit).map((r) => ({
      id: r.id,
      profile: { id: r.profile_id, first_name: r.first_name },
      from_state: r.from_state,
      to_state: r.to_state,
      direction: r.direction,
      at: r.at,
      reason_class: r.reason_class,
      actor_role: r.actor_role,
      override_of_review: r.override_of_review,
    })),
    total: rows.length,
  };
}

// ── Provider adherence report ──

export interface AdherenceReportProfile {
  profile_id: string;
  first_name: string;
  is_lead: boolean;
  stage: string | null;
  adherence_pct: number | null;
  check_in_count: number;
  check_in_streak_days: number;
  last_check_in_date: string | null;
  overdue: boolean;
  tasks: { total: number; completed: number; expected_total: number; done_total: number };
}

/** Worst first: lowest adherence, then no data last, then profile id so the order is total. */
export function sortWorstFirst(rows: AdherenceReportProfile[]): AdherenceReportProfile[] {
  return [...rows].sort((a, b) => {
    if (a.adherence_pct === null && b.adherence_pct !== null) return 1;
    if (a.adherence_pct !== null && b.adherence_pct === null) return -1;
    if (a.adherence_pct !== null && b.adherence_pct !== null && a.adherence_pct !== b.adherence_pct)
      return a.adherence_pct - b.adherence_pct;
    return a.profile_id < b.profile_id ? -1 : a.profile_id > b.profile_id ? 1 : 0;
  });
}

export function buildAdherenceCohort(rows: AdherenceReportProfile[]) {
  const pcts = rows.map((r) => r.adherence_pct);
  const measured = pcts.filter((p): p is number => p !== null);
  const dist = adherenceDistribution(pcts);
  return {
    profiles: rows.length,
    with_data: measured.length,
    no_data: dist.no_data,
    mean_pct: mean(measured),
    median_pct: median(measured),
    distribution: dist.buckets,
    overdue: rows.filter((r) => r.overdue).length,
  };
}
