/**
 * Pure rules of the user dashboard (V-W13-1): where each task stands today, the check-in streak,
 * the review-pending flag, and the one-line status of a profile. No database, no clock.
 */
import { DASHBOARD_STAGE_TEXT, type RroState, type TaskBucket } from '@longeny/types';
import {
  type AdherenceCheckIn,
  type AdherenceTask,
  computeAdherence,
  dayNumber,
  toDateString,
} from './adherence.js';

/** Days in the period a task's frequency is judged over (daily 1, weekly 7, monthly/custom 28). */
export function periodDays(frequency: string): number {
  if (frequency === 'daily') return 1;
  if (frequency === 'weekly') return 7;
  return 28;
}

/** How far back check-ins must be read to classify tasks: the previous 28-day period ends 28 days
 *  before today and starts 27 days earlier. */
export const TASK_LOOKBACK_DAYS = 56;

export interface DashTaskInput extends AdherenceTask {
  /** The day (YYYY-MM-DD, UTC) the task became active. */
  active_from_day: string;
}

export interface DashTask {
  item_key: string;
  label: string;
  frequency: string;
  target_count: number;
  /** Completions in the CURRENT period, capped at the target. */
  done: number;
  expected: number;
  bucket: TaskBucket;
}

const BUCKET_ORDER: Record<TaskBucket, number> = { overdue: 0, due_today: 1, upcoming: 2, done: 3 };

/**
 * Where each active task stands today.
 *  - `overdue`: the task was active for the whole PREVIOUS period of its frequency (yesterday for
 *    daily, the 7 days before this one for weekly, the 28 before for the others) and that period
 *    closed below its target.
 *  - `due_today`: a daily task still short of its target today.
 *  - `upcoming`: a weekly/monthly/custom task whose current period is still short of its target.
 *  - `done`: the current period is complete.
 * Tasks with a frequency the adherence maths does not know are left out.
 */
export function classifyTasks(
  tasks: readonly DashTaskInput[],
  checkIns: readonly AdherenceCheckIn[],
  today: string,
): DashTask[] {
  const out: DashTask[] = [];
  for (const days of [1, 7, 28]) {
    const group = tasks.filter((t) => periodDays(t.frequency) === days);
    if (group.length === 0) continue;
    const curFrom = toDateString(dayNumber(today) - (days - 1));
    const current = computeAdherence([...group], [...checkIns], curFrom, today);
    const prevEnd = toDateString(dayNumber(today) - days);
    const prevFrom = toDateString(dayNumber(prevEnd) - (days - 1));
    const wholePrevious = group.filter((t) => t.active_from_day <= prevFrom);
    const previous =
      wholePrevious.length > 0
        ? computeAdherence([...wholePrevious], [...checkIns], prevFrom, prevEnd)
        : null;
    const missed = new Set(
      (previous?.items ?? []).filter((i) => i.done < i.expected).map((i) => i.item_key),
    );
    for (const item of current.items) {
      const pending = item.done < item.expected;
      const bucket: TaskBucket = missed.has(item.item_key)
        ? 'overdue'
        : pending
          ? days === 1
            ? 'due_today'
            : 'upcoming'
          : 'done';
      out.push({
        item_key: item.item_key,
        label: item.label,
        frequency: item.frequency,
        target_count: item.target_count,
        done: item.done,
        expected: item.expected,
        bucket,
      });
    }
  }
  return out.sort(
    (a, b) =>
      BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket] || a.item_key.localeCompare(b.item_key),
  );
}

export interface TaskCounts {
  overdue: number;
  due_today: number;
  upcoming: number;
  done: number;
  total: number;
}

export function countTasks(tasks: readonly DashTask[]): TaskCounts {
  const c: TaskCounts = { overdue: 0, due_today: 0, upcoming: 0, done: 0, total: tasks.length };
  for (const t of tasks) c[t.bucket]++;
  return c;
}

/** The task to show first: the first one that is not done, in bucket order. */
export function nextTasks(tasks: readonly DashTask[], limit: number): DashTask[] {
  return tasks.filter((t) => t.bucket !== 'done').slice(0, limit);
}

/**
 * Consecutive calendar days with a check-in, counted back from today. A streak is still alive on
 * the day after the last check-in (today's has not been made yet), so it is counted from yesterday
 * when there is none today; with neither it is 0.
 */
export function checkInStreak(dates: readonly string[], today: string): number {
  const set = new Set(dates);
  let day = dayNumber(today);
  if (!set.has(toDateString(day))) day -= 1;
  let n = 0;
  while (set.has(toDateString(day))) {
    n++;
    day -= 1;
  }
  return n;
}

/**
 * Whether the account holder is told "a review is pending": the care team must look at the profile
 * (an open red flag forces review) or a stage suggestion waits for the lead's confirmation. A
 * boolean only: the owner is never told which or why.
 */
export function reviewPending(state: {
  review_required: boolean;
  suggested_state: string | null;
  current_state: string;
}): boolean {
  return (
    state.review_required ||
    (state.suggested_state !== null && state.suggested_state !== state.current_state)
  );
}

export function stageText(state: RroState | null) {
  if (!state) return { key: null, label: null, description: null };
  const t = DASHBOARD_STAGE_TEXT[state];
  return { key: state, label: t.label, description: t.description };
}

/** The date a check-in is next due: the last one (else the day the first task started) plus the interval. */
export function nextCheckInDue(
  lastDate: string | null,
  tasksSinceDay: string | null,
  afterDays: number,
): string | null {
  const base = lastDate ?? tasksSinceDay;
  return base ? toDateString(dayNumber(base) + afterDays) : null;
}

// ── Readings highlights ──

export interface HighlightMarker {
  id: string;
  report_id: string;
  marker_code: string | null;
  marker_name: string | null;
  panel: string | null;
  value: number;
  unit: string | null;
  measured_at: string | null;
  created_at: string;
  provisional: boolean;
  benchmark: {
    tier: string | null;
    optimal_band?: unknown;
    distance_to_optimal?: unknown;
  } | null;
}

/**
 * The newest readings the account holder should look at: CONFIRMED by a clinician (a value read
 * from a report is a proposal until then and is never a fact on the home screen) and placed by a
 * tier other than `optimal`. Newest measurement first.
 */
export function pickHighlights(
  panels: ReadonlyArray<{ markers: readonly HighlightMarker[] }>,
  limit: number,
) {
  const all = panels.flatMap((p) => p.markers);
  const time = (m: HighlightMarker) => Date.parse(m.measured_at ?? m.created_at) || 0;
  return all
    .filter((m) => m.provisional === false && m.benchmark?.tier && m.benchmark.tier !== 'optimal')
    .sort(
      (a, b) =>
        time(b) - time(a) ||
        Date.parse(b.created_at) - Date.parse(a.created_at) ||
        (a.marker_code ?? '').localeCompare(b.marker_code ?? ''),
    )
    .slice(0, limit)
    .map((m) => ({
      reading_id: m.id,
      report_id: m.report_id,
      marker_code: m.marker_code,
      marker_name: m.marker_name,
      panel: m.panel,
      value: m.value,
      unit: m.unit,
      measured_at: m.measured_at,
      tier: m.benchmark?.tier ?? null,
      optimal_band: m.benchmark?.optimal_band ?? null,
      distance_to_optimal: m.benchmark?.distance_to_optimal ?? null,
    }));
}
