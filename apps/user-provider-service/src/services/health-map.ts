/**
 * RRO Health Map maths (V-W13-5). Pure on purpose: no database, no clock, no network, so the
 * definitions below can be unit-tested with hand-written lists (test/health-map.test.ts) and the
 * route, the dashboard (V-W13-1) and the docs all get the same answer.
 *
 * DEFINITIONS (decided for the build, listed as gap rows G97 and after in plan/rro/week-10-gaps.md)
 *  - 90 Days column: the NEWEST classification of the domain whose `created_at` is at or before
 *    `now - 90 days`. Not the one "closest to" 90 days: a classification made 120 days ago and
 *    one made 60 days ago are both valid history, and only the first has been "90 days ago".
 *    No such classification: `not_enough_history`. If the list we were given is a full page and
 *    none of it is old enough, the older ones may simply not have been fetched: `history_truncated`
 *    rather than a wrong claim of "not enough history".
 *  - A classification that does not mention the domain (an older config) is skipped for it.
 *  - A task belongs to a domain when its `item_key` starts with `<domain>_` (the convention of the
 *    drafter's templates); anything else belongs to no domain.
 *  - A task is "pending" when the current period of its frequency has fewer completions than the
 *    target: daily = today, weekly = the last 7 days, anything else (custom, monthly) = the last
 *    28 days. The same `computeAdherence` the adherence route uses does the counting.
 */
import {
  HEALTH_MAP_NINETY_DAYS,
  type NinetyDayReason,
  RRO_DOMAINS,
  type RroDomain,
  type RroDomainEvidence,
  type RroDomainStatus,
} from '@longeny/types';
import {
  type AdherenceCheckIn,
  type AdherenceTask,
  computeAdherence,
  dayNumber,
  toDateString,
} from './adherence.js';

const DAY_MS = 86_400_000;

/** One classification as the health map reads it: the slim list ai-content serves. */
export interface HistoryClassification {
  id: string;
  /** ISO instant. */
  created_at: string;
  domains: Partial<Record<RroDomain, { score: number | null; status: RroDomainStatus }>>;
}

export interface NinetyDayCell {
  status: RroDomainStatus | null;
  score: number | null;
  at: string | null;
  classification_id: string | null;
  /** Null when there is a value. */
  reason: NinetyDayReason | null;
}

/**
 * The 90 Days cell of one domain. `history` is newest first (as ai-content serves it);
 * `pageSize` is the limit it was asked for, so a full page can be told from a complete history.
 */
export function pickNinetyDay(
  history: readonly HistoryClassification[],
  domain: RroDomain,
  now: Date,
  pageSize: number,
): NinetyDayCell {
  const cutoff = now.getTime() - HEALTH_MAP_NINETY_DAYS * DAY_MS;
  // Sort here as well: the contract says newest first, but a wrong answer is worse than a sort.
  const ordered = [...history].sort(
    (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || (a.id < b.id ? 1 : -1),
  );
  for (const c of ordered) {
    if (Date.parse(c.created_at) > cutoff) continue;
    const d = c.domains[domain];
    if (!d) continue;
    return {
      status: d.status,
      score: d.score,
      at: new Date(c.created_at).toISOString(),
      classification_id: c.id,
      reason: null,
    };
  }
  const truncated = history.length >= pageSize;
  return {
    status: null,
    score: null,
    at: null,
    classification_id: null,
    reason: truncated ? 'history_truncated' : 'not_enough_history',
  };
}

/** The domain a task is about, by the `<domain>_` prefix of its item key; null when it has none. */
export function domainOfItemKey(itemKey: string): RroDomain | null {
  return RRO_DOMAINS.find((d) => itemKey.startsWith(`${d}_`)) ?? null;
}

export interface PendingTask extends AdherenceTask {
  done: number;
  expected: number;
}

/** Days in the window a frequency is judged over. */
function windowDays(frequency: string): number {
  if (frequency === 'daily') return 1;
  if (frequency === 'weekly') return 7;
  return 28;
}

/** Active tasks whose current period is not yet complete, in item_key order. */
export function pendingTasks(
  tasks: readonly AdherenceTask[],
  checkIns: readonly AdherenceCheckIn[],
  today: string,
): PendingTask[] {
  const out: PendingTask[] = [];
  for (const days of [1, 7, 28]) {
    const group = tasks.filter((t) => windowDays(t.frequency) === days);
    if (group.length === 0) continue;
    const from = toDateString(dayNumber(today) - (days - 1));
    const result = computeAdherence(group, [...checkIns], from, today);
    for (const item of result.items) {
      if (item.done < item.expected) {
        out.push({
          item_key: item.item_key,
          label: item.label,
          frequency: item.frequency,
          target_count: item.target_count,
          done: item.done,
          expected: item.expected,
        });
      }
    }
  }
  return out.sort((a, b) => a.item_key.localeCompare(b.item_key));
}

// ── Owner wording ────────────────────────────────────────────────────────────

const STATUS_SENTENCE: Record<RroDomainStatus, (label: string) => string> = {
  reverse: (l) => `${l} needs active attention right now.`,
  restore: (l) => `${l} has some lasting impairment that your care team is helping you rebuild.`,
  optimise: (l) => `${l} is in good shape; the focus is keeping it that way.`,
  acute: (l) => `${l} needs urgent attention and your care team is reviewing it as a priority.`,
  insufficient_data: (l) => `There is not enough information yet to place ${l}.`,
};

const INPUT_PHRASE: Record<string, string> = {
  A: 'your health conditions and test results',
  B: 'the symptoms you reported',
  C: 'how your body is working, such as strength and movement',
  D: 'your daily habits and recovery',
};
const LAYER_PHRASE = 'the medicines and conditions you are managing';

/**
 * A plain-language reason for the owner. It is built from the KIND of evidence that decided the
 * score (input A to D, or the medication layer), never from the evidence text: that text can quote
 * a symptom, a keyword that matched or a marker, and is the care team's.
 */
export function ownerWhy(
  label: string,
  status: RroDomainStatus,
  score: number | null,
  basis: readonly Pick<RroDomainEvidence, 'kind' | 'input' | 'score'>[],
): string {
  const sentence = STATUS_SENTENCE[status](label);
  if (status === 'insufficient_data' || score === null) return sentence;
  const deciding = basis.filter((e) => e.score !== null && e.score === score);
  const phrases: string[] = [];
  for (const e of deciding) {
    const p = e.kind === 'layer' ? LAYER_PHRASE : e.input ? INPUT_PHRASE[e.input] : undefined;
    if (p && !phrases.includes(p)) phrases.push(p);
  }
  if (phrases.length === 0) return sentence;
  const list =
    phrases.length === 1
      ? (phrases[0] as string)
      : `${phrases.slice(0, -1).join(', ')} and ${phrases[phrases.length - 1]}`;
  return `${sentence} This is based on ${list}.`;
}

/** Awaiting the physician: there is a status to confirm and the confirmed one differs or is missing. */
export function awaitingConfirmation(
  currentStatus: RroDomainStatus | null,
  confirmedStatus: RroDomainStatus | null,
): boolean {
  if (currentStatus === null || currentStatus === 'insufficient_data') return false;
  return confirmedStatus !== currentStatus;
}

/**
 * When the observation period ends for the next formal review: the later of the last confirmed
 * stage change and the last outcome review, else the moment the baseline was first fixed (the same
 * reference the reassessment scan uses). Null when there is nothing to count from.
 */
export function nextReviewDue(
  marks: {
    lastStageChange: Date | null;
    lastOutcomeReview: Date | null;
    firstBaseline: Date | null;
  },
  observationPeriodDays: number | null,
): { due_at: string | null; counted_from: 'stage_change' | 'outcome_review' | 'baseline' | null } {
  if (observationPeriodDays === null) return { due_at: null, counted_from: null };
  const { lastStageChange: s, lastOutcomeReview: r, firstBaseline: b } = marks;
  let start: Date | null = null;
  let from: 'stage_change' | 'outcome_review' | 'baseline' | null = null;
  if (s || r) {
    if (s && (!r || s.getTime() >= r.getTime())) {
      start = s;
      from = 'stage_change';
    } else {
      start = r;
      from = 'outcome_review';
    }
  } else if (b) {
    start = b;
    from = 'baseline';
  }
  if (!start) return { due_at: null, counted_from: null };
  return {
    due_at: new Date(start.getTime() + observationPeriodDays * DAY_MS).toISOString(),
    counted_from: from,
  };
}

// ── Owner view of the current status (G106) ──────────────────────────────────

export type OwnerCurrentState =
  | 'confirmed'
  | 'awaiting_clinician_review'
  | 'no_data'
  | 'unavailable';

/**
 * What the account holder sees as a domain's current status. Only the physician-confirmed status
 * is shown: an AI classification the lead has not confirmed is "awaiting the clinician's review"
 * with no status and no score (G106).
 */
export function ownerCurrentState(input: {
  stateReadable: boolean;
  classificationReadable: boolean;
  confirmedStatus: RroDomainStatus | null;
  awaiting: boolean;
}): OwnerCurrentState {
  if (!input.stateReadable) return 'unavailable';
  if (input.awaiting) return 'awaiting_clinician_review';
  if (input.confirmedStatus) return 'confirmed';
  return input.classificationReadable ? 'no_data' : 'unavailable';
}

/**
 * The owner's one-line reason. Built from the CONFIRMED status only; the evidence kinds are used
 * only when the latest classification says the same thing the physician confirmed.
 */
export function ownerSummary(input: {
  label: string;
  state: OwnerCurrentState;
  confirmed: { status: RroDomainStatus; score: number | null } | null;
  classification: {
    status: RroDomainStatus;
    score: number | null;
    basis: readonly Pick<RroDomainEvidence, 'kind' | 'input' | 'score'>[];
  } | null;
}): string | null {
  const { label, state, confirmed, classification } = input;
  if (confirmed) {
    const same =
      classification && classification.status === confirmed.status ? classification.basis : [];
    return ownerWhy(label, confirmed.status, confirmed.score, same);
  }
  if (state === 'awaiting_clinician_review') {
    return `Your care team is reviewing the results for ${label} and will confirm where it stands.`;
  }
  if (state === 'no_data') return ownerWhy(label, 'insufficient_data', null, []);
  return null;
}
