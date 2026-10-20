/**
 * REAL TEXTRACT OUTPUT (card P-W11-8). The five fixtures in test/fixtures/ocr-tables/real-textract
 * are stored report_pages rows (text, tables, confidence) recorded from a real Textract run on the
 * Drlogy vendor templates (fictitious patients). They go through the real routing the extraction
 * service uses: the parser, the readable gate and the provenance check. A page that is routed to
 * the model instead would be 'fallback' here.
 *
 *   bun test apps/ai-content-service/test/real-textract.test.ts
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDictionary } from '../src/services/biomarkers/dictionary.js';
import { routePages } from '../src/services/biomarkers/extraction-logic.js';
import { parsePages } from '../src/services/biomarkers/parser.js';
import { checkReading } from '../src/services/biomarkers/shared-checks.js';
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

interface Recorded {
  _label: string;
  pages: {
    pageNumber: number;
    method: string;
    text: string;
    tables: { rows: string[][] }[];
    confidence: number;
  }[];
}
interface Gold {
  markerCode: string;
  rawValue: string;
  value: number;
  unit: string;
  labRange: { text: string; low: number | null; high: number | null } | null;
}

const recorded = (name: string): Recorded =>
  JSON.parse(
    readFileSync(join(FIX, 'ocr-tables', 'real-textract', `${name}.ocr-pages.json`), 'utf8'),
  );
const goldOf = (name: string): Gold[] =>
  JSON.parse(readFileSync(join(FIX, 'gold', `${name}.expected.json`), 'utf8')).values;

function load(name: string) {
  const rec = recorded(name);
  const pages = rec.pages.map((p) =>
    pageOf(p.pageNumber, p.text, { method: 'ocr', ocrConfidence: p.confidence, tables: p.tables }),
  );
  return { rec, pages, parsed: parsePages(pages, dictionary).pages };
}

/** Lab ranges Textract printed wrongly (a lost comparator, a stray word): unreadable, never guessed. */
const MISREAD_RANGE: Record<string, Record<string, string>> = {
  'drlogy-lipid-normal': { total_cholesterol: '200.00', non_hdl_cholesterol: '130.00 borat' },
};

describe('real Textract pages are labelled and are scans', () => {
  for (const name of NAMES) {
    test(name, () => {
      const { rec } = load(name);
      expect(rec._label).toMatch(/^REAL TEXTRACT OUTPUT/);
      expect(rec.pages).toHaveLength(1);
      expect(rec.pages[0]?.method).toBe('ocr');
      expect(rec.pages[0]?.tables.length).toBeGreaterThanOrEqual(1);
      expect(rec.pages[0]?.confidence).toBeGreaterThan(90);
    });
  }
});

describe('real Textract pages parse to their gold', () => {
  for (const name of NAMES) {
    test(`${name}: every gold reading with exact marker, value and unit, and nothing else`, () => {
      const { parsed } = load(name);
      const gold = goldOf(name);
      const readings = parsed.flatMap((p) => p.readings);
      expect(readings).toHaveLength(gold.length);
      for (const g of gold) {
        const got = readings.filter((r) => r.markerCode === g.markerCode);
        expect(got).toHaveLength(1);
        expect(got[0]?.rawValue).toBe(g.rawValue);
        expect(got[0]?.value).toBe(g.value);
        expect(got[0]?.unit).toBe(g.unit);
        expect(got[0]?.comparator).toBe('=');
        expect(got[0]?.uncertain).toBe(false);
        expect(got[0]?.printedName).not.toMatch(
          /hexokinase|spectrophotometry|calculated|hplc|ngsp/i,
        );
      }
    });

    test(`${name}: the page passes the readable gate, with no fallback`, () => {
      const { pages, parsed } = load(name);
      for (const p of parsed) {
        expect(p.readable).toBe(true);
        expect(p.reason).toBeNull();
        expect(p.unassignedNumericLines).toEqual([]);
      }
      const routing = routePages(pages, dictionary);
      expect([...routing.fallbackPageNumbers]).toEqual([]);
      expect(routing.parserCandidates).toHaveLength(goldOf(name).length);
    });

    test(`${name}: every snippet is on the page and passes the provenance check`, () => {
      const { rec, parsed } = load(name);
      for (const r of parsed.flatMap((p) => p.readings)) {
        expect(checkReading(r, rec.pages[0]?.text ?? '')).toEqual({ ok: true });
      }
    });

    test(`${name}: printed ranges match the report; a misread range is unreadable, never guessed`, () => {
      const { parsed } = load(name);
      const misread = MISREAD_RANGE[name] ?? {};
      for (const g of goldOf(name)) {
        const got = parsed.flatMap((p) => p.readings).find((r) => r.markerCode === g.markerCode);
        const bad = misread[g.markerCode];
        if (bad !== undefined) {
          expect(got?.labRange?.low).toBeNull();
          expect(got?.labRange?.high).toBeNull();
          expect(got?.labRange?.text).toBe(bad);
        } else {
          expect(got?.labRange?.low).toBe(g.labRange?.low ?? null);
          expect(got?.labRange?.high).toBe(g.labRange?.high ?? null);
        }
      }
    });
  }
});

describe('drlogy-fbs: a name wrapped over two lines with a status word before the range', () => {
  test('GLUCOSE, FASTING, PLASMA reads 245 mg/dL, range 70-100, status word not in the range', () => {
    const [p] = load('drlogy-fbs').parsed;
    const r = p?.readings[0];
    expect(p?.readings).toHaveLength(1);
    expect(r?.markerCode).toBe('fasting_blood_sugar');
    expect(r?.printedName).toBe('GLUCOSE, FASTING, PLASMA');
    expect(r?.value).toBe(245);
    expect(r?.unit).toBe('mg/dL');
    expect(r?.labRange?.low).toBe(70);
    expect(r?.labRange?.high).toBe(100);
    expect(r?.labRange?.text).not.toMatch(/high/i);
  });

  test('a page the parser cannot read at all still goes to the model', () => {
    const junk = pageOf(1, 'Scanned smudge\nnothing legible here', {
      method: 'ocr',
      ocrConfidence: 95,
    });
    const routing = routePages([junk], dictionary);
    expect([...routing.fallbackPageNumbers]).toEqual([1]);
    expect(routing.parserCandidates).toHaveLength(0);
  });

  test('a table row whose snippet cannot be proven on the page still falls back to the model', () => {
    const rec = recorded('drlogy-fbs').pages[0] as Recorded['pages'][number];
    // The page text no longer carries the printed row: the table is not proof.
    const page = pageOf(1, 'DRLOGY PATHOLOGY LAB\nFASTING BLOOD SUGAR (FBS)', {
      method: 'ocr',
      ocrConfidence: rec.confidence,
      tables: rec.tables,
    });
    expect([...routePages([page], dictionary).fallbackPageNumbers]).toEqual([1]);
  });
});
