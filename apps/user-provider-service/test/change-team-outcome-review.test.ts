/**
 * Pure logic of V-W12-3: the check-in streak, the domain trend against the baseline, and the
 * request schemas (change request, outcome review, reassessment trigger and scan). No database.
 */
import { describe, expect, test } from 'bun:test';
import { OUTCOME_REVIEW_DECISIONS } from '@longeny/types';
import {
  careTeamChangeSchema,
  outcomeReviewCreateSchema,
  outcomeReviewQuerySchema,
  reassessmentDoneSchema,
  reassessmentListQuerySchema,
  reassessmentScanSchema,
  reassessmentTriggerSchema,
} from '@longeny/validators';
import { checkInStreak, trend } from '../src/services/outcome-review.service.js';

const id = '3f6b1c1e-8a52-4b9a-9d4e-0a1c2b3d4e5f';

describe('checkInStreak', () => {
  test('no check-ins: zero, no last date', () => {
    expect(checkInStreak([], '2026-11-10')).toEqual({ current_days: 0, last: null });
  });
  test('consecutive days ending today', () => {
    expect(checkInStreak(['2026-11-08', '2026-11-09', '2026-11-10'], '2026-11-10')).toEqual({
      current_days: 3,
      last: '2026-11-10',
    });
  });
  test('ending yesterday still counts (today is not over)', () => {
    expect(checkInStreak(['2026-11-08', '2026-11-09'], '2026-11-10').current_days).toBe(2);
  });
  test('last check-in two days ago: the streak is broken', () => {
    expect(checkInStreak(['2026-11-07', '2026-11-08'], '2026-11-10')).toEqual({
      current_days: 0,
      last: '2026-11-08',
    });
  });
  test('a gap ends the run; order and duplicates do not matter', () => {
    expect(
      checkInStreak(
        ['2026-11-10', '2026-11-08', '2026-11-09', '2026-11-09', '2026-11-05'],
        '2026-11-10',
      ).current_days,
    ).toBe(3);
    expect(checkInStreak(['2026-11-10', '2026-11-08'], '2026-11-10').current_days).toBe(1);
  });
  test('across a month boundary', () => {
    expect(
      checkInStreak(['2026-10-31', '2026-11-01', '2026-11-02'], '2026-11-02').current_days,
    ).toBe(3);
  });
});

describe('trend against the baseline', () => {
  test('improved, unchanged, worse', () => {
    expect(trend('reverse', 'restore')).toBe('improved');
    expect(trend('restore', 'optimise')).toBe('improved');
    expect(trend('reverse', 'reverse')).toBe('unchanged');
    expect(trend('optimise', 'restore')).toBe('worse');
    expect(trend('restore', 'acute')).toBe('worse');
  });
  test('unknown on either side is null, never a guess', () => {
    expect(trend(null, 'restore')).toBeNull();
    expect(trend('reverse', null)).toBeNull();
    expect(trend('insufficient_data', 'restore')).toBeNull();
    expect(trend('reverse', 'insufficient_data')).toBeNull();
  });
});

describe('careTeamChangeSchema', () => {
  const op = { op: 'remove', memberId: id } as const;
  test('accepts every operation, trims the reason', () => {
    const parsed = careTeamChangeSchema.parse({
      reason: '  Dr. Rao is on leave  ',
      changes: [
        { op: 'add', providerId: id, role: 'coach' },
        op,
        { op: 'change_role', memberId: id, role: 'doctor' },
        { op: 'transfer_lead', memberId: id, previous_lead_role: 'doctor' },
      ],
    });
    expect(parsed.reason).toBe('Dr. Rao is on leave');
    expect(parsed.changes).toHaveLength(4);
  });
  test('refuses what the route must answer 400 to', () => {
    const base = { reason: 'r', changes: [op] };
    expect(careTeamChangeSchema.safeParse(base).success).toBe(true);
    expect(careTeamChangeSchema.safeParse({ ...base, reason: '  ' }).success).toBe(false);
    expect(careTeamChangeSchema.safeParse({ ...base, reason: 'x'.repeat(1001) }).success).toBe(
      false,
    );
    expect(careTeamChangeSchema.safeParse({ ...base, changes: [] }).success).toBe(false);
    expect(careTeamChangeSchema.safeParse({ ...base, changes: Array(11).fill(op) }).success).toBe(
      false,
    );
    expect(careTeamChangeSchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
    expect(careTeamChangeSchema.safeParse({ ...base, changes: [{ ...op, x: 1 }] }).success).toBe(
      false,
    );
    expect(careTeamChangeSchema.safeParse({ ...base, changes: [{ op: 'promote' }] }).success).toBe(
      false,
    );
    expect(careTeamChangeSchema.safeParse({ reason: 'r' }).success).toBe(false);
    expect(
      careTeamChangeSchema.safeParse({
        ...base,
        changes: [{ op: 'transfer_lead', memberId: id, previous_lead_role: 'lead' }],
      }).success,
    ).toBe(false);
  });
});

describe('outcome review and reassessment schemas', () => {
  test('the four decisions, a required note', () => {
    for (const decision of OUTCOME_REVIEW_DECISIONS) {
      expect(outcomeReviewCreateSchema.safeParse({ decision, note: 'ok' }).success).toBe(true);
    }
    expect(OUTCOME_REVIEW_DECISIONS).toEqual([
      'continue',
      'adjust_plan',
      'step_back_review',
      'discharge_to_optimise_monitoring',
    ]);
    expect(outcomeReviewCreateSchema.safeParse({ decision: 'continue' }).success).toBe(false);
    expect(outcomeReviewCreateSchema.safeParse({ decision: 'continue', note: ' ' }).success).toBe(
      false,
    );
    expect(outcomeReviewCreateSchema.safeParse({ decision: 'discharge', note: 'x' }).success).toBe(
      false,
    );
    expect(
      outcomeReviewCreateSchema.safeParse({
        decision: 'continue',
        note: 'x',
        rro_state: 'optimise',
      }).success,
    ).toBe(false);
    expect(
      outcomeReviewCreateSchema.safeParse({ decision: 'continue', note: 'x', reassessment_id: id })
        .success,
    ).toBe(true);
    expect(
      outcomeReviewCreateSchema.safeParse({ decision: 'continue', note: 'x', reassessment_id: 'z' })
        .success,
    ).toBe(false);
  });
  test('history is 0-50 and defaults to 5; status defaults to all', () => {
    expect(outcomeReviewQuerySchema.parse({}).history).toBe(5);
    expect(outcomeReviewQuerySchema.parse({ history: '50' }).history).toBe(50);
    expect(outcomeReviewQuerySchema.safeParse({ history: '51' }).success).toBe(false);
    expect(outcomeReviewQuerySchema.safeParse({ history: '-1' }).success).toBe(false);
    expect(reassessmentListQuerySchema.parse({}).status).toBe('all');
    expect(reassessmentListQuerySchema.safeParse({ status: 'x' }).success).toBe(false);
    expect(reassessmentDoneSchema.safeParse({}).success).toBe(true);
    expect(reassessmentDoneSchema.safeParse({ note: '' }).success).toBe(false);
  });
  test('the internal trigger takes only the event reasons; the scan takes only asOf', () => {
    expect(
      reassessmentTriggerSchema.safeParse({ reason: 'new_report', sourceRef: 'r' }).success,
    ).toBe(true);
    expect(
      reassessmentTriggerSchema.safeParse({ reason: 'check_in', sourceRef: 'c' }).success,
    ).toBe(true);
    expect(
      reassessmentTriggerSchema.safeParse({ reason: 'observation_period', sourceRef: 'x' }).success,
    ).toBe(false);
    expect(
      reassessmentTriggerSchema.safeParse({ reason: 'new_report', sourceRef: '' }).success,
    ).toBe(false);
    expect(reassessmentScanSchema.safeParse({}).success).toBe(true);
    expect(reassessmentScanSchema.safeParse({ asOf: '2027-02-01T00:00:00.000Z' }).success).toBe(
      true,
    );
    expect(reassessmentScanSchema.safeParse({ asOf: 'tomorrow' }).success).toBe(false);
    expect(reassessmentScanSchema.safeParse({ now: '2027-02-01T00:00:00.000Z' }).success).toBe(
      false,
    );
  });
});
