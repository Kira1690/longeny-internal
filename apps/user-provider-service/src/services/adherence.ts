/**
 * Adherence maths. Pure on purpose: no database, no clock, no config, so the
 * definition can be unit-tested on its own and the route, the outcomes job and
 * the Week 13 report all get the same answer.
 *
 * DEFINITION (proposed, confirmed by VG-W11-1):
 *  - The tasks are the ACTIVE tasks of the profile's care plan, as they stand
 *    when the question is asked. A line from a superseded version is no longer
 *    asked about, so it does not count, and neither do its check-in entries.
 *  - The window is `from`..`to` inclusive, D days. It is not trimmed to the date
 *    the plan began: a check-in may be dated up to 14 days back, and a clinician
 *    reading a fresh plan over the default 28 days sees a low number honestly
 *    (the check-in count beside it says how little data there is).
 *  - expected, per task:
 *      daily   -> target_count x D
 *      weekly  -> target_count x ceil(D / 7)
 *      custom  -> target_count (a total for the window, which is how a clinician
 *                 writes "6 sessions" without saying how often)
 *      monthly -> target_count (a total for the window; not yet an allowed value
 *                 of the care plan schema, handled so adding it needs no change)
 *    Any other frequency is left out of the maths and reported in `excluded`.
 *  - done = sum of `done_count` for that item over the window, capped at
 *    expected (doing more than asked never hides a missed item).
 *  - per item: done / expected. Overall: sum(done) / sum(expected).
 *  - Overall is null when nothing was expected. A profile with no plan has no
 *    adherence; showing 0 percent would read as failure.
 */

export interface AdherenceTask {
  item_key: string;
  label: string;
  frequency: string;
  target_count: number;
}

export interface AdherenceCheckIn {
  /** YYYY-MM-DD */
  check_in_date: string;
  entries: Array<{ item_key: string; done_count: number }>;
}

export interface AdherenceItem {
  item_key: string;
  label: string;
  frequency: string;
  target_count: number;
  expected: number;
  done: number;
  /** 0-100, two decimals; null when expected is 0. */
  pct: number | null;
}

export interface AdherenceResult {
  from: string;
  to: string;
  days: number;
  check_in_count: number;
  overall_pct: number | null;
  expected_total: number;
  done_total: number;
  items: AdherenceItem[];
  excluded: Array<{ item_key: string; reason: string }>;
}

const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Whole days since the epoch for a YYYY-MM-DD date (UTC, so no DST). */
export function dayNumber(date: string): number {
  if (!DATE_RE.test(date)) throw new Error(`not a YYYY-MM-DD date: ${date}`);
  const ms = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(ms)) throw new Error(`not a calendar date: ${date}`);
  return Math.floor(ms / DAY_MS);
}

export function toDateString(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/** The frequencies the maths understands. */
export const ADHERENCE_FREQUENCIES = ['daily', 'weekly', 'monthly', 'custom'] as const;

export function expectedFor(frequency: string, targetCount: number, days: number): number | null {
  switch (frequency) {
    case 'daily':
      return targetCount * days;
    case 'weekly':
      return targetCount * Math.ceil(days / 7);
    case 'monthly':
    case 'custom':
      return targetCount;
    default:
      return null;
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function computeAdherence(
  tasks: AdherenceTask[],
  checkIns: AdherenceCheckIn[],
  from: string,
  to: string,
): AdherenceResult {
  const fromDay = dayNumber(from);
  const toDay = dayNumber(to);
  if (toDay < fromDay) throw new Error('from must not be after to');
  const days = toDay - fromDay + 1;

  const inWindow = checkIns.filter((c) => {
    const d = dayNumber(c.check_in_date);
    return d >= fromDay && d <= toDay;
  });

  const items: AdherenceItem[] = [];
  const excluded: AdherenceResult['excluded'] = [];

  for (const task of [...tasks].sort((a, b) => a.item_key.localeCompare(b.item_key))) {
    const expected = expectedFor(task.frequency, task.target_count, days);
    if (expected === null) {
      excluded.push({ item_key: task.item_key, reason: `unknown frequency '${task.frequency}'` });
      continue;
    }
    let done = 0;
    for (const c of inWindow) {
      for (const e of c.entries) if (e.item_key === task.item_key) done += e.done_count;
    }
    done = Math.min(done, expected);
    items.push({
      item_key: task.item_key,
      label: task.label,
      frequency: task.frequency,
      target_count: task.target_count,
      expected,
      done,
      pct: expected > 0 ? round2((done / expected) * 100) : null,
    });
  }

  const expectedTotal = items.reduce((n, i) => n + i.expected, 0);
  const doneTotal = items.reduce((n, i) => n + i.done, 0);
  return {
    from,
    to,
    days,
    check_in_count: inWindow.length,
    overall_pct: expectedTotal > 0 ? round2((doneTotal / expectedTotal) * 100) : null,
    expected_total: expectedTotal,
    done_total: doneTotal,
    items,
    excluded,
  };
}
