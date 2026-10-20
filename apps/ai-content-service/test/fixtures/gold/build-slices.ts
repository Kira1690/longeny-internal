/**
 * Derives the parser-hard slices from the five real-layout pages.
 *
 *   bun run test/fixtures/gold/build-slices.ts
 *
 * Reads `<base>.expected.json` for the five real reports, reads each PDF's text
 * layer, applies one deterministic transformation, and writes
 *   slices/<base>--<slice>.pages.json   the transformed page text
 *   <base>--<slice>.expected.json       what a correct reader must still return
 * Re-running produces byte-identical files. See README.md for each slice.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readTextLayer } from '../../../src/services/report-reader/pdf.js';

const DIR = import.meta.dir;

interface GoldValue {
  markerCode: string;
  printedName: string;
  rawValue: string;
  value: number;
  unit: string;
  labRange: { text: string; low: number | null; high: number | null } | null;
  expectedTier: 'low' | 'high' | 'inside' | null;
}
interface GoldReport {
  name: string;
  kind: string;
  source: { pdf?: string; pagesFile?: string };
  derivedFrom?: string;
  slice?: string;
  values: GoldValue[];
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tidy = (l: string) => l.replace(/\s{3,}/g, '  ').trimEnd();

/** Index of the result-table header ("Investigation  Result ..."); rows are searched after it. */
function headerIndex(lines: string[]): number {
  return lines.findIndex((l) => /^Investigation\b/i.test(l));
}

/** The value as a stand-alone number, not part of a longer one or of a range. */
const valueRe = (raw: string) => new RegExp(`(?<![\\d.<>-])${esc(raw)}(?![\\d.])`);

/** Where a value lives: the line carrying the name, and the line carrying the value. */
function locate(lines: string[], v: GoldValue, from: number) {
  const nameLine = lines.findIndex(
    (l, i) => i > from && l.toLowerCase().startsWith(v.printedName.toLowerCase()),
  );
  if (nameLine === -1) throw new Error(`name not found: ${v.printedName}`);
  for (const i of [nameLine, nameLine + 1, nameLine + 2, nameLine - 1]) {
    if (i > from && valueRe(v.rawValue).test(lines[i] as string)) {
      return { nameLine, valueLine: i };
    }
  }
  throw new Error(`value not found next to ${v.printedName}`);
}

/** Remove `text` from the first of the given lines that holds it. */
function removeText(lines: string[], idxs: number[], text: string): boolean {
  for (const i of new Set(idxs)) {
    const l = lines[i] as string;
    if (l.includes(text)) {
      lines[i] = tidy(l.replace(text, ''));
      return true;
    }
  }
  return false;
}

/** Slice (i): the printed reference-range column is removed, header cell included. */
function noRange(text: string, values: GoldValue[]): string {
  const lines = text.split('\n');
  const h = headerIndex(lines);
  lines[h] = tidy((lines[h] as string).replace('Reference Value', ''));
  for (const v of values) {
    const { nameLine, valueLine } = locate(lines, v, h);
    if (!removeText(lines, [nameLine, valueLine], v.labRange?.text ?? '')) {
      throw new Error(`range not found for ${v.printedName}`);
    }
  }
  return lines.join('\n');
}

/** Slice (ii): the unit is glued to the value as one token ("245.00mg/dL"). */
function mergedValueUnit(text: string, values: GoldValue[]): string {
  const lines = text.split('\n');
  const h = headerIndex(lines);
  lines[h] = tidy((lines[h] as string).replace(/\s+Unit$/, ''));
  for (const v of values) {
    const { nameLine, valueLine } = locate(lines, v, h);
    const unitCell = new RegExp(`(\\s{2}|^)${esc(v.unit)}(?=\\s|$)`);
    const holder = [nameLine, valueLine].find((i) => unitCell.test(lines[i] as string));
    if (holder === undefined) throw new Error(`unit not found for ${v.printedName}`);
    lines[holder] = tidy((lines[holder] as string).replace(unitCell, ''));
    lines[valueLine] = (lines[valueLine] as string).replace(
      valueRe(v.rawValue),
      `${v.rawValue}${v.unit}`,
    );
  }
  return lines.join('\n');
}

/**
 * Slice (iii): OCR confusions in non-numeric text only. Inside every token made
 * only of letters (and , -) of 4+ characters, `O` becomes `0` and `l` becomes `1`.
 * Tokens holding a digit or `/` (values, ranges, units such as mg/dL) are untouched.
 */
function ocrNoise(text: string): string {
  return text
    .split('\n')
    .map((line) =>
      line
        .split(/(\s+)/)
        .map((tok) =>
          /^[A-Za-z][A-Za-z,-]{3,}$/.test(tok) ? tok.replace(/O/g, '0').replace(/l/g, '1') : tok,
        )
        .join(''),
    )
    .join('\n');
}

/** OCR noise changes how the name is printed; the expected printed name follows. */
const noisyName = (s: string) =>
  s
    .split(/(\s+)/)
    .map((t) => (/^[A-Za-z][A-Za-z,-]{3,}$/.test(t) ? t.replace(/O/g, '0').replace(/l/g, '1') : t))
    .join('');

const SLICES = {
  'no-range': { make: noRange, tier: false },
  'merged-value-unit': { make: mergedValueUnit, tier: true },
  'ocr-noise': { make: (t: string) => ocrNoise(t), tier: true },
} as const;

const bases = readdirSync(DIR)
  .filter((f) => f.endsWith('.expected.json') && !f.includes('--'))
  .sort();

for (const file of bases) {
  const base = JSON.parse(readFileSync(join(DIR, file), 'utf8')) as GoldReport;
  const layer = await readTextLayer(
    new Uint8Array(readFileSync(join(DIR, base.source.pdf as string))),
  );
  const text = layer.pages[0] as string;
  for (const [slice, def] of Object.entries(SLICES)) {
    const name = `${base.name}--${slice}`;
    const out = (def.make as (t: string, v: GoldValue[]) => string)(text, base.values);
    writeFileSync(
      join(DIR, 'slices', `${name}.pages.json`),
      `${JSON.stringify({ pages: [{ pageNumber: 1, text: out }] }, null, 2)}\n`,
    );
    const values = base.values.map((v) => ({
      ...v,
      printedName: slice === 'ocr-noise' ? noisyName(v.printedName) : v.printedName,
      labRange: def.tier ? v.labRange : null,
      expectedTier: def.tier ? v.expectedTier : null,
    }));
    const expected: GoldReport = {
      name,
      kind: 'slice',
      source: { pagesFile: `slices/${name}.pages.json` },
      derivedFrom: base.name,
      slice,
      values,
    };
    writeFileSync(join(DIR, `${name}.expected.json`), `${JSON.stringify(expected, null, 2)}\n`);
  }
}
console.log(`built ${bases.length * Object.keys(SLICES).length} slices`);
