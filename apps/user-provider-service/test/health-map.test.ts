/**
 * Pure logic of V-W13-5 (the RRO Health Map): the 90-day picker, the task-to-domain mapping, the
 * pending-task judgement, the owner's plain-language reason, the awaiting-confirmation flag, the
 * next-review date and the goal request schema. No database, no clock: every list is written by hand.
 * The 90-day cell cannot be driven end to end (a classification cannot be made 90 days old through
 * the API and there is no clock on a public route), so its whole rule is proved here.
 */
import { describe, expect, test } from 'bun:test';
import { HEALTH_MAP_HISTORY_LIMIT, RRO_DOMAINS } from '@longeny/types';
import { healthMapDomainSchema, healthMapGoalSchema } from '@longeny/validators';
import {
  type HistoryClassification,
  awaitingConfirmation,
  domainOfItemKey,
  nextReviewDue,
  ownerCurrentState,
  ownerSummary,
  ownerWhy,
  pendingTasks,
  pickNinetyDay,
} from '../src/services/health-map.js';

const NOW = new Date('2026-11-20T12:00:00.000Z');
const daysAgo = (n: number, extraMs = 0) =>
  new Date(NOW.getTime() - n * 86_400_000 - extraMs).toISOString();
const cls = (
  id: string,
  created_at: string,
  metabolic:
    | [number | null, 'reverse' | 'restore' | 'optimise' | 'acute' | 'insufficient_data']
    | null,
): HistoryClassification => ({
  id,
  created_at,
  domains: metabolic ? { metabolic: { score: metabolic[0], status: metabolic[1] } } : {},
});

describe('pickNinetyDay', () => {
  test('empty history: not_enough_history, every field null', () => {
    expect(pickNinetyDay([], 'metabolic', NOW, 50)).toEqual({
      status: null,
      score: null,
      at: null,
      classification_id: null,
      reason: 'not_enough_history',
    });
  });

  test('only recent classifications: not_enough_history', () => {
    const h = [cls('a', daysAgo(1), [3, 'reverse']), cls('b', daysAgo(60), [3, 'reverse'])];
    expect(pickNinetyDay(h, 'metabolic', NOW, 50).reason).toBe('not_enough_history');
  });

  test('picks the NEWEST classification at or before now - 90 days, not the closest', () => {
    const h = [
      cls('new', daysAgo(10), [1, 'optimise']),
      cls('a95', daysAgo(95), [2, 'restore']),
      cls('a120', daysAgo(120), [3, 'reverse']),
      cls('a200', daysAgo(200), [3, 'reverse']),
    ];
    const cell = pickNinetyDay(h, 'metabolic', NOW, 50);
    expect(cell.classification_id).toBe('a95');
    expect(cell.status).toBe('restore');
    expect(cell.score).toBe(2);
    expect(cell.at).toBe(daysAgo(95));
    expect(cell.reason).toBeNull();
  });

  test('exactly 90 days old counts (<=); one millisecond younger does not', () => {
    const exact = pickNinetyDay([cls('x', daysAgo(90), [2, 'restore'])], 'metabolic', NOW, 50);
    expect(exact.classification_id).toBe('x');
    const younger = pickNinetyDay(
      [cls('y', daysAgo(90, -1), [2, 'restore'])],
      'metabolic',
      NOW,
      50,
    );
    expect(younger.reason).toBe('not_enough_history');
  });

  test('a classification without the domain is skipped for it', () => {
    const h = [cls('has', daysAgo(100), [2, 'restore']), cls('lacks', daysAgo(95), null)];
    expect(pickNinetyDay(h, 'metabolic', NOW, 50).classification_id).toBe('has');
    expect(pickNinetyDay(h, 'gut', NOW, 50).reason).toBe('not_enough_history');
  });

  test('insufficient_data in an old classification is still that classification’s answer', () => {
    const cell = pickNinetyDay(
      [cls('i', daysAgo(100), [null, 'insufficient_data'])],
      'metabolic',
      NOW,
      50,
    );
    expect(cell.status).toBe('insufficient_data');
    expect(cell.score).toBeNull();
    expect(cell.classification_id).toBe('i');
    expect(cell.reason).toBeNull();
  });

  test('does not trust the order it was given', () => {
    const h = [
      cls('older', daysAgo(200), [3, 'reverse']),
      cls('newer', daysAgo(100), [2, 'restore']),
    ];
    expect(pickNinetyDay(h, 'metabolic', NOW, 50).classification_id).toBe('newer');
  });

  test('a full page with nothing old enough is history_truncated, not not_enough_history', () => {
    const page = Array.from({ length: HEALTH_MAP_HISTORY_LIMIT }, (_, i) =>
      cls(`c${i}`, daysAgo(i + 1), [2, 'restore']),
    );
    expect(pickNinetyDay(page, 'metabolic', NOW, HEALTH_MAP_HISTORY_LIMIT).reason).toBe(
      'history_truncated',
    );
    // ...but a full page that does reach 90 days is a plain answer
    const reaching = [...page.slice(0, 49), cls('old', daysAgo(91), [3, 'reverse'])];
    expect(
      pickNinetyDay(reaching, 'metabolic', NOW, HEALTH_MAP_HISTORY_LIMIT).classification_id,
    ).toBe('old');
  });

  test('same-instant classifications resolve deterministically (higher id wins the tie)', () => {
    const t = daysAgo(100);
    const a = pickNinetyDay(
      [cls('a', t, [2, 'restore']), cls('b', t, [3, 'reverse'])],
      'metabolic',
      NOW,
      50,
    );
    const b = pickNinetyDay(
      [cls('b', t, [3, 'reverse']), cls('a', t, [2, 'restore'])],
      'metabolic',
      NOW,
      50,
    );
    expect(a.classification_id).toBe('b');
    expect(b.classification_id).toBe('b');
  });
});

describe('domainOfItemKey', () => {
  test('every domain key prefixes its tasks, including the multi-word ones', () => {
    for (const d of RRO_DOMAINS) expect(domainOfItemKey(`${d}_walk_after_meals`)).toBe(d);
  });
  test('keys with no domain prefix belong to no domain', () => {
    expect(domainOfItemKey('morning_walk')).toBeNull();
    expect(domainOfItemKey('maintain_strength')).toBeNull();
    expect(domainOfItemKey('monitoring_repeat_flagged_tests')).toBeNull();
    // a prefix is the domain key AND an underscore: the bare key or a longer word is not a match
    expect(domainOfItemKey('metabolic')).toBeNull();
    expect(domainOfItemKey('metabolics_x')).toBeNull();
    expect(domainOfItemKey('')).toBeNull();
  });
});

describe('pendingTasks', () => {
  const today = '2026-11-20';
  const tasks = [
    { item_key: 'metabolic_daily', label: 'Daily', frequency: 'daily', target_count: 2 },
    { item_key: 'gut_weekly', label: 'Weekly', frequency: 'weekly', target_count: 3 },
    { item_key: 'sleep_recovery_custom', label: 'Custom', frequency: 'custom', target_count: 4 },
  ];

  test('no check-ins: everything is pending, done 0, expected = target', () => {
    const p = pendingTasks(tasks, [], today);
    expect(p.map((t) => [t.item_key, t.done, t.expected])).toEqual([
      ['gut_weekly', 0, 3],
      ['metabolic_daily', 0, 2],
      ['sleep_recovery_custom', 0, 4],
    ]);
  });

  test('daily is judged on today only: yesterday does not count', () => {
    const yesterday = [
      { check_in_date: '2026-11-19', entries: [{ item_key: 'metabolic_daily', done_count: 2 }] },
    ];
    expect(
      pendingTasks(tasks, yesterday, today).some((t) => t.item_key === 'metabolic_daily'),
    ).toBe(true);
    const todays = [
      { check_in_date: today, entries: [{ item_key: 'metabolic_daily', done_count: 2 }] },
    ];
    expect(pendingTasks(tasks, todays, today).some((t) => t.item_key === 'metabolic_daily')).toBe(
      false,
    );
  });

  test('weekly is judged over the last 7 days; partial progress is shown', () => {
    const ci = [
      { check_in_date: '2026-11-14', entries: [{ item_key: 'gut_weekly', done_count: 1 }] },
      { check_in_date: '2026-11-18', entries: [{ item_key: 'gut_weekly', done_count: 1 }] },
      { check_in_date: '2026-11-13', entries: [{ item_key: 'gut_weekly', done_count: 5 }] }, // 8 days back: outside
    ];
    const gut = pendingTasks(tasks, ci, today).find((t) => t.item_key === 'gut_weekly');
    expect(gut?.done).toBe(2);
    expect(gut?.expected).toBe(3);
  });

  test('a weekly task done enough is not pending; over-doing is capped, never negative', () => {
    const ci = [{ check_in_date: today, entries: [{ item_key: 'gut_weekly', done_count: 9 }] }];
    expect(pendingTasks(tasks, ci, today).some((t) => t.item_key === 'gut_weekly')).toBe(false);
  });

  test('custom is judged over 28 days', () => {
    const ci = [
      {
        check_in_date: '2026-10-25',
        entries: [{ item_key: 'sleep_recovery_custom', done_count: 4 }],
      }, // 26 days back
    ];
    expect(pendingTasks(tasks, ci, today).some((t) => t.item_key === 'sleep_recovery_custom')).toBe(
      false,
    );
    const old = [
      {
        check_in_date: '2026-10-20',
        entries: [{ item_key: 'sleep_recovery_custom', done_count: 4 }],
      },
    ]; // 31 days
    expect(
      pendingTasks(tasks, old, today).some((t) => t.item_key === 'sleep_recovery_custom'),
    ).toBe(true);
  });

  test('no tasks: nothing pending; an unknown frequency is left out, not guessed', () => {
    expect(pendingTasks([], [], today)).toEqual([]);
    const odd = [{ item_key: 'x', label: 'x', frequency: 'hourly', target_count: 1 }];
    // an unknown frequency falls in the 28-day group, where computeAdherence excludes it
    expect(pendingTasks(odd, [], today)).toEqual([]);
  });
});

describe('ownerWhy', () => {
  const basis = [
    { kind: 'biomarker' as const, input: 'A' as const, score: 3 },
    { kind: 'keyword' as const, input: 'B' as const, score: 3 },
    { kind: 'behaviour' as const, input: 'D' as const, score: 1 },
  ];
  test('names the kinds of evidence that decided the score, in plain words', () => {
    const t = ownerWhy('Metabolism', 'reverse', 3, basis);
    expect(t).toContain('Metabolism needs active attention');
    expect(t).toContain('your health conditions and test results');
    expect(t).toContain('the symptoms you reported');
    expect(t).not.toContain('your daily habits'); // input D scored 1, it did not decide
  });
  test('never carries evidence text, rule ids or marker codes (they are not even inputs)', () => {
    const t = ownerWhy('Gut', 'restore', 2, [
      {
        kind: 'keyword',
        input: 'B',
        score: 2,
        text: 'patient wrote: black stools',
        ruleId: 'kw.gut.2',
        markerCode: 'HBA1C',
      } as never,
    ]);
    expect(t).not.toMatch(/black stools|kw\.gut|HBA1C/);
  });
  test('the medication layer has its own phrase', () => {
    expect(ownerWhy('Liver', 'restore', 2, [{ kind: 'layer', input: null, score: 2 }])).toContain(
      'medicines and conditions',
    );
  });
  test('insufficient_data and no basis give only the sentence', () => {
    expect(ownerWhy('Sleep and recovery', 'insufficient_data', null, basis)).toBe(
      'There is not enough information yet to place Sleep and recovery.',
    );
    expect(ownerWhy('Gut', 'optimise', 0, [])).toBe(
      'Gut is in good shape; the focus is keeping it that way.',
    );
  });
  test('acute is worded as a priority review, never as a diagnosis', () => {
    expect(ownerWhy('Heart and circulation', 'acute', 4, [])).toContain(
      'reviewing it as a priority',
    );
  });
  test('excluded evidence (score null) never decides', () => {
    const t = ownerWhy('Gut', 'restore', 2, [
      { kind: 'excluded_marker', input: null, score: null },
      { kind: 'functional', input: 'C', score: 2 },
    ]);
    expect(t).toContain('how your body is working');
  });
});

describe('awaitingConfirmation', () => {
  test('a status the physician has not confirmed, or confirmed differently, is awaiting', () => {
    expect(awaitingConfirmation('reverse', null)).toBe(true);
    expect(awaitingConfirmation('reverse', 'restore')).toBe(true);
    expect(awaitingConfirmation('reverse', 'reverse')).toBe(false);
  });
  test('nothing to confirm when there is no status or no evidence', () => {
    expect(awaitingConfirmation(null, null)).toBe(false);
    expect(awaitingConfirmation('insufficient_data', null)).toBe(false);
  });
});

describe('nextReviewDue', () => {
  const d = (s: string) => new Date(s);
  test('counts from the later of the last stage change and the last outcome review', () => {
    const r = nextReviewDue(
      {
        lastStageChange: d('2026-08-01T00:00:00Z'),
        lastOutcomeReview: d('2026-09-01T00:00:00Z'),
        firstBaseline: d('2026-07-01T00:00:00Z'),
      },
      90,
    );
    expect(r).toEqual({ due_at: '2026-11-30T00:00:00.000Z', counted_from: 'outcome_review' });
    const s = nextReviewDue(
      {
        lastStageChange: d('2026-09-01T00:00:00Z'),
        lastOutcomeReview: d('2026-08-01T00:00:00Z'),
        firstBaseline: null,
      },
      90,
    );
    expect(s.counted_from).toBe('stage_change');
  });
  test('a stage change and a review at the same instant: the stage change is named', () => {
    const t = d('2026-09-01T00:00:00Z');
    expect(
      nextReviewDue({ lastStageChange: t, lastOutcomeReview: t, firstBaseline: null }, 30)
        .counted_from,
    ).toBe('stage_change');
  });
  test('with neither, from the first baseline; with nothing, or no period, null', () => {
    expect(
      nextReviewDue(
        {
          lastStageChange: null,
          lastOutcomeReview: null,
          firstBaseline: d('2026-10-01T00:00:00Z'),
        },
        90,
      ),
    ).toEqual({
      due_at: '2026-12-30T00:00:00.000Z',
      counted_from: 'baseline',
    });
    expect(
      nextReviewDue({ lastStageChange: null, lastOutcomeReview: null, firstBaseline: null }, 90),
    ).toEqual({ due_at: null, counted_from: null });
    expect(
      nextReviewDue(
        {
          lastStageChange: d('2026-09-01T00:00:00Z'),
          lastOutcomeReview: null,
          firstBaseline: null,
        },
        null,
      ),
    ).toEqual({ due_at: null, counted_from: null });
  });
});

describe('request schemas', () => {
  test('domain: exactly the eight keys', () => {
    for (const k of RRO_DOMAINS) expect(healthMapDomainSchema.safeParse(k).success).toBe(true);
    for (const k of ['metabolism', 'Metabolic', '', 'sleep', 'gut ']) {
      expect(healthMapDomainSchema.safeParse(k).success).toBe(false);
    }
  });
  test('goal: restore or optimise, note optional and trimmed, strict', () => {
    expect(healthMapGoalSchema.safeParse({ target: 'optimise' }).success).toBe(true);
    expect(healthMapGoalSchema.parse({ target: 'restore', note: '  hold the gains  ' }).note).toBe(
      'hold the gains',
    );
    for (const bad of [
      {},
      { target: 'reverse' },
      { target: 'acute' },
      { target: 'insufficient_data' },
      { target: 'Optimise' },
      { target: 'optimise', note: '' },
      { target: 'optimise', note: '   ' },
      { target: 'optimise', note: 'x'.repeat(1001) },
      { target: 'optimise', extra: 1 },
      { target: 5 },
    ]) {
      expect(healthMapGoalSchema.safeParse(bad).success).toBe(false);
    }
    expect(
      healthMapGoalSchema.safeParse({ target: 'optimise', note: 'x'.repeat(1000) }).success,
    ).toBe(true);
  });
});

describe('owner view of the current status (G106)', () => {
  const base = { stateReadable: true, classificationReadable: true };
  test('state: awaiting wins, then confirmed, then no_data, unavailable when unreadable', () => {
    expect(ownerCurrentState({ ...base, confirmedStatus: 'reverse', awaiting: true })).toBe(
      'awaiting_clinician_review',
    );
    expect(ownerCurrentState({ ...base, confirmedStatus: null, awaiting: true })).toBe(
      'awaiting_clinician_review',
    );
    expect(ownerCurrentState({ ...base, confirmedStatus: 'restore', awaiting: false })).toBe(
      'confirmed',
    );
    expect(ownerCurrentState({ ...base, confirmedStatus: null, awaiting: false })).toBe('no_data');
    expect(
      ownerCurrentState({
        stateReadable: true,
        classificationReadable: false,
        confirmedStatus: null,
        awaiting: false,
      }),
    ).toBe('unavailable');
    expect(
      ownerCurrentState({
        stateReadable: false,
        classificationReadable: true,
        confirmedStatus: 'restore',
        awaiting: false,
      }),
    ).toBe('unavailable');
  });
  test('summary: built from the confirmed status; an unconfirmed AI status never reaches it', () => {
    const ai = { status: 'optimise' as const, score: 0, basis: [] };
    const s = ownerSummary({
      label: 'Liver',
      state: 'awaiting_clinician_review',
      confirmed: null,
      classification: ai,
    });
    expect(s).toContain('reviewing');
    expect(s).not.toContain('good shape');
    const c = ownerSummary({
      label: 'Liver',
      state: 'awaiting_clinician_review',
      confirmed: { status: 'reverse', score: 3 },
      classification: ai,
    });
    expect(c).toContain('needs active attention');
    expect(
      ownerSummary({ label: 'Liver', state: 'no_data', confirmed: null, classification: null }),
    ).toContain('not enough information');
    expect(
      ownerSummary({ label: 'Liver', state: 'unavailable', confirmed: null, classification: null }),
    ).toBeNull();
  });
});
