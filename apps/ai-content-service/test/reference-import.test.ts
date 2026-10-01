/**
 * The client's reference sheet must come in exactly as given, or be refused with a
 * reason. A tier invented to make a row load is a clinical error.
 *
 *   bun test apps/ai-content-service/test/reference-import.test.ts
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import seed from '../src/db/reference-data/biomarker-reference.seed.json';
import {
  type ReferenceSeedRow,
  buildReport,
  parseCsv,
  parseRangeToken,
  parseReferenceCsv,
  slugMarkerName,
} from '../src/services/biomarkers/reference-import.js';
import { tierFor, validateTiers } from '../src/services/biomarkers/tiers.js';

const CSV = fileURLToPath(
  new URL(
    '../../../../prep/client-documents/week9-inputs/biomarkerreferences.csv',
    import.meta.url,
  ),
);
const haveCsv = existsSync(CSV);
const real = haveCsv ? parseReferenceCsv(readFileSync(CSV)) : { rows: [], rejected: [] };

const rowsOf = (code: string, rows: ReferenceSeedRow[] = real.rows) =>
  rows.filter((r) => r.markerCode === code);

describe('parseCsv', () => {
  test('semicolons, CRLF, doubled quotes and a semicolon inside quotes', () => {
    const out = parseCsv('"a";"b ; c";NULL\r\n"1";"say ""hi""";x\r\n');
    expect(out).toEqual([
      ['a', 'b ; c', 'NULL'],
      ['1', 'say "hi"', 'x'],
    ]);
  });
});

describe('parseRangeToken', () => {
  test('exclusive bounds move one storage step (0.0001) inward, whatever the printed decimals', () => {
    expect(parseRangeToken('<4.7')).toEqual({ min: null, max: 4.6999 });
    expect(parseRangeToken('>5.6')).toEqual({ min: 5.6001, max: null });
    expect(parseRangeToken('>12')).toEqual({ min: 12.0001, max: null });
    expect(parseRangeToken('<150')).toEqual({ min: null, max: 149.9999 });
    expect(parseRangeToken('<0.10')).toEqual({ min: null, max: 0.0999 });
  });
  test('inclusive bounds are kept as written', () => {
    expect(parseRangeToken('≤5')).toEqual({ min: null, max: 5 });
    expect(parseRangeToken('<=5')).toEqual({ min: null, max: 5 });
    expect(parseRangeToken('≥7.5')).toEqual({ min: 7.5, max: null });
    expect(parseRangeToken('>= 7.5')).toEqual({ min: 7.5, max: null });
  });
  test('every dash the sheet uses, including a mis-decoded one', () => {
    expect(parseRangeToken('4.7–5.1')).toEqual({ min: 4.7, max: 5.1 });
    expect(parseRangeToken('60-90')).toEqual({ min: 60, max: 90 });
    expect(parseRangeToken('1�5')).toEqual({ min: 1, max: 5 });
    expect(parseRangeToken('1?5')).toEqual({ min: 1, max: 5 });
  });
  test('a lone number is that number; words are unreadable', () => {
    expect(parseRangeToken('0')).toEqual({ min: 0, max: 0 });
    expect(parseRangeToken('Any')).toBeNull();
    expect(parseRangeToken('—')).toBeNull();
  });
});

describe('slugMarkerName', () => {
  test('stable codes', () => {
    expect(slugMarkerName('HbA1c')).toBe('hba1c');
    expect(slugMarkerName('Hematocrit(pcv)')).toBe('hematocrit');
    expect(slugMarkerName('Lipoprotein (a) [Lp(a)]')).toBe('lipoprotein_a_lp_a');
    expect(slugMarkerName('% Transferrin Saturation')).toBe('percent_transferrin_saturation');
    expect(slugMarkerName('17-Hydroxyprogesterone')).toBe('m_17_hydroxyprogesterone');
    expect(slugMarkerName('Apolipoprotein - a1 (apo-a1)')).toBe('apolipoprotein_a1');
    expect(slugMarkerName('Apolipoprotein A1 (apo-a1)')).toBe('apolipoprotein_a1');
  });
});

describe.skipIf(!haveCsv)('the client sheet', () => {
  test('every row is either loaded or listed as rejected', () => {
    expect(real.rows.length + real.rejected.length).toBe(170);
    const report = buildReport(real);
    expect(report.total).toBe(170);
    expect(report.ok + report.needsReview + report.rejected).toBe(170);
  });

  test('real counts', () => {
    const report = buildReport(real);
    expect(report.ok).toBe(96);
    expect(report.needsReview).toBe(73);
    expect(report.rejected).toBe(1);
    expect(real.rejected[0]?.markerName).toBe('Nucleated RBCs');
    expect(real.rejected[0]?.reason).toContain('Any');
  });

  test('dashes are repaired: HbA1c reads cleanly and loads ok', () => {
    const [a1c] = rowsOf('hba1c');
    expect(a1c?.reviewStatus).toBe('ok');
    expect(a1c?.unit).toBe('%');
    expect(a1c?.tiers).toEqual([
      { tier: 'low', min: null, max: 4.6999 },
      { tier: 'sub_optimal', min: 4.7, max: 5.1 },
      { tier: 'optimal', min: 5.2, max: 5.4 },
      { tier: 'above_optimal', min: 5.5, max: 5.6 },
      { tier: 'high', min: 5.6001, max: null },
    ]);
    // The units survive the Windows-1252 decode.
    expect(rowsOf('homocysteine')[0]?.unit).toBe('µmol/L');
    expect(rowsOf('total_leukocytes_count')[0]?.unit).toBe('x10³/µL');
  });

  test('known overlaps and gaps are flagged, never fixed', () => {
    for (const row of [
      ...rowsOf('total_cholesterol'),
      ...rowsOf('homocysteine'),
      ...rowsOf('apolipoprotein_a1').filter((r) => r.sex === 'female'),
    ]) {
      expect(row.reviewStatus).toBe('needs_review');
      expect(row.reviewNote).toBeTruthy();
      // The tiers stay exactly as the sheet gave them for the reviewer to see.
      expect(row.tiers.length).toBeGreaterThan(0);
    }
    expect(rowsOf('total_cholesterol')[0]?.reviewNote).toContain('overlaps');
    expect(rowsOf('homocysteine')[0]?.reviewNote).toContain('Optimal 5–8');
    expect(rowsOf('apolipoprotein_a1').find((r) => r.sex === 'female')?.reviewNote).toContain(
      'gap',
    );
  });

  test('"<N optimal" lipid rows are flagged, not interpreted', () => {
    expect(rowsOf('triglycerides')[0]?.reviewStatus).toBe('needs_review');
    expect(rowsOf('ldl_cholesterol_direct')[0]?.reviewStatus).toBe('needs_review');
  });

  test('urine Absent/Present rows are qualitative, never numeric', () => {
    const glucose = rowsOf('urinary_glucose')[0];
    expect(glucose?.kind).toBe('qualitative');
    expect(glucose?.tiers).toEqual([]);
    expect(glucose?.qualitativeLabels).toEqual(['Absent', 'Present']);
    expect(real.rows.filter((r) => r.kind === 'qualitative').length).toBe(22);
  });

  test('scales outside the five tier names, and unpairable rows, wait for a clinician', () => {
    const lead = rowsOf('lead')[0];
    expect(lead?.reviewStatus).toBe('needs_review');
    expect(lead?.tiers).toEqual([]);
    expect(lead?.reviewNote).toContain('outside the five-tier names');
    expect(lead?.labReference).toBe('<25 µg/L');
    const bilirubin = rowsOf('bilirubin_direct')[0];
    expect(bilirubin?.reviewNote).toContain('4 tier labels but 5 ranges');
  });

  test('sex, age and time-context variants share one code', () => {
    expect(
      rowsOf('hdl_cholesterol_direct')
        .map((r) => r.sex)
        .sort(),
    ).toEqual(['female', 'male']);
    expect(
      rowsOf('cortisol')
        .map((r) => r.timeContext)
        .sort(),
    ).toEqual(['AM', 'PM']);
    expect(rowsOf('bilirubin_total')[0]).toMatchObject({ ageMinYears: 18, ageMaxYears: null });
    // The male and female apolipoprotein A1 rows are named differently on the sheet.
    expect(rowsOf('apolipoprotein_a1').length).toBe(2);
  });

  test('a code never names two things: code + variant is unique', () => {
    const keys = real.rows.map(
      (r) => `${r.markerCode}|${r.sex}|${r.ageMinYears}|${r.ageMaxYears}|${r.timeContext}`,
    );
    expect(new Set(keys).size).toBe(keys.length);
    expect(real.rows.every((r) => /^[a-z][a-z0-9_]*$/.test(r.markerCode))).toBe(true);
    expect(rowsOf('urinary_leucocytes_urine').length).toBe(1);
  });

  test('the shipped seed JSON is exactly what the sheet produces', () => {
    expect(seed.rows).toEqual(JSON.parse(JSON.stringify(real.rows)));
    expect(seed.rejected).toEqual(JSON.parse(JSON.stringify(real.rejected)));
  });
});

describe('the shipped seed JSON on its own', () => {
  test('has the counts the sheet gave, and every needs_review row carries a reason', () => {
    expect(seed.rows.length).toBe(169);
    for (const r of seed.rows as ReferenceSeedRow[]) {
      if (r.reviewStatus === 'needs_review') expect(r.reviewNote).toBeTruthy();
      if (r.reviewStatus === 'ok') expect(r.reviewNote).toBeNull();
    }
  });
});

describe('exclusive bounds leave no gap a value can fall into', () => {
  const seeded = seed.rows as ReferenceSeedRow[];
  const tiersOf = (code: string) => seeded.find((r) => r.markerCode === code)?.tiers ?? [];

  test('insulin: 12.5 and 12.05 are High, 12 is Above Optimal', () => {
    const tiers = tiersOf('insulin_fasting');
    expect(tierFor(12.5, tiers)?.tier).toBe('high');
    expect(tierFor(12.05, tiers)?.tier).toBe('high');
    expect(tierFor(12.0001, tiers)?.tier).toBe('high');
    expect(tierFor(12, tiers)?.tier).toBe('above_optimal');
    expect(tierFor(2.99, tiers)?.tier).toBe('low');
    expect(tierFor(3, tiers)?.tier).toBe('sub_optimal');
  });

  test('HbA1c: 5.65 is High, 5.6 Above Optimal, 4.69 Low, 4.7 Sub-Optimal', () => {
    const tiers = tiersOf('hba1c');
    expect(tierFor(5.65, tiers)?.tier).toBe('high');
    expect(tierFor(5.6, tiers)?.tier).toBe('above_optimal');
    expect(tierFor(5.55, tiers)?.tier).toBe('above_optimal');
    expect(tierFor(4.69, tiers)?.tier).toBe('low');
    expect(tierFor(4.7, tiers)?.tier).toBe('sub_optimal');
  });

  test('every seeded < / > boundary is exactly one storage step from its neighbour', () => {
    let boundaries = 0;
    for (const row of seeded.filter((r) => r.kind === 'numeric' && r.reviewStatus === 'ok')) {
      expect(validateTiers(row.tiers)).toEqual([]);
      const sorted = [...row.tiers].sort(
        (a, b) => (a.min ?? Number.NEGATIVE_INFINITY) - (b.min ?? Number.NEGATIVE_INFINITY),
      );
      for (let i = 0; i < sorted.length - 1; i++) {
        const lower = sorted[i];
        const upper = sorted[i + 1];
        if (lower?.max === null || upper?.min === null || !lower || !upper) continue;
        const gap = Math.round((upper.min - lower.max) * 10000);
        const isExclusiveEdge =
          (lower.min === null && String(lower.max).split('.')[1]?.length === 4) ||
          (upper.max === null && String(upper.min).split('.')[1]?.length === 4);
        if (isExclusiveEdge) {
          // < / > edge: no storable value (4 decimals) can sit between the two tiers.
          expect(gap).toBe(1);
          boundaries++;
        }
      }
    }
    expect(boundaries).toBeGreaterThan(100);
  });

  test('a value at 4-decimal precision between adjacent seeded tiers at a < / > edge is never unplaced', () => {
    for (const row of seeded.filter((r) => r.kind === 'numeric' && r.reviewStatus === 'ok')) {
      const sorted = [...row.tiers].sort(
        (a, b) => (a.min ?? Number.NEGATIVE_INFINITY) - (b.min ?? Number.NEGATIVE_INFINITY),
      );
      const first = sorted[0];
      const last = sorted[sorted.length - 1];
      if (first && first.min === null && first.max !== null) {
        const v = first.max + 0.00005;
        // Strictly inside the would-be gap: must land in a real tier, deterministically.
        expect(tierFor(v, row.tiers)).not.toBeNull();
      }
      if (last && last.max === null && last.min !== null) {
        expect(tierFor(last.min + 0.00005, row.tiers)?.tier).toBe(last.tier);
        expect(tierFor(last.min - 0.00005, row.tiers)).not.toBeNull();
      }
    }
  });
});
