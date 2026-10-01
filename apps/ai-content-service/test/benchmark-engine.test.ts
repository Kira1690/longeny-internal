/**
 * The benchmark engine's rules. Pure function — no services, no database.
 *
 *   bun test apps/ai-content-service/test/benchmark-engine.test.ts
 */
import { describe, expect, test } from 'bun:test';
import type { ReferenceTier } from '@longeny/types';
import {
  type Normalise,
  benchmark,
  sameUnit,
  selectReference,
} from '../src/services/biomarkers/engine.js';
import type {
  BenchmarkReading,
  BenchmarkSubject,
  ReferenceInput,
} from '../src/services/biomarkers/types.js';

let seq = 0;
function ref(over: Partial<ReferenceInput> & Pick<ReferenceInput, 'tiers'>): ReferenceInput {
  seq++;
  return {
    id: `ref-${String(seq).padStart(3, '0')}`,
    markerCode: 'hba1c',
    markerName: 'HbA1c',
    panelName: 'Diabetes',
    unit: '%',
    sex: 'any',
    ageMinYears: null,
    ageMaxYears: null,
    timeContext: null,
    kind: 'numeric',
    reviewStatus: 'ok',
    ...over,
  };
}

const t = (tier: ReferenceTier['tier'], min: number | null, max: number | null): ReferenceTier => ({
  tier,
  min,
  max,
});

// The client sheet's values, bounds inclusive ("<4.7" → max 4.6 on a one-decimal grid).
const HBA1C = ref({
  markerCode: 'hba1c',
  unit: '%',
  tiers: [
    t('low', null, 4.6),
    t('sub_optimal', 4.7, 5.1),
    t('optimal', 5.2, 5.4),
    t('above_optimal', 5.5, 5.6),
    t('high', 5.7, null),
  ],
});
const GLUCOSE = ref({
  markerCode: 'fasting_blood_sugar',
  markerName: 'Fasting Blood Sugar',
  unit: 'mg/dL',
  tiers: [
    t('low', null, 74),
    t('sub_optimal', 75, 85),
    t('optimal', 86, 95),
    t('above_optimal', 96, 105),
    t('high', 106, null),
  ],
});
const INSULIN = ref({
  markerCode: 'fasting_insulin',
  markerName: 'Insulin - Fasting',
  unit: 'µU/mL',
  tiers: [
    t('low', null, 2.9),
    t('sub_optimal', 3, 5),
    t('optimal', 6, 8),
    t('above_optimal', 9, 12),
    t('high', 12.1, null),
  ],
});
// Lower is better: Optimal sits BELOW Above Optimal, and Sub-Optimal sits between them by value.
const APO_B = ref({
  markerCode: 'apo_b',
  markerName: 'Apolipoprotein - b',
  unit: 'mg/dL',
  tiers: [
    t('high', 101, null),
    t('above_optimal', 90, 100),
    t('sub_optimal', 80, 89),
    t('optimal', null, 79),
  ],
});
const HDL_M = ref({
  markerCode: 'hdl_c',
  markerName: 'HDL Cholesterol - Direct',
  unit: 'mg/dL',
  sex: 'male',
  tiers: [
    t('low', null, 39),
    t('sub_optimal', 40, 59),
    t('optimal', 60, 90),
    t('above_optimal', 91, 100),
    t('high', 101, null),
  ],
});
const HDL_F = ref({
  markerCode: 'hdl_c',
  markerName: 'HDL Cholesterol - Direct',
  unit: 'mg/dL',
  sex: 'female',
  tiers: [
    t('low', null, 49),
    t('sub_optimal', 50, 59),
    t('optimal', 60, 90),
    t('above_optimal', 91, 100),
    t('high', 101, null),
  ],
});

const noConversion: Normalise = () => null;
const glucoseMmol: Normalise = (code, value, unit) =>
  code === 'fasting_blood_sugar' && sameUnit(unit, 'mmol/L')
    ? { value: value * 18.016, unit: 'mg/dL' }
    : null;

const reading = (
  markerCode: string | null,
  value: number,
  unit: string,
  labRange: BenchmarkReading['labRange'] = null,
): BenchmarkReading => ({ markerCode, value, unit, labRange });

const run = (
  r: BenchmarkReading,
  refs: ReferenceInput[],
  subject: BenchmarkSubject = {},
  normalise: Normalise = noConversion,
) => benchmark(r, refs, subject, normalise);

describe('every tier, at and either side of each boundary', () => {
  const cases: [string, ReferenceInput, string, [number, string][]][] = [
    [
      'HbA1c',
      HBA1C,
      '%',
      [
        [4.5, 'low'],
        [4.6, 'low'],
        [4.7, 'sub_optimal'],
        [5.1, 'sub_optimal'],
        [5.2, 'optimal'],
        [5.4, 'optimal'],
        [5.5, 'above_optimal'],
        [5.6, 'above_optimal'],
        [5.7, 'high'],
        [9.0, 'high'],
      ],
    ],
    [
      'fasting glucose',
      GLUCOSE,
      'mg/dL',
      [
        [60, 'low'],
        [74, 'low'],
        [75, 'sub_optimal'],
        [85, 'sub_optimal'],
        [86, 'optimal'],
        [95, 'optimal'],
        [96, 'above_optimal'],
        [105, 'above_optimal'],
        [106, 'high'],
      ],
    ],
    [
      'fasting insulin',
      INSULIN,
      'µU/mL',
      [
        [2.9, 'low'],
        [3, 'sub_optimal'],
        [5, 'sub_optimal'],
        [6, 'optimal'],
        [8, 'optimal'],
        [9, 'above_optimal'],
        [12, 'above_optimal'],
        [12.1, 'high'],
        [30, 'high'],
      ],
    ],
  ];

  for (const [name, row, unit, points] of cases) {
    for (const [value, tier] of points) {
      test(`${name} ${value} → ${tier}`, () => {
        const r = run(reading(row.markerCode, value, unit), [row]);
        expect(r.tier).toBe(tier);
        expect(r.reason).toBeNull();
        expect(r.source).toBe('client_sheet');
        expect(r.referenceId).toBe(row.id);
        expect(r.comparedValue).toBe(value);
        expect(r.comparedUnit).toBe(unit);
      });
    }
  }
});

describe('a value in the one-step printing gap goes to the lower tier', () => {
  test('HbA1c 5.15 sits between Sub-Optimal (…5.1) and Optimal (5.2…)', () => {
    expect(run(reading('hba1c', 5.15, '%'), [HBA1C]).tier).toBe('sub_optimal');
  });
  test('glucose 85.5 sits between 85 and 86', () => {
    expect(run(reading('fasting_blood_sugar', 85.5, 'mg/dL'), [GLUCOSE]).tier).toBe('sub_optimal');
  });
});

describe('tiers are ordered by value, not by label', () => {
  const at = (v: number) => run(reading('apo_b', v, 'mg/dL'), [APO_B]);
  test('Optimal below Sub-Optimal below Above Optimal', () => {
    expect(at(70).tier).toBe('optimal');
    expect(at(79).tier).toBe('optimal');
    expect(at(80).tier).toBe('sub_optimal');
    expect(at(89).tier).toBe('sub_optimal');
    expect(at(95).tier).toBe('above_optimal');
    expect(at(101).tier).toBe('high');
  });
  test('distance to Optimal is measured to the right bound', () => {
    expect(at(70).distanceToOptimal).toEqual({ direction: 'within', amount: 0, unit: 'mg/dL' });
    expect(at(95).distanceToOptimal).toEqual({ direction: 'above', amount: 16, unit: 'mg/dL' });
  });
});

describe('distance to Optimal', () => {
  test('below the band', () => {
    const r = run(reading('hba1c', 5.0, '%'), [HBA1C]);
    expect(r.distanceToOptimal).toEqual({ direction: 'below', amount: 0.2, unit: '%' });
    expect(r.optimalBand).toEqual({ min: 5.2, max: 5.4, unit: '%' });
  });
  test('within the band', () => {
    expect(run(reading('hba1c', 5.3, '%'), [HBA1C]).distanceToOptimal).toEqual({
      direction: 'within',
      amount: 0,
      unit: '%',
    });
  });
  test('above the band', () => {
    expect(run(reading('hba1c', 6.4, '%'), [HBA1C]).distanceToOptimal).toEqual({
      direction: 'above',
      amount: 1,
      unit: '%',
    });
  });
  test('open-ended Optimal band has one bound', () => {
    const r = run(reading('apo_b', 60, 'mg/dL'), [APO_B]);
    expect(r.optimalBand).toEqual({ min: null, max: 79, unit: 'mg/dL' });
    expect(r.distanceToOptimal?.direction).toBe('within');
  });
});

describe('sex-specific rows', () => {
  const refs = [HDL_M, HDL_F];
  test('the male row is used for a man', () => {
    const r = run(reading('hdl_c', 45, 'mg/dL'), refs, { sex: 'male' });
    expect(r.tier).toBe('sub_optimal');
    expect(r.referenceId).toBe(HDL_M.id);
  });
  test('the female row is used for a woman — same value, different tier', () => {
    const r = run(reading('hdl_c', 45, 'mg/dL'), refs, { sex: 'female' });
    expect(r.tier).toBe('low');
    expect(r.referenceId).toBe(HDL_F.id);
  });
  test('never guessed when sex is unknown', () => {
    const r = run(reading('hdl_c', 45, 'mg/dL'), refs, {});
    expect(r.tier).toBeNull();
    expect(r.reason).toBe('needs_demographics');
    expect(r.source).toBeNull();
  });
  test('a general row is still usable when sex is unknown', () => {
    const general = ref({ markerCode: 'hdl_c', unit: 'mg/dL', tiers: HDL_M.tiers });
    expect(run(reading('hdl_c', 45, 'mg/dL'), [...refs, general], {}).referenceId).toBe(general.id);
  });
  test('a sex-specific row beats a general one for that sex', () => {
    const general = ref({ markerCode: 'hdl_c', unit: 'mg/dL', tiers: HDL_M.tiers });
    expect(
      run(reading('hdl_c', 45, 'mg/dL'), [general, HDL_F], { sex: 'female' }).referenceId,
    ).toBe(HDL_F.id);
  });
  test('only a row for the other sex → no reference, not a wrong one', () => {
    const r = run(reading('hdl_c', 45, 'mg/dL'), [HDL_F], { sex: 'male' });
    expect(r.reason).toBe('no_reference');
  });
});

describe('age-banded rows', () => {
  const adult = ref({
    markerCode: 'x',
    unit: 'u',
    ageMinYears: 18,
    ageMaxYears: 40,
    tiers: HBA1C.tiers,
  });
  const general = ref({ markerCode: 'x', unit: 'u', tiers: HBA1C.tiers });
  test('the band wins inside it, the general row outside it', () => {
    expect(run(reading('x', 5.3, 'u'), [adult, general], { ageYears: 30 }).referenceId).toBe(
      adult.id,
    );
    expect(run(reading('x', 5.3, 'u'), [adult, general], { ageYears: 55 }).referenceId).toBe(
      general.id,
    );
  });
  test('band edges are inclusive', () => {
    expect(run(reading('x', 5.3, 'u'), [adult, general], { ageYears: 18 }).referenceId).toBe(
      adult.id,
    );
    expect(run(reading('x', 5.3, 'u'), [adult, general], { ageYears: 40 }).referenceId).toBe(
      adult.id,
    );
  });
  test('age unknown and only a band exists → needs_demographics', () => {
    expect(run(reading('x', 5.3, 'u'), [adult], {}).reason).toBe('needs_demographics');
  });
  test('age known and outside the only band → no_reference', () => {
    expect(run(reading('x', 5.3, 'u'), [adult], { ageYears: 70 }).reason).toBe('no_reference');
  });
});

describe('time context', () => {
  const fasting = ref({
    markerCode: 'g',
    unit: 'mg/dL',
    timeContext: 'fasting',
    tiers: GLUCOSE.tiers,
  });
  const post = ref({
    markerCode: 'g',
    unit: 'mg/dL',
    timeContext: 'post-meal',
    tiers: GLUCOSE.tiers,
  });
  const none = ref({ markerCode: 'g', unit: 'mg/dL', tiers: GLUCOSE.tiers });
  test('a lone row is used whatever its context', () => {
    expect(run(reading('g', 90, 'mg/dL'), [fasting]).referenceId).toBe(fasting.id);
  });
  test('a row with no context wins a tie', () => {
    expect(run(reading('g', 90, 'mg/dL'), [fasting, post, none]).referenceId).toBe(none.id);
  });
  test('rows that differ only by context cannot be told apart → needs_review', () => {
    expect(run(reading('g', 90, 'mg/dL'), [fasting, post]).reason).toBe('needs_review');
  });
});

describe('rows the engine will not place a value in', () => {
  test('needs_review row → no tier', () => {
    const r = run(reading('hba1c', 5.3, '%'), [{ ...HBA1C, reviewStatus: 'needs_review' }]);
    expect(r.tier).toBeNull();
    expect(r.reason).toBe('needs_review');
  });
  test('overlapping tiers marked ok are still refused', () => {
    const overlap = ref({
      markerCode: 'tc',
      unit: 'mg/dL',
      tiers: [t('sub_optimal', 150, 170), t('optimal', 160, 200), t('high', 201, null)],
    });
    expect(run(reading('tc', 180, 'mg/dL'), [overlap]).reason).toBe('needs_review');
  });
  test('qualitative marker → no numeric tier', () => {
    const urine = ref({
      markerCode: 'urinary_glucose',
      unit: 'mg/dL',
      kind: 'qualitative',
      tiers: [],
    });
    expect(run(reading('urinary_glucose', 1, 'mg/dL'), [urine]).reason).toBe('qualitative');
  });
  test('a value below a closed lowest bound has no tier, not the nearest one', () => {
    const closed = ref({
      markerCode: 'c',
      unit: 'u',
      tiers: [t('sub_optimal', 10, 19), t('optimal', 20, 30)],
    });
    expect(run(reading('c', 5, 'u'), [closed]).reason).toBe('no_reference');
  });
  test('marker with no row at all', () => {
    expect(run(reading('hba1c', 5.3, '%'), []).reason).toBe('no_reference');
  });
});

describe('units', () => {
  test('same unit never calls normalise', () => {
    let calls = 0;
    run(reading('hba1c', 5.3, '%'), [HBA1C], {}, () => {
      calls++;
      return null;
    });
    expect(calls).toBe(0);
  });
  test('unit spelling: case, space and micro sign are ignored', () => {
    expect(run(reading('fasting_insulin', 7, ' μu/ml '), [INSULIN]).tier).toBe('optimal');
    expect(sameUnit('mg/dL', 'MG/DL')).toBe(true);
    expect(sameUnit('mg/dL', 'mmol/L')).toBe(false);
  });
  test('a safe conversion is used and the compared value says so', () => {
    const r = run(reading('fasting_blood_sugar', 5.0, 'mmol/L'), [GLUCOSE], {}, glucoseMmol);
    expect(r.tier).toBe('optimal');
    expect(r.comparedUnit).toBe('mg/dL');
    expect(r.comparedValue).toBeCloseTo(90.08, 2);
  });
  test('no conversion known → unit_mismatch, never a guess', () => {
    const r = run(reading('fasting_blood_sugar', 5.0, 'mmol/L'), [GLUCOSE]);
    expect(r.tier).toBeNull();
    expect(r.reason).toBe('unit_mismatch');
  });
  test('a conversion that lands in a different unit than the row is unit_mismatch', () => {
    const wrong: Normalise = (_c, v) => ({ value: v, unit: 'g/L' });
    expect(run(reading('fasting_blood_sugar', 5.0, 'mmol/L'), [GLUCOSE], {}, wrong).reason).toBe(
      'unit_mismatch',
    );
  });
  test('a conversion returning NaN is unit_mismatch', () => {
    const bad: Normalise = () => ({ value: Number.NaN, unit: 'mg/dL' });
    expect(run(reading('fasting_blood_sugar', 5.0, 'mmol/L'), [GLUCOSE], {}, bad).reason).toBe(
      'unit_mismatch',
    );
  });
});

describe('the lab’s printed range', () => {
  const lab = { low: 4.0, high: 5.6, text: '4.0 - 5.6' };

  test('below it → low, decided by the lab', () => {
    const r = run(reading('hba1c', 3.9, '%', lab), [HBA1C]);
    expect(r.tier).toBe('low');
    expect(r.source).toBe('lab_printed');
    expect(r.labRange).toEqual(lab);
  });
  test('above it → high, decided by the lab', () => {
    const r = run(reading('hba1c', 5.8, '%', { ...lab, high: 5.6 }), [HBA1C]);
    expect(r.tier).toBe('high');
    expect(r.source).toBe('lab_printed');
  });
  test('lab says low although the sheet says Optimal — the lab wins', () => {
    const r = run(reading('hba1c', 5.3, '%', { low: 5.5, high: 6.0, text: '5.5 - 6.0' }), [HBA1C]);
    expect(r.tier).toBe('low');
    expect(r.source).toBe('lab_printed');
  });
  test('a lab-decided tier still carries the sheet’s Optimal band and distance', () => {
    const r = run(reading('hba1c', 5.8, '%', lab), [HBA1C]);
    expect(r.optimalBand).toEqual({ min: 5.2, max: 5.4, unit: '%' });
    expect(r.distanceToOptimal).toEqual({ direction: 'above', amount: 0.4, unit: '%' });
    expect(r.referenceId).toBe(HBA1C.id);
  });
  test('inside it → the sheet places the value more finely', () => {
    const r = run(reading('hba1c', 5.0, '%', lab), [HBA1C]);
    expect(r.tier).toBe('sub_optimal');
    expect(r.source).toBe('client_sheet');
    expect(r.labRange).toEqual(lab);
  });
  test('inside it and the sheet says High → the sheet’s finer tier is used', () => {
    const r = run(reading('hba1c', 5.8, '%', { low: 4.0, high: 6.0, text: '4.0 - 6.0' }), [HBA1C]);
    expect(r.tier).toBe('high');
    expect(r.source).toBe('client_sheet');
  });
  test('inside it with no sheet row → no tier, never an invented one, range still returned', () => {
    const r = run(
      reading('fructosamine', 240, 'µmol/L', { low: 205, high: 285, text: '205 - 285' }),
      [],
    );
    expect(r.tier).toBeNull();
    expect(r.reason).toBe('no_reference');
    expect(r.labRange).toEqual({ low: 205, high: 285, text: '205 - 285' });
  });
  test('outside it with no sheet row → the lab still decides, no band', () => {
    const r = run(
      reading('fructosamine', 300, 'µmol/L', { low: 205, high: 285, text: '205 - 285' }),
      [],
    );
    expect(r.tier).toBe('high');
    expect(r.source).toBe('lab_printed');
    expect(r.optimalBand).toBeNull();
    expect(r.distanceToOptimal).toBeNull();
    expect(r.referenceId).toBeNull();
  });
  test('one-sided range ("< 100")', () => {
    const one = { low: null, high: 100, text: '< 100' };
    expect(run(reading('x', 120, 'u', one), []).tier).toBe('high');
    expect(run(reading('x', 90, 'u', one), []).tier).toBeNull();
  });
  test('bounds are inclusive: a value on the line is inside', () => {
    expect(run(reading('hba1c', 5.6, '%', lab), [HBA1C]).source).toBe('client_sheet');
    expect(run(reading('hba1c', 4.0, '%', lab), [HBA1C]).source).toBe('client_sheet');
  });
  test('a range with no usable bound is ignored', () => {
    const empty = { low: null, high: null, text: 'see note' };
    const r = run(reading('hba1c', 5.3, '%', empty), [HBA1C]);
    expect(r.tier).toBe('optimal');
    expect(r.source).toBe('client_sheet');
  });
  test('the lab range is compared in the unit the lab printed, before any conversion', () => {
    const mmol = { low: 3.9, high: 5.5, text: '3.9 - 5.5' };
    const r = run(reading('fasting_blood_sugar', 7.0, 'mmol/L', mmol), [GLUCOSE], {}, glucoseMmol);
    expect(r.tier).toBe('high');
    expect(r.source).toBe('lab_printed');
    expect(r.comparedUnit).toBe('mmol/L');
    expect(r.distanceToOptimal?.unit).toBe('mg/dL');
  });
});

describe('inputs the engine will not guess at', () => {
  test('unmapped marker → no tier', () => {
    const r = run(reading(null, 5.3, '%'), [HBA1C]);
    expect(r.tier).toBeNull();
    expect(r.reason).toBe('unmapped_marker');
  });
  test('unmapped marker keeps the printed range for display', () => {
    const lab = { low: 1, high: 2, text: '1 - 2' };
    expect(run(reading(null, 5, 'u', lab), []).labRange).toEqual(lab);
  });
  test('NaN and Infinity → no tier, no throw', () => {
    expect(run(reading('hba1c', Number.NaN, '%'), [HBA1C]).tier).toBeNull();
    expect(run(reading('hba1c', Number.POSITIVE_INFINITY, '%'), [HBA1C]).reason).toBe(
      'no_reference',
    );
  });
  test('a no-tier result carries no source, value, band or reference', () => {
    const r = run(reading('hba1c', 5.3, '%'), []);
    expect(r).toEqual({
      tier: null,
      reason: 'no_reference',
      source: null,
      comparedValue: null,
      comparedUnit: null,
      distanceToOptimal: null,
      optimalBand: null,
      referenceId: null,
      labRange: null,
    });
  });
});

describe('selectReference', () => {
  test('equally specific rows resolve the same way every time', () => {
    const a = ref({ markerCode: 'd', unit: 'u', tiers: HBA1C.tiers });
    const b = ref({ markerCode: 'd', unit: 'u', tiers: HBA1C.tiers });
    const first = selectReference('d', [b, a], {});
    const second = selectReference('d', [a, b], {});
    expect(first).toEqual(second);
    expect('row' in first && first.row.id).toBe(a.id);
  });
});
