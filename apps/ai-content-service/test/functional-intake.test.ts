import { describe, expect, test } from 'bun:test';
import { FUNCTIONAL_BOUNDS, type FunctionalMeasurementKey } from '@longeny/types';
import {
  functionalSchema,
  hasNarrative,
  isEmptyIntake,
  submitIntakeSchema,
} from '@longeny/validators';
import { RroRulesProvider } from '../src/services/rro/rules-provider.js';

const base = { method: 'clinician_measured' as const };
const ok = (v: unknown) => functionalSchema.safeParse(v).success;

const TOP_LEVEL = Object.keys(FUNCTIONAL_BOUNDS).filter(
  (k) => k !== 'katzIndex',
) as FunctionalMeasurementKey[];

describe('functional bounds', () => {
  for (const key of TOP_LEVEL) {
    const { min, max, integer } = FUNCTIONAL_BOUNDS[key];
    test(`${key}: accepts ${min} and ${max}`, () => {
      expect(ok({ ...base, [key]: min })).toBe(true);
      expect(ok({ ...base, [key]: max })).toBe(true);
    });
    test(`${key}: rejects just outside, NaN, Infinity, string`, () => {
      expect(ok({ ...base, [key]: min - 0.001 })).toBe(false);
      expect(ok({ ...base, [key]: max + 0.001 })).toBe(false);
      expect(ok({ ...base, [key]: Number.NaN })).toBe(false);
      expect(ok({ ...base, [key]: Number.POSITIVE_INFINITY })).toBe(false);
      expect(ok({ ...base, [key]: String(min) })).toBe(false);
      expect(ok({ ...base, [key]: null })).toBe(false);
    });
    if (integer) {
      test(`${key}: rejects a fraction`, () => {
        expect(ok({ ...base, [key]: min + 0.5 })).toBe(false);
      });
    }
  }

  test('katzIndex is an integer 0-6', () => {
    for (const v of [0, 3, 6])
      expect(ok({ ...base, activitiesOfDailyLiving: { katzIndex: v } })).toBe(true);
    for (const v of [-1, 7, 2.5, '6'])
      expect(ok({ ...base, activitiesOfDailyLiving: { katzIndex: v } })).toBe(false);
  });
  test('instrumentalAdlIndependent must be a boolean; empty ADL object rejected', () => {
    expect(ok({ ...base, activitiesOfDailyLiving: { instrumentalAdlIndependent: false } })).toBe(
      true,
    );
    expect(ok({ ...base, activitiesOfDailyLiving: { instrumentalAdlIndependent: 'yes' } })).toBe(
      false,
    );
    expect(ok({ ...base, activitiesOfDailyLiving: {} })).toBe(false);
    expect(ok({ ...base, activitiesOfDailyLiving: { katzIndex: 6, extra: 1 } })).toBe(false);
  });
});

describe('functional structure rules', () => {
  test('empty object, and metadata-only objects, are rejected', () => {
    expect(ok({})).toBe(false);
    expect(ok({ method: 'self_reported' })).toBe(false);
    expect(ok({ method: 'self_reported', note: 'x', assessedOn: '2026-01-01' })).toBe(false);
  });
  test('a measurement without method is rejected, naming method', () => {
    const r = functionalSchema.safeParse({ gripStrengthKg: 30 });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues[0]?.path).toEqual(['method']);
  });
  test('method outside the enum, unknown key rejected', () => {
    expect(ok({ gripStrengthKg: 30, method: 'guess' })).toBe(false);
    expect(ok({ ...base, gripStrengthKg: 30, gripSide: 'left' })).toBe(false);
  });
  test('assessedOn: real past dates only', () => {
    expect(ok({ ...base, gripStrengthKg: 30, assessedOn: '2026-08-20' })).toBe(true);
    expect(ok({ ...base, gripStrengthKg: 30, assessedOn: '2999-01-01' })).toBe(false);
    expect(ok({ ...base, gripStrengthKg: 30, assessedOn: '2026-02-30' })).toBe(false);
    expect(ok({ ...base, gripStrengthKg: 30, assessedOn: '20/08/2026' })).toBe(false);
  });
  test('note is capped at 500', () => {
    expect(ok({ ...base, gripStrengthKg: 30, note: 'a'.repeat(500) })).toBe(true);
    expect(ok({ ...base, gripStrengthKg: 30, note: 'a'.repeat(501) })).toBe(false);
  });
});

describe('intake with functional', () => {
  const fn = { ...base, gripStrengthKg: 30 };
  test('functional is optional on submit, and a functional-only body parses', () => {
    expect(submitIntakeSchema.safeParse({ symptoms: ['x'] }).success).toBe(true);
    const r = submitIntakeSchema.safeParse({ functional: fn });
    expect(r.success).toBe(true);
    if (r.success) expect(isEmptyIntake(r.data)).toBe(false);
  });
  test('submit stays strict', () => {
    expect(submitIntakeSchema.safeParse({ symptoms: ['x'], bogus: 1 }).success).toBe(false);
  });
  test('isEmptyIntake: nothing at all is still empty', () => {
    const r = submitIntakeSchema.parse({});
    expect(isEmptyIntake(r)).toBe(true);
    expect(hasNarrative(r)).toBe(false);
  });

  test('the rules classifier and summariser decline a functional-only intake cleanly', async () => {
    const intake = submitIntakeSchema.parse({ functional: fn });
    const p = new RroRulesProvider();
    const c = await p.classify({ profileId: crypto.randomUUID(), intake, history: [] });
    expect('refused' in c && c.refused).toBe(true);
    const s = await p.summarise({
      profileId: crypto.randomUUID(),
      intake,
      currentState: 'intake',
    } as never);
    expect('sufficientData' in s && s.sufficientData).toBe(false);
  });
});
