/**
 * Real-world lab report layouts, read by the rule-based parser alone.
 *
 * The five PDFs in test/fixtures/real-layouts are public sample templates from a
 * lab-software vendor (fictitious patient). They are what labs actually print:
 * a flag column between the result and the range, a method line under each test,
 * wrapped names, one-sided ranges, interpretation grids below the table, a
 * watermark across the rows, and a result drawn on a different line from its name.
 *
 * The PDF text goes through the real text-layer extractor and the real
 * dictionary, so the reading-order fix is tested end to end.
 *
 *   bun test apps/ai-content-service/test/biomarker-real-layouts.test.ts
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDictionary } from '../src/services/biomarkers/dictionary.js';
import { parsePages } from '../src/services/biomarkers/parser.js';
import {
  SNIPPET_LINE_WINDOW,
  checkReading,
  snippetInPage,
} from '../src/services/biomarkers/shared-checks.js';
import { readTextLayer } from '../src/services/report-reader/pdf.js';
import { linesFromPositions } from '../src/services/report-reader/pdf.js';
import { page as pageOf } from './fixtures/biomarkers/pages.js';
import { stubDictionary } from './fixtures/biomarkers/stub-dictionary.js';

/** One page from an options bag: the fixture helper takes the page number and text positionally. */
const page = (o: {
  text: string;
  method?: 'text_layer' | 'ocr';
  ocrConfidence?: number | null;
  tables?: { rows: string[][] }[];
}) =>
  pageOf(1, o.text, {
    method: o.method ?? 'text_layer',
    ocrConfidence: o.ocrConfidence ?? null,
    tables: o.tables ?? [],
  });

const DIR = join(import.meta.dir, 'fixtures', 'real-layouts');
const dictionary = getDictionary();

type Expected = {
  printed: string;
  raw: string;
  unit: string;
  code: string;
  range: string;
  low: number | null;
  high: number | null;
};

const row = (
  printed: string,
  raw: string,
  code: string,
  range: string,
  low: number | null,
  high: number | null,
  unit = 'mg/dL',
): Expected => ({ printed, raw, unit, code, range, low, high });

/** What is printed in each PDF: 15 values in all. */
const GROUND_TRUTH: Record<string, Expected[]> = {
  'drlogy-fbs': [
    row('GLUCOSE, FASTING', '245.00', 'fasting_blood_sugar', '70.00 - 100.00', 70, 100),
  ],
  'drlogy-fpg-abnormal': [
    row('GLUCOSE, FASTING', '315.00', 'fasting_blood_sugar', '70.00 - 100.00', 70, 100),
  ],
  'drlogy-hba1c': [
    row('GLYCOSYLATED HEMOGLOBIN, HbA1c', '8.90', 'hba1c', '< 5.70', null, 5.7, '%'),
  ],
  'drlogy-lipid-normal': [
    row('Cholesterol Total', '150.00', 'total_cholesterol', '< 200.00', null, 200),
    row('Triglycerides', '100.00', 'triglycerides', '< 150.00', null, 150),
    row('HDL Cholesterol', '50.00', 'hdl_cholesterol_direct', '> 40.00', 40, null),
    row('LDL Cholesterol', '80.00', 'ldl_cholesterol_direct', '< 100.00', null, 100),
    row('VLDL Cholesterol', '20.00', 'vldl_cholesterol', '< 30.00', null, 30),
    row('Non-HDL Cholesterol', '100.00', 'non_hdl_cholesterol', '< 130.00', null, 130),
  ],
  // The result for Triglycerides and HDL is drawn on a different line from the name.
  'drlogy-lipid': [
    row('Cholesterol Total', '250.00', 'total_cholesterol', '< 200.00', null, 200),
    row('Triglycerides', '100.00', 'triglycerides', '< 150.00', null, 150),
    row('HDL Cholesterol', '50.00', 'hdl_cholesterol_direct', '> 40.00', 40, null),
    row('LDL Cholesterol', '190.00', 'ldl_cholesterol_direct', '< 100.00', null, 100),
    row('VLDL Cholesterol', '10.00', 'vldl_cholesterol', '< 30.00', null, 30),
    row('Non-HDL Cholesterol', '100.00', 'non_hdl_cholesterol', '< 130.00', null, 130),
  ],
};

async function parsePdf(name: string) {
  const layer = await readTextLayer(new Uint8Array(readFileSync(join(DIR, `${name}.pdf`))));
  const text = layer.pages[0] as string;
  const [parsed] = parsePages(
    [page({ text, method: 'text_layer', ocrConfidence: null, tables: [] })],
    dictionary,
  ).pages;
  return { text, parsed: parsed as NonNullable<typeof parsed> };
}

describe('five real report layouts, parser only, from the PDF text layer', () => {
  for (const [name, expected] of Object.entries(GROUND_TRUTH)) {
    test(`${name}: every printed value, exactly, and nothing else`, async () => {
      const { parsed } = await parsePdf(name);
      expect(parsed.readable).toBe(true);
      expect(parsed.reason).toBeNull();
      expect(parsed.readings.length).toBe(expected.length);
      for (const want of expected) {
        const got = parsed.readings.find(
          (r) => r.printedName === want.printed && r.rawValue === want.raw,
        );
        expect(got).toBeDefined();
        expect(got?.unit).toBe(want.unit);
        expect(got?.markerCode).toBe(want.code);
        expect(got?.comparator).toBe('=');
        expect(got?.labRange?.text).toBe(want.range);
        expect(got?.labRange?.low).toBe(want.low);
        expect(got?.labRange?.high).toBe(want.high);
        expect(got?.uncertain).toBe(false);
      }
    });

    test(`${name}: the page does not need the model fallback`, async () => {
      const { parsed } = await parsePdf(name);
      expect(parsed.readable).toBe(true);
      expect(parsed.understoodShare).toBeGreaterThanOrEqual(0.7);
      expect(parsed.unassignedNumericLines.length).toBeLessThanOrEqual(1);
    });

    test(`${name}: every snippet is on the page and carries its value (the shared checks)`, async () => {
      const { text, parsed } = await parsePdf(name);
      for (const r of parsed.readings) {
        expect(checkReading(r, text)).toEqual({ ok: true });
      }
    });
  }

  test('15 values in all, read by the parser alone', async () => {
    let total = 0;
    for (const name of Object.keys(GROUND_TRUTH))
      total += (await parsePdf(name)).parsed.readings.length;
    expect(total).toBe(15);
  });

  test('no false reading from letterhead, ids, dates, interpretation grids, notes or footers', async () => {
    for (const name of Object.keys(GROUND_TRUTH)) {
      const { parsed } = await parsePdf(name);
      const names = parsed.readings.map((r) => r.printedName.toLowerCase());
      for (const bad of [
        'age',
        'uhid',
        'pid',
        'page',
        'goal',
        'target',
        'optimal',
        'borderline',
        'diabetes:',
      ]) {
        expect(names.some((n) => n.includes(bad))).toBe(false);
      }
      // The value 0123456789 (a phone number) and 202X dates are never values.
      expect(parsed.readings.some((r) => r.value > 100000)).toBe(false);
    }
  });

  test('the flag word is not kept as the range, and the flag column is skipped', async () => {
    const { parsed } = await parsePdf('drlogy-fbs');
    const [r] = parsed.readings;
    expect(r?.labRange?.text).toBe('70.00 - 100.00');
    expect(r?.labRange?.text).not.toMatch(/high/i);
  });

  test('a result drawn on another line is joined, and the snippet is the lines it spans', async () => {
    const { parsed } = await parsePdf('drlogy-lipid');
    const tg = parsed.readings.find((r) => r.printedName === 'Triglycerides');
    expect(tg?.rawValue).toBe('100.00');
    expect(tg?.snippet).toContain('Triglycerides');
    expect(tg?.snippet).toContain('100.00');
    // Joined values are less certain than a value on its own line.
    const total = parsed.readings.find((r) => r.printedName === 'Cholesterol Total');
    expect((tg?.confidence ?? 1) < (total?.confidence ?? 0)).toBe(true);
  });
});

describe('text the old extractor produced (content-stream order)', () => {
  const stored = JSON.parse(readFileSync(join(DIR, 'drlogy-sample-pages.json'), 'utf8')) as {
    title: string;
    text: string;
  }[];

  test('is never read with a method name as the marker; the page goes to the fallback instead', () => {
    for (const p of stored) {
      const [out] = parsePages(
        [page({ text: p.text, method: 'text_layer', tables: [] })],
        dictionary,
      ).pages;
      for (const r of out?.readings ?? []) {
        expect(r.printedName).not.toMatch(/^(?:hexokinase|hplc|spectrophotometry|calculated)/i);
        // Whatever it kept must still be correct and traceable.
        expect(checkReading(r, p.text)).toEqual({ ok: true });
      }
      if (/hba1c|fpg|lipid/.test(p.title)) expect(out?.readable).toBe(false);
    }
  });
});

describe('the row shapes real labs print', () => {
  const read = (text: string) =>
    parsePages([page({ text, method: 'text_layer', tables: [] })], dictionary).pages[0];

  test('value, flag, range, unit — the range sits before the unit', () => {
    const p = read('HbA1c  8.9  High  < 5.7  %');
    expect(p?.readings[0]).toMatchObject({
      rawValue: '8.9',
      unit: '%',
      labRange: { low: null, high: 5.7, text: '< 5.7' },
    });
  });

  test('two-word flags: Very High, Borderline High', () => {
    const a = read('Fasting Blood Sugar  245  Very High  70 - 100  mg/dL');
    expect(a?.readings[0]).toMatchObject({ rawValue: '245', labRange: { low: 70, high: 100 } });
    const b = read('Triglycerides  180  Borderline High  < 150  mg/dL');
    expect(b?.readings[0]).toMatchObject({ rawValue: '180', labRange: { low: null, high: 150 } });
  });

  test('the old order still works: value, unit, range', () => {
    const p = read('HbA1c  5.4  %  4.0 - 5.6');
    expect(p?.readings[0]).toMatchObject({
      rawValue: '5.4',
      unit: '%',
      labRange: { low: 4, high: 5.6 },
    });
  });

  test('one-sided ranges, either direction', () => {
    const lt = read('LDL Cholesterol  80  Normal  < 100  mg/dL');
    expect(lt?.readings[0]?.labRange).toEqual({ low: null, high: 100, text: '< 100' });
    const gt = read('HDL Cholesterol  50  Normal  > 40  mg/dL');
    expect(gt?.readings[0]?.labRange).toEqual({ low: 40, high: null, text: '> 40' });
    const tight = read('Total Cholesterol  150  <200  mg/dL');
    expect(tight?.readings[0]?.labRange?.high).toBe(200);
  });

  test('a method line under the name is not part of the name or a reading', () => {
    const p = read(
      'Triglycerides  100  Normal  < 150  mg/dL\nSpectrophotometry\nHDL Cholesterol  50  Normal  > 40  mg/dL\nCalculated',
    );
    expect(p?.readings.map((r) => r.printedName)).toEqual(['Triglycerides', 'HDL Cholesterol']);
  });

  test('a method word standing where the name should be is refused, not stored as the marker', () => {
    const p = read('Spectrophotometry  150  Normal  < 200  mg/dL');
    expect(p?.readings).toHaveLength(0);
    expect(p?.unassignedNumericLines).toHaveLength(1);
    expect(p?.readable).toBe(false);
  });

  test('a wrapped name: GLUCOSE, FASTING, / PLASMA', () => {
    const p = read(
      'GLUCOSE, FASTING,  245.00  Very High  70.00 - 100.00  mg/dL\nPLASMA\nHexokinase',
    );
    expect(p?.readings).toHaveLength(1);
    expect(p?.readings[0]).toMatchObject({
      printedName: 'GLUCOSE, FASTING',
      markerCode: 'fasting_blood_sugar',
    });
  });

  test('a result on the line below the name (centred in a tall row), with a method word before it', () => {
    const p = read(
      'Triglycerides  < 150.00  mg/dL\nSpectrophotometry  100.00\nVLDL Cholesterol  10.00  < 30.00  mg/dL',
    );
    expect(p?.readings.map((r) => [r.printedName, r.rawValue])).toEqual([
      ['Triglycerides', '100.00'],
      ['VLDL Cholesterol', '10.00'],
    ]);
  });

  test('a result two lines below, with the method line between', () => {
    const p = read('HDL Cholesterol  > 40.00  mg/dL\nCalculated\n50.00');
    expect(p?.readings[0]).toMatchObject({ rawValue: '50.00', labRange: { low: 40, high: null } });
  });

  test('a genuine "< value" result is kept when no result is drawn nearby', () => {
    const p = read('Troponin I  < 0.5  ng/mL');
    expect(p?.readings[0]).toMatchObject({ comparator: '<', rawValue: '<0.5' });
  });

  test('a lone number that follows a NAMED row is not taken as the result of the row above', () => {
    // "Triglycerides < 150 mg/dL" followed by another named row: nothing to join.
    const p = read('Triglycerides  < 150  mg/dL\nLDL Cholesterol  80  Normal  < 100  mg/dL');
    const tg = p?.readings.find((r) => r.printedName === 'Triglycerides');
    expect(tg?.comparator).toBe('<');
    expect(p?.readings.find((r) => r.printedName === 'LDL Cholesterol')?.rawValue).toBe('80');
  });
});

describe('interpretation tables and prose are understood, and are not results', () => {
  const read = (text: string) =>
    parsePages([page({ text, method: 'text_layer', tables: [] })], dictionary).pages[0];

  const GRID = [
    'Non diabetic adults >=18 years  <5.7',
    'At risk (Prediabetes)  5.7 - 6.4',
    'Diabetes  >= 6.5',
    'Optimal  < 40  < 100  < 150',
    'Above Optimal  < 200  100 - 129',
    'Borderline High  200 - 239  130 - 159  150 - 199',
    'High  > 240  < 60  160 - 189  200 - 499',
    'Very High  > 190  > 500',
    '70.00 - 99.00  Normal',
    'Over 126.00  Diabetes',
    'Under 55.00  Hypoglycemia/dangerously low',
    'Age > 19 years',
    'Goal of therapy: < 7.0',
    'Therapeutic goals for glycemic control  Action suggested: > 8.0',
    'NLA - 2014  Total Cholesterol',
  ];
  for (const line of GRID) {
    test(`not a reading, not a stray line: ${line}`, () => {
      const p = read(line);
      expect(p?.readings).toHaveLength(0);
      expect(p?.unassignedNumericLines).toHaveLength(0);
    });
  }

  const PROSE = [
    '2. Target goals of < 7.0 % may be beneficial in patients with short duration of diabetes, long life expectancy and no',
    'range is usually considered to be less than 100 mg/dL.',
    'Diabetes: Fasting Plasma Glucose levels of 126 mg/dL or higher on two separate occasions are consistent with the diagnosis of diabetes.',
    'Impaired Fasting Glucose (IFG): Fasting Plasma Glucose levels between 100 and 125 mg/dL may be indicative of impaired fasting glucose',
    'Three serial samples 1 week apart are recommended for',
  ];
  for (const line of PROSE) {
    test(`prose is not read as a result: ${line.slice(0, 60)}…`, () => {
      const p = read(line);
      expect(p?.readings).toHaveLength(0);
      expect(p?.unassignedNumericLines).toHaveLength(0);
    });
  }

  test('letterhead numbers, ids and dates are not values', () => {
    const p = read(
      [
        'DRLOGY PATHOLOGY LAB  0123456789 | 0912345678',
        '105 -108, SMART VISION COMPLEX, HEALTHCARE ROAD, MUMBAI - 689578',
        'Registered on: 02:31 PM 02 Dec, 2X',
        'Generated on : 02 Dec, 202X 05:00 PM  Page 1 of 1',
        'PID : 555  Ref. By: Dr. Hiren Shah  Reported on: 04:35 PM 02 Dec, 2X',
        'Age : 21 Years',
        'Sample Collection  0123456789',
      ].join('\n'),
    );
    expect(p?.readings).toHaveLength(0);
    expect(p?.unassignedNumericLines).toHaveLength(0);
  });

  test('a long sentence that names a marker beside a bare number and unit is still counted, not lost', () => {
    const p = read(
      'On review the fasting insulin was found to be 14.2 uIU/mL when it was tested again on the following morning at the clinic',
    );
    expect(p?.readings.length + (p?.unassignedNumericLines.length ?? 0)).toBeGreaterThan(0);
  });

  test('a stray result with no unit still counts as unassigned', () => {
    const p = read('Hemoglobin  14.5');
    expect(p?.unassignedNumericLines).toHaveLength(1);
  });
});

describe('the dictionary does not turn method words into markers', () => {
  test('"Calculated" is not urea, and the real names resolve', () => {
    expect(dictionary.resolve('Calculated')).toBeNull();
    expect(dictionary.resolve('Spectrophotometry')).toBeNull();
    expect(dictionary.resolve('Urea (calculated)')?.code).toBe('urea');
    expect(dictionary.resolve('GLUCOSE, FASTING')?.code).toBe('fasting_blood_sugar');
    expect(dictionary.resolve('GLUCOSE, FASTING, PLASMA')?.code).toBe('fasting_blood_sugar');
    expect(dictionary.resolve('GLYCOSYLATED HEMOGLOBIN, HbA1c')?.code).toBe('hba1c');
    for (const n of [
      'Cholesterol Total',
      'HDL Cholesterol',
      'LDL Cholesterol',
      'VLDL Cholesterol',
      'Non-HDL Cholesterol',
      'Triglycerides',
    ]) {
      expect(dictionary.resolve(n)).not.toBeNull();
    }
  });
});

describe('the shared snippet check: tolerant of line breaks, not of invention', () => {
  const PAGE = [
    'LIPID PROFILE',
    'Investigation  Result  Reference Value  Unit',
    'Triglycerides  < 150.00  mg/dL',
    'Spectrophotometry  100.00',
    'HDL Cholesterol  > 40.00  mg/dL',
    '50.00',
    'Spectrophotometry',
    'Some other line far below',
    'More text',
    'More text again',
    'Cholesterol Total  250.00  High  < 200.00  mg/dL',
  ].join('\n');

  const reading = (snippet: string, rawValue: string, over: Record<string, unknown> = {}) => ({
    markerCode: null,
    printedName: 'Triglycerides',
    rawValue,
    value: Number(rawValue),
    comparator: '=' as const,
    unit: 'mg/dL',
    labRange: null,
    measuredAt: null,
    page: 1,
    snippet,
    confidence: 0.9,
    uncertain: false,
    uncertainReason: null,
    ...over,
  });

  test('contiguous text across a line break matches', () => {
    expect(snippetInPage(PAGE, 'Triglycerides < 150.00 mg/dL\nSpectrophotometry 100.00')).toBe(
      true,
    );
    expect(snippetInPage(PAGE, 'Cholesterol Total    250.00 High')).toBe(true);
  });

  test('a row reassembled from adjacent lines, in order, matches', () => {
    expect(snippetInPage(PAGE, 'HDL Cholesterol > 40.00 mg/dL 50.00')).toBe(true);
    expect(snippetInPage(PAGE, 'Triglycerides mg/dL 100.00')).toBe(true);
    expect(checkReading(reading('HDL Cholesterol > 40.00 mg/dL 50.00', '50.00'), PAGE)).toEqual({
      ok: true,
    });
  });

  test('invented text is refused', () => {
    expect(snippetInPage(PAGE, 'Triglycerides 999.00 mg/dL')).toBe(false);
    expect(snippetInPage(PAGE, 'Ferritin 12 ng/mL')).toBe(false);
    expect(checkReading(reading('Triglycerides 999.00 mg/dL', '999.00'), PAGE)).toEqual({
      ok: false,
      reason: 'snippet is not in the page text',
    });
  });

  test('words out of order are refused', () => {
    expect(snippetInPage(PAGE, '100.00 Triglycerides')).toBe(false);
  });

  test('a value taken from a distant line is refused', () => {
    // "Triglycerides" is on line 3, "250.00" on line 11: more than the window apart.
    expect(snippetInPage(PAGE, 'Triglycerides 250.00')).toBe(false);
    expect(SNIPPET_LINE_WINDOW).toBeLessThan(8);
  });

  test('an empty snippet is refused', () => {
    expect(snippetInPage(PAGE, '   ')).toBe(false);
  });

  test('a snippet that is on the page but does not contain the value is refused', () => {
    expect(checkReading(reading('Triglycerides < 150.00 mg/dL', '100.00'), PAGE)).toEqual({
      ok: false,
      reason: 'printed value is not in the snippet',
    });
  });

  test('the value must match what the snippet prints', () => {
    expect(
      checkReading(
        reading('Cholesterol Total 250.00 High < 200.00 mg/dL', '250.00', { value: 25 }),
        PAGE,
      ),
    ).toEqual({
      ok: false,
      reason: 'value does not match the printed value',
    });
  });
});

describe('reading order from page positions', () => {
  const at = (str: string, x: number, y: number, height = 10) => ({
    str,
    x,
    y,
    width: str.length * 5,
    height,
  });

  test('items drawn in any order come out top to bottom, left to right', () => {
    const text = linesFromPositions([
      at('mg/dL', 400, 700),
      at('Footer', 20, 40),
      at('Triglycerides', 20, 700),
      at('100.00', 200, 700),
      at('LIPID PROFILE', 20, 760),
    ]);
    expect(text.split('\n')).toEqual(['LIPID PROFILE', 'Triglycerides  100.00  mg/dL', 'Footer']);
  });

  test('a small baseline difference stays on one line; a column gap is kept as two spaces', () => {
    const text = linesFromPositions([at('Name', 20, 500), at('12.0', 200, 502), at('%', 260, 499)]);
    expect(text).toBe('Name  12.0  %');
  });

  test('pieces of one word with no gap are joined without a space', () => {
    const text = linesFromPositions([at('Hemo', 20, 500), at('globin', 40, 500)]);
    expect(text).toBe('Hemoglobin');
  });

  test('text far larger than the body (a watermark) is dropped', () => {
    const text = linesFromPositions([
      at('Cholesterol Total', 20, 500),
      at('150.00', 200, 500),
      at('Some Lab Name', 40, 505, 34),
      at('Triglycerides', 20, 480),
      at('100.00', 200, 480),
    ]);
    expect(text).toBe('Cholesterol Total  150.00\nTriglycerides  100.00');
  });

  test('the same input always gives the same text', () => {
    const items = [at('B', 100, 500), at('A', 20, 500), at('C', 20, 400)];
    expect(linesFromPositions(items)).toBe(linesFromPositions([...items].reverse()));
  });

  test('the earlier synthetic table layout is unchanged', () => {
    const [a] = parsePages(
      [page({ text: 'HbA1c  5.4  %  4.0 - 5.6', method: 'text_layer', tables: [] })],
      stubDictionary,
    ).pages;
    expect(a?.readings).toHaveLength(1);
  });
});
