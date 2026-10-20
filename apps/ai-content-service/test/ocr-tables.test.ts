/**
 * OCR table parsing (card P-W11-5, gap G19).
 *
 * SYNTHETIC-FROM-REAL-GEOMETRY. The block lists in test/fixtures/ocr-tables are NOT Textract
 * output: word positions come from the five real PDFs (`pdftotext -bbox`), and the table / cell /
 * line structure and the quirks are assumptions taken from
 * infrastructure/ops/textract-real-scan-check.md (method text in the name cell or in a row of its
 * own, a header that does not line up with the data, a flag column with no heading, a range cell
 * Textract misread, an interpretation grid read as a second table). They go through the real
 * `ocrPageFromBlocks` and the real parser. They do NOT satisfy the real-pipeline acceptance; that
 * needs real Textract output (plan/rro/ocr-table-parsing.md).
 *
 *   bun test apps/ai-content-service/test/ocr-tables.test.ts
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Block } from '@aws-sdk/client-textract';
import { getDictionary } from '../src/services/biomarkers/dictionary.js';
import { parsePages, planTable, stripMethod } from '../src/services/biomarkers/parser.js';
import { checkReading } from '../src/services/biomarkers/shared-checks.js';
import { type OcrProvider, ocrPageFromBlocks } from '../src/services/report-reader/ocr.js';
import { readReport } from '../src/services/report-reader/read-report.js';
import { page as pageOf } from './fixtures/biomarkers/pages.js';

const FIX = join(import.meta.dir, 'fixtures');
const dictionary = getDictionary();

const NAMES = [
  'drlogy-fbs',
  'drlogy-fpg-abnormal',
  'drlogy-hba1c',
  'drlogy-lipid-normal',
  'drlogy-lipid',
] as const;
const VARIANTS = ['A', 'B'] as const;

interface Gold {
  markerCode: string;
  rawValue: string;
  value: number;
  unit: string;
  labRange: { text: string; low: number | null; high: number | null } | null;
}

const goldOf = (name: string): Gold[] =>
  JSON.parse(readFileSync(join(FIX, 'gold', `${name}.expected.json`), 'utf8')).values;

interface Fixture {
  _label: string;
  quirks: string[];
  blocks: Block[];
}
const fixtureOf = (name: string, variant: string): Fixture =>
  JSON.parse(readFileSync(join(FIX, 'ocr-tables', `${name}.${variant}.blocks.json`), 'utf8'));

function read(name: string, variant: string) {
  const fx = fixtureOf(name, variant);
  const ocr = ocrPageFromBlocks(fx.blocks);
  const [parsed] = parsePages(
    [pageOf(1, ocr.text, { method: 'ocr', ocrConfidence: ocr.confidence, tables: ocr.tables })],
    dictionary,
  ).pages;
  return { fx, ocr, parsed: parsed as NonNullable<typeof parsed> };
}

/** The two ranges Textract is assumed to have misread: the printed range must stay unreadable. */
const GARBLED: Record<string, Record<string, string>> = {
  'drlogy-lipid-normal': { total_cholesterol: '200.00', non_hdl_cholesterol: '130.00 borat' },
};

describe('the fixtures are labelled and shaped like AnalyzeDocument output', () => {
  for (const name of NAMES) {
    for (const v of VARIANTS) {
      test(`${name}.${v}`, () => {
        const fx = fixtureOf(name, v);
        expect(fx._label).toMatch(/^SYNTHETIC-FROM-REAL-GEOMETRY\. Not Textract output/);
        const types = new Set(fx.blocks.map((b) => b.BlockType));
        for (const t of ['PAGE', 'LINE', 'WORD', 'TABLE', 'CELL'])
          expect(types.has(t as never)).toBe(true);
        const cell = fx.blocks.find((b) => b.BlockType === 'CELL');
        expect(cell?.RowIndex).toBeGreaterThan(0);
        expect(cell?.ColumnIndex).toBeGreaterThan(0);
        // Every WORD is on a LINE; every CHILD id points at a block that exists.
        const ids = new Set(fx.blocks.map((b) => b.Id));
        for (const b of fx.blocks)
          for (const r of b.Relationships ?? [])
            for (const id of r.Ids ?? []) expect(ids.has(id)).toBe(true);
        const ocr = ocrPageFromBlocks(fx.blocks);
        expect(ocr.tables.length).toBeGreaterThanOrEqual(1);
        expect(ocr.confidence).toBeGreaterThan(90);
      });
    }
  }
});

describe('scanned reports: markers are read from the table cells', () => {
  for (const name of NAMES) {
    for (const v of VARIANTS) {
      test(`${name}.${v}: every printed value with the right marker, value and unit, and nothing else`, () => {
        const { parsed } = read(name, v);
        const gold = goldOf(name);
        expect(parsed.readings).toHaveLength(gold.length);
        for (const g of gold) {
          const got = parsed.readings.find((r) => r.markerCode === g.markerCode);
          expect(got).toBeDefined();
          expect(got?.rawValue).toBe(g.rawValue);
          expect(got?.value).toBe(g.value);
          expect(got?.unit).toBe(g.unit);
          expect(got?.comparator).toBe('=');
          expect(got?.uncertain).toBe(false);
          // The method line never becomes part of the printed name.
          expect(got?.printedName).not.toMatch(
            /hexokinase|spectrophotometry|calculated|hplc|ngsp/i,
          );
        }
      });

      test(`${name}.${v}: the page is judged on its rows and passes the readable gate`, () => {
        const { parsed } = read(name, v);
        expect(parsed.readable).toBe(true);
        expect(parsed.reason).toBeNull();
        expect(parsed.understoodShare).toBe(1);
        expect(parsed.unassignedNumericLines).toEqual([]);
      });

      test(`${name}.${v}: every snippet is the row text and passes the provenance check`, () => {
        const { parsed, ocr } = read(name, v);
        for (const r of parsed.readings) {
          expect(checkReading(r, ocr.text)).toEqual({ ok: true });
          expect(r.snippet).toContain(r.rawValue);
        }
      });

      test(`${name}.${v}: printed ranges match the report; a misread range is flagged unreadable, never guessed`, () => {
        const { parsed } = read(name, v);
        const garbled = GARBLED[name] ?? {};
        for (const g of goldOf(name)) {
          const got = parsed.readings.find((r) => r.markerCode === g.markerCode);
          const bad = garbled[g.markerCode];
          if (bad !== undefined) {
            expect(got?.labRange?.low).toBeNull();
            expect(got?.labRange?.high).toBeNull();
            expect(got?.labRange?.text).toBe(bad);
          } else {
            expect(got?.labRange?.low).toBe(g.labRange?.low ?? null);
            expect(got?.labRange?.high).toBe(g.labRange?.high ?? null);
            expect(got?.labRange?.text).toBe(g.labRange?.text as string);
          }
        }
      });
    }
  }

  for (const v of VARIANTS) {
    test(`variant ${v}: 15 of 15 markers mapped across the five scans (plan 8.1 asks for >= 14)`, () => {
      let mapped = 0;
      let readings = 0;
      let readablePages = 0;
      let flagged = 0;
      for (const name of NAMES) {
        const { parsed } = read(name, v);
        readings += parsed.readings.length;
        if (parsed.readable) readablePages++;
        for (const g of goldOf(name)) {
          const got = parsed.readings.find(
            (r) => r.markerCode === g.markerCode && r.rawValue === g.rawValue && r.unit === g.unit,
          );
          if (got) mapped++;
          if (got?.labRange && got.labRange.low === null && got.labRange.high === null) flagged++;
        }
      }
      expect(mapped).toBeGreaterThanOrEqual(14);
      expect(mapped).toBe(15);
      expect(readings).toBe(15);
      expect(readablePages).toBe(5);
      expect(flagged).toBe(2);
    });
  }

  test('the interpretation grid, the Sample Type / TAT row and the header are not readings', () => {
    for (const name of NAMES) {
      for (const v of VARIANTS) {
        const { parsed } = read(name, v);
        const names = parsed.readings.map((r) => r.printedName.toLowerCase());
        for (const bad of [
          'optimal',
          'borderline',
          'high',
          'sample',
          'tat',
          'non diabetic',
          'over',
          'under',
        ])
          expect(names.some((n) => n.startsWith(bad) && n !== 'high')).toBe(false);
      }
    }
  });

  test('a scanned page flows through readReport with its tables intact', async () => {
    const fx = fixtureOf('drlogy-lipid-normal', 'A');
    const ocr: OcrProvider = {
      name: 'fake',
      readPage: async () => ocrPageFromBlocks(fx.blocks),
    };
    const result = await readReport(new Uint8Array([0xff, 0xd8, 0xff]), 'image/jpeg', ocr, 5);
    const page = result.pages[0];
    expect(page?.method).toBe('ocr');
    expect(page?.tables.length).toBe(2);
    const [parsed] = parsePages(
      [
        pageOf(1, page?.text ?? '', {
          method: 'ocr',
          ocrConfidence: page?.confidence ?? null,
          tables: page?.tables ?? [],
        }),
      ],
      dictionary,
    ).pages;
    expect(parsed?.readings).toHaveLength(6);
  });
});

describe('when no table can be used, the line parser reads the page as it always did', () => {
  const lines = [
    'Diabetes Panel',
    'HbA1c 5.8 % 4.0 - 5.6',
    'Fasting Blood Sugar 104 mg/dL 70 - 99',
  ].join('\n');
  const parse = (tables: { rows: string[][] }[]) =>
    parsePages([pageOf(1, lines, { method: 'ocr', ocrConfidence: 97, tables })], dictionary)
      .pages[0];

  test('a table whose header and columns cannot be identified is ignored', () => {
    const junk = {
      rows: [
        ['abc', 'def', 'ghi'],
        ['jkl', 'mno', 'pqr'],
      ],
    };
    expect(planTable(junk.rows)).toBeNull();
    expect(parse([junk])).toEqual(parse([]));
    expect(parse([junk])?.readings).toHaveLength(2);
  });

  test('a header with no results under it falls back to the lines', () => {
    const t = {
      rows: [
        ['Investigation', 'Result', 'Unit'],
        ['', '', ''],
      ],
    };
    expect(parse([t])).toEqual(parse([]));
  });

  test('an interpretation grid is not a results table and adds nothing', () => {
    const grid = {
      rows: [
        ['Optimal', '', '< 40', '< 100', '< 150'],
        ['Above Optimal', '< 200', '', '100 - 129', ''],
        ['Borderline High', '200 - 239', '', '130 - 159', '150 - 199'],
      ],
    };
    expect(planTable(grid.rows)).toBeNull();
    const p = parse([grid]);
    expect(p?.readings).toHaveLength(2);
    expect(p?.unassignedNumericLines).toEqual([]);
  });

  test('text-layer pages carry no tables and are read exactly as before', () => {
    const [p] = parsePages(
      [pageOf(1, 'HbA1c  5.4  %  4.0 - 5.6', { method: 'text_layer', tables: [] })],
      dictionary,
    ).pages;
    expect(p?.readings[0]).toMatchObject({ markerCode: 'hba1c', rawValue: '5.4', unit: '%' });
    expect(p?.readings[0]?.snippet).toBe('HbA1c 5.4 % 4.0 - 5.6');
  });
});

describe('finding the columns', () => {
  test('a header that lines up', () => {
    expect(
      planTable([
        ['Test', 'Result', 'Unit', 'Reference'],
        ['HbA1c', '5.8', '%', '4.0 - 5.6'],
      ]),
    ).toMatchObject({ hasHeader: true, name: 0, value: 1, unit: 2, range: 3 });
  });

  test('a header shorter than the data (flag column has no heading): the unit and range follow the cells, not the header', () => {
    const plan = planTable([
      ['Investigation', 'Result', 'Reference Value', 'Unit', ''],
      ['Cholesterol Total', '150.00', 'Normal', '< 200.00', 'mg/dL'],
      ['Triglycerides', '100.00', 'Normal', '< 150.00', 'mg/dL'],
    ]);
    expect(plan).toMatchObject({ name: 0, value: 1, unit: 4, range: 3, first: 1 });
  });

  test('no header row at all: columns come from the cells', () => {
    const plan = planTable([
      ['GLYCOSYLATED HEMOGLOBIN, HbA1c', '8.90', 'High', '< 5.70', '%'],
      ['HPLC, NGSP certified', '', '', '', ''],
    ]);
    expect(plan).toMatchObject({ hasHeader: false, name: 0, value: 1, unit: 4, range: 3 });
  });

  test('the unit inside the result cell is enough', () => {
    expect(
      planTable([
        ['Test', 'Result', 'Reference'],
        ['Total Cholesterol', '212 mg/dL', '< 200'],
        ['Triglycerides', '150 mg/dL', '< 150'],
      ]),
    ).toMatchObject({ name: 0, value: 1, unit: null, range: 2 });
  });

  test('a results table with no unit anywhere is not planned', () => {
    expect(
      planTable([
        ['Test', 'Result'],
        ['HbA1c', '5.8'],
      ]),
    ).toBeNull();
  });
});

describe('the name is the name column only', () => {
  test('a method after the name is split off', () => {
    for (const [printed, want] of [
      ['GLUCOSE, FASTING, PLASMA Hexokinase', 'GLUCOSE, FASTING, PLASMA'],
      ['Cholesterol Total Spectrophotometry', 'Cholesterol Total'],
      ['HDL Cholesterol Calculated', 'HDL Cholesterol'],
      ['GLYCOSYLATED HEMOGLOBIN, HbA1c HPLC, NGSP certified', 'GLYCOSYLATED HEMOGLOBIN, HbA1c'],
    ] as const) {
      expect(stripMethod(printed, dictionary)).toBe(want);
      expect(dictionary.resolve(stripMethod(printed, dictionary))).not.toBeNull();
    }
  });

  test('stray text between the name and its method (a watermark) is cut when the dictionary knows the name', () => {
    expect(stripMethod('VLDL Cholesterol Smart Pathology Laboratory Calculated', dictionary)).toBe(
      'VLDL Cholesterol',
    );
  });

  test('a name the dictionary knows is kept as printed, method word and all', () => {
    expect(stripMethod('Urea (calculated)', dictionary)).toBe('Urea (calculated)');
  });

  test('an unknown name loses its method but gets no marker', () => {
    expect(stripMethod('Foo Bar Calculated', dictionary)).toBe('Foo Bar');
    expect(stripMethod('Calculated', dictionary)).toBe('Calculated');
  });
});

describe('row shapes in a planned table', () => {
  const header = ['Investigation', 'Result', 'Reference Value', 'Unit'];
  const parse = (rows: string[][], text = '') =>
    parsePages(
      [pageOf(1, text, { method: 'ocr', ocrConfidence: 96, tables: [{ rows }] })],
      dictionary,
    ).pages[0];

  test('method in a row of its own, and a heading row, are not readings', () => {
    const p = parse([
      header,
      ['FASTING BLOOD SUGAR (FBS)', '', '', ''],
      ['GLUCOSE, FASTING, PLASMA', '245.00', '70.00 - 100.00', 'mg/dL'],
      ['Hexokinase', '', '', ''],
    ]);
    expect(p?.readings).toHaveLength(1);
    expect(p?.readings[0]).toMatchObject({ markerCode: 'fasting_blood_sugar', rawValue: '245.00' });
    expect(p?.readable).toBe(true);
  });

  test('a result drawn in the row below its name is joined, with lower confidence', () => {
    const p = parse([
      header,
      ['Cholesterol Total', '250.00', '< 200.00', 'mg/dL'],
      ['Triglycerides', '', '< 150.00', 'mg/dL'],
      ['Spectrophotometry', '100.00', '', ''],
    ]);
    expect(p?.readings.map((r) => [r.markerCode, r.rawValue])).toEqual([
      ['total_cholesterol', '250.00'],
      ['triglycerides', '100.00'],
    ]);
    const [a, b] = p?.readings ?? [];
    expect((b?.confidence ?? 1) < (a?.confidence ?? 0)).toBe(true);
  });

  test('a name wrapped across two rows is joined only when the whole is a known name', () => {
    const p = parse([
      header,
      ['GLUCOSE, FASTING,', '', '', ''],
      ['PLASMA', '245.00', '70.00 - 100.00', 'mg/dL'],
    ]);
    expect(p?.readings[0]).toMatchObject({ markerCode: 'fasting_blood_sugar' });
  });

  test('flag words next to the result are skipped', () => {
    const p = parse([header, ['HbA1c', '8.90 High', '< 5.70', '%']]);
    expect(p?.readings[0]).toMatchObject({ rawValue: '8.90', unit: '%', labRange: { high: 5.7 } });
  });

  test('a genuine "< value" result is kept', () => {
    const p = parse([header, ['Troponin I', '< 0.5', '', 'ng/mL']]);
    expect(p?.readings[0]).toMatchObject({ comparator: '<', rawValue: '<0.5', unit: 'ng/mL' });
  });

  test('a result with no unit stays unassigned', () => {
    const p = parse([
      header,
      ['HbA1c', '5.8', '', ''],
      ['Fasting Blood Sugar', '104', '70 - 99', 'mg/dL'],
    ]);
    expect(p?.readings).toHaveLength(1);
    expect(p?.unassignedNumericLines).toHaveLength(1);
  });

  for (const [cell, text] of [
    ['200.00', '200.00'],
    ['130.00 borat', '130.00 borat'],
    ['< 200 5.7', null],
    ['Male: 13 - 17 Female: 12 - 15', 'Male: 13 - 17 Female: 12 - 15'],
  ] as const) {
    test(`range cell "${cell}": no bound is guessed`, () => {
      const p = parse([header, ['Total Cholesterol', '150', cell, 'mg/dL']]);
      const r = p?.readings[0]?.labRange;
      expect(r?.low ?? null).toBeNull();
      expect(r?.high ?? null).toBeNull();
      if (text !== null) expect(r?.text).toBe(text);
    });
  }

  test('a clean range is kept, with or without a trailing unit or word', () => {
    for (const [cell, low, high] of [
      ['70.00- 100.00', 70, 100],
      ['70 - 99 mg/dL', 70, 99],
      ['< 200 Normal', null, 200],
      ['up to 5.7', null, 5.7],
    ] as const) {
      const r = parse([header, ['Total Cholesterol', '150', cell, 'mg/dL']])?.readings[0]?.labRange;
      expect([r?.low, r?.high]).toEqual([low, high]);
    }
  });

  test('stray numeric lines outside the table still count against the page', () => {
    const rows = [header, ['HbA1c', '5.8', '4.0 - 5.6', '%']];
    const ok = parse(rows, 'HbA1c\n5.8\n4.0 - 5.6\n%');
    expect(ok?.unassignedNumericLines).toEqual([]);
    const stray = parse(rows, 'HbA1c\n5.8\n4.0 - 5.6\n%\nCreatinine 0.9\nUrea 22');
    expect(stray?.unassignedNumericLines).toEqual(['Creatinine 0.9', 'Urea 22']);
    expect(stray?.readable).toBe(false);
  });
});

describe('provenance when the lines are not in row order', () => {
  test('the snippet falls back to a shorter one that is on the page', () => {
    const rows = [
      ['Investigation', 'Result', 'Reference Value', 'Unit'],
      ['Triglycerides', '100.00', '< 150.00', 'mg/dL'],
      ['Creatinine', '0.9', '0.6 - 1.2', 'mg/dL'],
    ];
    // Column-major line order, as an OCR engine might emit a table.
    const text = [
      'Triglycerides',
      'Creatinine',
      '100.00',
      '0.9',
      '< 150.00',
      '0.6 - 1.2',
      'mg/dL',
      'mg/dL',
    ].join('\n');
    const [p] = parsePages(
      [pageOf(1, text, { method: 'ocr', ocrConfidence: 96, tables: [{ rows }] })],
      dictionary,
    ).pages;
    expect(p?.readings).toHaveLength(2);
    for (const r of p?.readings ?? []) expect(checkReading(r, text)).toEqual({ ok: true });
  });
});
