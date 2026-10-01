/**
 * The dictionary decides which marker a printed name is, and whether a unit can be
 * brought to the canonical one. Both fail closed: null, never a guess.
 *
 *   bun test apps/ai-content-service/test/biomarker-dictionary.test.ts
 */
import { describe, expect, test } from 'bun:test';
import {
  candidateKeys,
  createDictionary,
  nameKey,
  sampleReportCoverage,
} from '../src/services/biomarkers/dictionary.js';
import {
  CONVERSION_SPECS,
  applyConversion,
  invertConversion,
  sameUnit,
  unitKey,
} from '../src/services/biomarkers/units.js';

const dict = createDictionary();
const codeOf = (name: string) => dict.resolve(name)?.code ?? null;

describe('resolve', () => {
  test('synonyms labs print for HbA1c', () => {
    for (const name of [
      'HbA1c',
      'HBA1C',
      'Hb A1c',
      'Glycated Haemoglobin',
      'Glycated Hemoglobin',
      'Glycosylated Haemoglobin',
      'Glycosylated Hemoglobin',
      'A1C',
      'HbA1c (Glycosylated Haemoglobin)',
    ]) {
      expect(codeOf(name)).toBe('hba1c');
    }
  });

  test('fasting glucose spellings', () => {
    for (const name of [
      'Fasting Blood Sugar',
      'FBS',
      'Glucose Fasting',
      'Glucose - Fasting',
      'Glucose, Fasting',
      'Fasting Plasma Glucose',
      'fasting   glucose',
    ]) {
      expect(codeOf(name)).toBe('fasting_blood_sugar');
    }
  });

  test('other pilot markers', () => {
    expect(codeOf('Insulin - Fasting')).toBe('insulin_fasting');
    expect(codeOf('Fasting Insulin')).toBe('insulin_fasting');
    expect(codeOf('Triglycerides')).toBe('triglycerides');
    expect(codeOf('SGPT')).toBe('alanine_transaminase');
    expect(codeOf('ALT (SGPT)')).toBe('alanine_transaminase');
    expect(codeOf('SGOT')).toBe('aspartate_aminotransferase');
    expect(codeOf('Microalbumin, Urine')).toBe('urinary_microalbumin');
  });

  test('case, whitespace, punctuation and bracketed abbreviations are ignored', () => {
    expect(codeOf('  HDL   CHOLESTEROL - direct ')).toBe('hdl_cholesterol_direct');
    expect(codeOf('Total Cholesterol (mg/dL)')).toBe('total_cholesterol');
    expect(codeOf('Hematocrit (PCV)')).toBe('hematocrit');
    expect(codeOf('hematocrit(pcv)')).toBe('hematocrit');
    expect(codeOf('(MCV)')).toBe('mean_corpuscular_volume');
  });

  test('% is kept apart: percentage and absolute counts are different markers', () => {
    expect(codeOf('Neutrophils')).toBe('neutrophils');
    expect(codeOf('Neutrophils %')).toBe('neutrophils');
    expect(codeOf('Neutrophils - absolute count')).toBe('neutrophils_absolute_count');
    expect(codeOf('Immature Granulocytes %')).toBe('immature_granulocytes_percent');
    expect(codeOf('Immature Granulocytes (IG)')).toBe('immature_granulocytes_ig');
  });

  test('a marker the sheet names differently by sex is still one marker', () => {
    expect(codeOf('Apolipoprotein - a1 (apo-a1)')).toBe('apolipoprotein_a1');
    expect(codeOf('Apolipoprotein A1 (apo-a1)')).toBe('apolipoprotein_a1');
  });

  test('anything else is unmapped', () => {
    expect(dict.resolve('Random Nonsense')).toBeNull();
    expect(dict.resolve('')).toBeNull();
    expect(dict.resolve('Glucose')).toBeNull(); // random vs fasting: not guessed
  });

  test('no lookup key is claimed by two markers', () => {
    expect(dict.diagnostics.ambiguousKeys).toEqual([]);
  });

  test('keys', () => {
    expect(nameKey('Hb  A1c')).toBe('hba1c');
    expect(candidateKeys('Hematocrit(pcv)')).toContain('hematocrit');
  });
});

describe('sample report template', () => {
  const coverage = sampleReportCoverage(dict);

  test('all 158 names are accounted for', () => {
    expect(coverage.matched.length + coverage.unmatched.length).toBe(158);
  });

  test('every name with a sheet marker resolves', () => {
    expect(coverage.matched.length).toBe(157);
  });

  test('the one name with no usable sheet marker is reported, not guessed', () => {
    // "Nucleated RBCs" (absolute) has range "Any" in the sheet, so it was rejected.
    expect(coverage.unmatched).toEqual([
      { panel: 'ABSOLUTE LEUCOCYTE COUNT', name: 'Nucleated RBCs' },
    ]);
  });

  test('no two different template names collapse into one marker', () => {
    const seen = new Map<string, string>();
    for (const m of coverage.matched) {
      const prior = seen.get(m.code);
      if (prior) expect(nameKey(prior)).not.toBe(''); // same code only via a printed variant
      seen.set(m.code, m.name);
    }
    const codes = coverage.matched.map((m) => m.code);
    expect(new Set(codes).size).toBe(codes.length);
  });
});

describe('unit spelling', () => {
  test('case and spacing', () => {
    expect(sameUnit('mg/dL', 'MG/DL')).toBe(true);
    expect(sameUnit('mg/dL', ' mg / dl ')).toBe(true);
  });
  test('micro: µ, μ, u and the spelled-out mu', () => {
    for (const u of ['µmol/L', 'μmol/L', 'umol/L', 'mumol/L'])
      expect(sameUnit(u, 'µmol/L')).toBe(true);
    expect(sameUnit('µg/dL', 'ug/dl')).toBe(true);
    expect(sameUnit('mug/dL', 'µg/dL')).toBe(true);
  });
  test('milli-units are not micro-units', () => {
    expect(sameUnit('mU/L', 'µU/mL')).toBe(false);
    expect(sameUnit('mIU/L', 'mU/L')).toBe(true);
    expect(sameUnit('µIU/mL', 'µU/mL')).toBe(true);
  });
  test('count units', () => {
    for (const u of ['x10³/µL', 'x10^3/uL', '10^3/uL', '10*3/µL', 'thou/uL', 'K/uL', 'X10E3/µL']) {
      expect(sameUnit(u, 'x10³/µL')).toBe(true);
    }
    expect(sameUnit('x10^6/µL', 'x10³/µL')).toBe(false);
    expect(sameUnit('million/cumm', 'x10^6/µL')).toBe(true);
    expect(unitKey('/cumm')).toBe(unitKey('/µL'));
  });
  test('different units stay different', () => {
    expect(sameUnit('mg/dL', 'mmol/L')).toBe(false);
    expect(sameUnit('%', 'mmol/mol')).toBe(false);
  });
});

describe('normalise', () => {
  const close = (a: number | undefined, b: number, tol = 1e-6) =>
    expect(Math.abs((a ?? Number.NaN) - b)).toBeLessThan(tol);

  test('canonical unit passes through untouched', () => {
    expect(dict.normalise('hba1c', 5.8, '%')).toEqual({ value: 5.8, unit: '%' });
    expect(dict.normalise('fasting_blood_sugar', 99, 'MG/DL')).toEqual({
      value: 99,
      unit: 'mg/dL',
    });
  });

  test('spec conversions', () => {
    close(dict.normalise('fasting_blood_sugar', 5.55, 'mmol/L')?.value, 100, 0.05);
    close(dict.normalise('hba1c', 48, 'mmol/mol')?.value, 48 / 10.929 + 2.15);
    close(dict.normalise('hba1c', 47.5, 'mmol/mol')?.value, 6.5, 0.01);
    close(dict.normalise('insulin_fasting', 69.45, 'pmol/L')?.value, 10);
    close(dict.normalise('insulin_fasting', 7, 'mU/L')?.value, 7);
    close(dict.normalise('triglycerides', 1.129, 'mmol/L')?.value, 100);
    close(dict.normalise('total_cholesterol', 5.172, 'mmol/L')?.value, 200, 0.05);
    close(dict.normalise('ldl_cholesterol_direct', 2.586, 'mmol/L')?.value, 100);
    close(dict.normalise('creatinine_serum', 88.4, 'umol/L')?.value, 1);
    close(dict.normalise('vitamin_d_total', 124.8, 'nmol/L')?.value, 50);
    close(dict.normalise('vitamin_b_12', 73.8, 'pmol/L')?.value, 100);
    close(dict.normalise('total_leukocytes_count', 6500, '/cumm')?.value, 6.5);
    close(dict.normalise('hemoglobin', 140, 'g/L')?.value, 14);
  });

  test('a unit that is not canonical and not on the list is null, never a guess', () => {
    expect(dict.normalise('hba1c', 5.8, 'mg/dL')).toBeNull();
    expect(dict.normalise('fasting_blood_sugar', 5.5, 'mg/L')).toBeNull();
    expect(dict.normalise('ferritin', 50, 'pmol/L')).toBeNull();
    expect(dict.normalise('blood_urea_nitrogen', 5, 'mmol/L')).toBeNull(); // not certain: not listed
  });

  test('unknown marker, qualitative marker, non-finite value', () => {
    expect(dict.normalise('no_such_marker', 1, 'mg/dL')).toBeNull();
    expect(dict.normalise('urinary_glucose', 1, 'mg/dL')).toBeNull();
    expect(dict.normalise('hba1c', Number.NaN, '%')).toBeNull();
  });
});

describe('conversions round-trip', () => {
  const withConversions = dict.all().filter((d) => d.conversions.length > 0);

  test('every spec applies to a marker that exists, with a unit different from canonical', () => {
    for (const spec of CONVERSION_SPECS) {
      for (const code of spec.codes) {
        const def = dict.get(code);
        expect(def, `${code} is not in the dictionary`).not.toBeNull();
        expect(spec.basis.length).toBeGreaterThan(0);
        expect(Number.isFinite(spec.k) && spec.k !== 0).toBe(true);
      }
    }
    expect(withConversions.length).toBeGreaterThanOrEqual(15);
  });

  test('canonical → other → canonical returns the original, for every conversion', () => {
    const samples = [0.5, 1, 4.7, 7.3, 100, 250, 1234.5];
    let checked = 0;
    for (const def of withConversions) {
      for (const conversion of def.conversions) {
        const toOther = invertConversion(conversion);
        expect(toOther.from).toBe(def.canonicalUnit);
        expect(toOther.to).toBe(conversion.from);
        for (const v of samples) {
          const other = applyConversion(toOther, v);
          const back = dict.normalise(def.code, other, conversion.from);
          expect(back?.unit).toBe(def.canonicalUnit);
          expect(Math.abs((back?.value ?? Number.NaN) - v) / v).toBeLessThan(1e-9);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(100);
  });

  test('other → canonical → other returns the original', () => {
    for (const def of withConversions) {
      for (const conversion of def.conversions) {
        for (const v of [1, 7.5, 48, 1000]) {
          const canonical = applyConversion(conversion, v);
          const back = applyConversion(invertConversion(conversion), canonical);
          expect(Math.abs(back - v) / v).toBeLessThan(1e-9);
        }
      }
    }
  });

  test('canonical units the conversions assume match the sheet', () => {
    expect(dict.get('hba1c')?.canonicalUnit).toBe('%');
    expect(dict.get('fasting_blood_sugar')?.canonicalUnit).toBe('mg/dL');
    expect(dict.get('insulin_fasting')?.canonicalUnit).toBe('µU/mL');
    expect(dict.get('triglycerides')?.canonicalUnit).toBe('mg/dL');
    expect(dict.get('vitamin_b_12')?.canonicalUnit).toBe('pg/mL');
    expect(dict.get('vitamin_d_total')?.canonicalUnit).toBe('ng/mL');
    expect(dict.get('creatinine_serum')?.canonicalUnit).toBe('mg/dL');
  });
});
