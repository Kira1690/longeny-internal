import type { ExtractedReading } from '@longeny/validators';
import {
  DEFAULT_EXTRACTION_POLICY,
  type ExtractionPolicy,
  type MarkerDictionary,
  type PageParse,
  type ParseOutcome,
  type ReportPageInput,
} from './types.js';

/**
 * Deterministic report parser — no model, no network.
 *
 * Reads the page text (and Textract tables) the report reader stored by the report reader
 * and copies out `name · value · unit · printed range` rows. It decides for
 * each page whether it understood the page well enough to trust; a page it did
 * not understand goes to the model fallback instead, so nothing is guessed here.
 *
 * Rules it holds to:
 *  - the **value** is the first number followed by a unit; a printed reference
 *    range is parsed separately and is never returned as a value
 *  - a number with no unit is not a reading (the line is "unassigned", which
 *    sends the page to the fallback if there is more than a stray one)
 *  - flags printed beside a value (H, L, *, High, Low) are dropped, not kept
 *  - a name not in the dictionary is returned unmapped, never given a code
 */

/** Stray numeric lines tolerated on a page before it counts as not understood. */
export const UNASSIGNED_TOLERANCE = 1;

// ── Tokens ──────────────────────────────────────────────────────────────────

const NUM = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`;
const CMP = String.raw`<=|>=|≤|≥|<|>|=`;
/** `5.8`, `<0.5`, `1,200`, `5.8H`, `5.8*` — a whole token. */
const VALUE_TOKEN = new RegExp(String.raw`^(${CMP})?(${NUM})(?:\*|\(?[HL]{1,2}\)?)?$`, 'i');
const FLAG_TOKEN = /^(?:\*|\(?\[?(?:H|L|HH|LL|HIGH|LOW|CRITICAL|ABNORMAL)\]?\)?|↑|↓|▲|▼)$/i;

const UNIT_PATTERNS: RegExp[] = [
  /^%$/,
  /^(?:ratio|index|fl|pg|secs?|seconds?)$/i,
  // mg/dL, U/L, mm/hr, mmol/mol, IU/mL, cells/cumm, mEq/L, mg/g, Thou/µL
  /^[a-zµμ]+(?:\/[a-zµμ0-9^.]+)+$/i,
  // /cumm, /hpf
  /^\/[a-zµμ]+$/i,
  // x10^3/µL, 10^6/uL, 10*9/L
  /^(?:x|×)?10[\^*]\d+\/[a-zµμ]+$/i,
];

export function isUnit(candidate: string): boolean {
  return UNIT_PATTERNS.some((re) => re.test(candidate));
}

export interface ParsedValue {
  comparator: '=' | '<' | '>';
  /** The number as printed, without comparator or flag, thousands separators removed. */
  rawNumber: string;
  value: number;
}

/** `5.8`, `<0.5`, `1,200`, `5.8H` → the value; anything else → null. */
export function parseValueToken(token: string): ParsedValue | null {
  const m = VALUE_TOKEN.exec(token);
  if (!m) return null;
  const cmp = m[1];
  const rawNumber = (m[2] as string).replace(/,/g, '');
  const comparator =
    cmp === undefined || cmp === '=' ? '=' : cmp.startsWith('<') || cmp === '≤' ? '<' : '>';
  return { comparator, rawNumber, value: Number(rawNumber) };
}

/**
 * Printed reference range → bounds. `4.0 - 5.6` → 4.0/5.6, `< 100` → high 100,
 * `>= 40` → low 40. Two different ranges in one tail (male/female) are kept as
 * text only — picking one would be a guess.
 */
export function parseRange(
  tail: string,
): { low: number | null; high: number | null; text: string } | null {
  const text = tail.replace(/\s+/g, ' ').trim();
  if (!text) return null;

  const between = [...text.matchAll(/(-?\d+(?:\.\d+)?)\s*(?:-|–|—|to)\s*(-?\d+(?:\.\d+)?)/gi)];
  if (between.length > 1) return { low: null, high: null, text };
  if (between.length === 1) {
    const m = between[0] as RegExpMatchArray;
    const low = Number(m[1]);
    const high = Number(m[2]);
    if (low <= high) return { low, high, text: m[0] };
    return { low: null, high: null, text };
  }
  const upper = /(?:<=|≤|<|up to|upto|less than|below)\s*(\d+(?:\.\d+)?)/i.exec(text);
  if (upper) return { low: null, high: Number(upper[1]), text: upper[0] };
  const lower = /(?:>=|≥|>|more than|above)\s*(\d+(?:\.\d+)?)/i.exec(text);
  if (lower) return { low: Number(lower[1]), high: null, text: lower[0] };
  // Something was printed in the range column that cannot be read as a range
  // ("205 285" when OCR drops the dash, "70 - - 140"). Never guess the bounds, but
  // keep what was printed so a person can still see it.
  return /\d/.test(text) ? { low: null, high: null, text: text.slice(0, 120) } : null;
}

// ── Line classification ─────────────────────────────────────────────────────

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

const HEADER_WORDS =
  /\b(test name|test|investigations?|parameters?|analytes?|results?|values?|units?|reference|ref\.?|range|bio\.? ?ref|normal|flag|method)\b/gi;

const ADMIN_LINE =
  /^(?:patient|name|age|sex|gender|dob|date|sample|specimen|collected|collection|received|reported|report|lab|referred|ref by|doctor|dr\.?|consultant|address|phone|tel|mobile|email|e-?mail|barcode|uhid|mrn|visit|bill|invoice|page|printed|authori[sz]ed|verified|checked|signature|nabl|note|notes|method|interpretation|comments?|remarks?|disclaimer|end of|instructions?|kindly|please|clinical|as per|criteria|guidelines?|reference)\b/i;

const INTERPRETATION_LINE =
  /^(?:desirable|borderline|optimal|near optimal|very high|normal|pre-?diabetes|diabetes|non-?diabetic|criteria|guidelines?)\s*[:(<>≤≥-]/i;

const DATE_LIKE = /\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b|\b\d{4}-\d{2}-\d{2}\b/;

const QUALITATIVE = /\b(?:absent|present|negative|positive|nil|trace|not detected|detected)\b/i;

const tokensOf = (line: string) => line.split(' ').filter(Boolean);
const hasNumericToken = (tokens: string[]) => tokens.some((t) => parseValueToken(t) !== null);

function isHeaderLine(line: string): boolean {
  const words = new Set((line.match(HEADER_WORDS) ?? []).map((w) => w.toLowerCase()));
  return words.size >= 2;
}

/** A line that carries no result however it is read: letterhead, patient block, footer, narrative. */
function isNoise(line: string): boolean {
  return (
    isHeaderLine(line) ||
    ADMIN_LINE.test(line) ||
    INTERPRETATION_LINE.test(line) ||
    (DATE_LIKE.test(line) && !/\d\s*(?:%|[a-zµμ]+\/)/i.test(line.replace(DATE_LIKE, '')))
  );
}

/** Starts with a comparator or a bare number: a range fragment, not a named result. */
function isRangeFragment(tokens: string[]): boolean {
  const first = tokens[0] ?? '';
  return /^(?:<=|>=|≤|≥|<|>)/.test(first) || /^\d/.test(first);
}

/**
 * Dictionary lookup that also tries the name without its bracketed part and the
 * bracketed part alone: labs print "HbA1c (Glycosylated Haemoglobin)" and
 * "Mean Corpuscular Volume (MCV)" and either half may be the synonym on file.
 */
function resolveName(dictionary: MarkerDictionary, name: string) {
  const whole = dictionary.resolve(name);
  if (whole) return whole;
  const inner = /\(([^)]+)\)/.exec(name)?.[1];
  const outer = name
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (outer && outer !== name) {
    const m = dictionary.resolve(outer);
    if (m) return m;
  }
  return inner ? dictionary.resolve(inner.trim()) : null;
}

// ── Row parsing ─────────────────────────────────────────────────────────────

interface Row {
  nameTokens: string[];
  value: ParsedValue;
  unit: string;
  tail: string;
}

/**
 * Read a unit starting at tokens[i]; units a lab spaces out ("mg / dL",
 * "x 10^3 / µL") are joined. Returns the unit and how many tokens it used.
 */
function readUnit(
  tokens: string[],
  i: number,
  known: ReadonlySet<string>,
): { unit: string; used: number } | null {
  for (let len = 1; len <= 4 && i + len <= tokens.length; len++) {
    const candidate = tokens.slice(i, i + len).join('');
    if (isUnit(candidate) || known.has(candidate.toLowerCase())) {
      return { unit: candidate, used: len };
    }
  }
  return null;
}

function knownUnits(dictionary: MarkerDictionary, nameTokens: string[]): Set<string> {
  const def = resolveName(dictionary, nameTokens.join(' '));
  const known = new Set<string>();
  if (!def) return known;
  known.add(def.canonicalUnit.toLowerCase());
  for (const c of def.conversions) {
    known.add(c.from.toLowerCase());
    known.add(c.to.toLowerCase());
  }
  return known;
}

/**
 * `name… value [flag] unit [range]`. The value is the first numeric token that
 * is followed by a unit and preceded by a name (or by nothing, for a wrapped
 * row whose name sat on the line above).
 */
function parseRow(
  tokens: string[],
  dictionary: MarkerDictionary,
  allowNameless: boolean,
): Row | null {
  for (let v = allowNameless ? 0 : 1; v < tokens.length; v++) {
    let at = v;
    let parsed = parseValueToken(tokens[at] as string);
    // "< 0.5" with the comparator as its own token.
    if (!parsed && /^(?:<=|>=|≤|≥|<|>)$/.test(tokens[at] as string) && tokens[at + 1]) {
      const next = parseValueToken(tokens[at + 1] as string);
      if (next && next.comparator === '=') {
        const cmp = tokens[at] as string;
        parsed = { ...next, comparator: cmp.startsWith('<') || cmp === '≤' ? '<' : '>' };
        at += 1;
      }
    }
    if (!parsed) continue;

    const nameTokens = tokens.slice(0, v);
    let i = at + 1;
    while (i < tokens.length && FLAG_TOKEN.test(tokens[i] as string)) i++;
    const unit = readUnit(tokens, i, knownUnits(dictionary, nameTokens));
    if (!unit) continue;

    const tail = tokens
      .slice(i + unit.used)
      .filter((t) => !FLAG_TOKEN.test(t))
      .join(' ');
    return { nameTokens, value: parsed, unit: unit.unit, tail };
  }
  return null;
}

const cleanName = (tokens: string[]) =>
  tokens
    .join(' ')
    .replace(/^[\s:.\-–—*=]+|[\s:.\-–—*=]+$/g, '')
    .replace(/^(?:\*|H|L)\s+(?=\S)/, '')
    .replace(/\s+(?:HH|LL|H|L|\*|↑|↓)$/, '')
    .trim();

/** Words that make a "name" a sentence or an instruction rather than a test. */
const SENTENCE_WORDS =
  /\b(?:ignore|disregard|instructions?|system|assistant|prompt|output|please|report as|you)\b/i;

/**
 * A name worth keeping: letters in it, not a sentence. A name the dictionary
 * knows is accepted as is; an unknown one has to look like a test name, so text
 * that merely sits next to a number and a unit is not turned into a reading.
 */
function plausibleName(name: string, known: boolean): boolean {
  const letters = (name.match(/[a-zA-Z]/g) ?? []).length;
  if (letters < 2 || name.length > 120) return false;
  if (known) return name.split(' ').length <= 12;
  return name.split(' ').length <= 7 && !SENTENCE_WORDS.test(name);
}

// ── Readings ────────────────────────────────────────────────────────────────

function confidenceOf(opts: {
  mapped: boolean;
  range: boolean;
  ocrConfidence: number | null;
  wrapped: boolean;
}): number {
  let c = opts.mapped ? 0.85 : 0.35;
  if (opts.range) c += 0.07;
  if (opts.wrapped) c -= 0.1;
  if (opts.ocrConfidence !== null) c *= Math.min(1, opts.ocrConfidence / 100);
  return Math.round(Math.max(0.05, Math.min(0.99, c)) * 1000) / 1000;
}

function makeReading(
  row: Row,
  name: string,
  snippet: string,
  page: ReportPageInput,
  dictionary: MarkerDictionary,
  wrapped: boolean,
): ExtractedReading {
  const def = resolveName(dictionary, name);
  const labRange = parseRange(row.tail);
  const confidence = confidenceOf({
    mapped: def !== null,
    range: labRange !== null && (labRange.low !== null || labRange.high !== null),
    ocrConfidence: page.method === 'ocr' ? page.ocrConfidence : null,
    wrapped,
  });
  const uncertain = def === null || confidence < 0.5;
  return {
    markerCode: def?.code ?? null,
    printedName: name,
    rawValue:
      row.value.comparator === '='
        ? row.value.rawNumber
        : `${row.value.comparator}${row.value.rawNumber}`,
    value: row.value.value,
    comparator: row.value.comparator,
    unit: row.unit,
    labRange,
    measuredAt: null,
    page: page.pageNumber,
    snippet: snippet.slice(0, 300),
    confidence,
    uncertain,
    uncertainReason:
      def === null
        ? 'name is not in the marker dictionary'
        : uncertain
          ? 'low confidence read'
          : null,
  };
}

// ── Tables ──────────────────────────────────────────────────────────────────

type Column = 'name' | 'value' | 'unit' | 'range' | 'flag';
const COLUMN_WORDS: [Column, RegExp][] = [
  ['name', /^(?:test(?: name)?|investigations?|parameters?|analytes?|name|biomarker)$/i],
  ['value', /^(?:results?|values?|observed(?: value)?|your value)$/i],
  ['unit', /^units?$/i],
  ['range', /(?:reference|ref\.?|range|normal|bio\.? ?ref)/i],
  ['flag', /^(?:flag|status)$/i],
];

function headerMap(row: string[]): Map<Column, number> | null {
  const map = new Map<Column, number>();
  row.forEach((cell, i) => {
    const c = collapse(cell);
    for (const [col, re] of COLUMN_WORDS) {
      if (!map.has(col) && re.test(c)) {
        map.set(col, i);
        break;
      }
    }
  });
  return map.has('name') && map.has('value') ? map : null;
}

function rowFromCells(
  cells: string[],
  map: Map<Column, number> | null,
  dictionary: MarkerDictionary,
): { name: string; row: Row } | null {
  const cell = (col: Column) => {
    const i = map?.get(col);
    return i === undefined ? '' : collapse(cells[i] ?? '');
  };

  if (map) {
    const name = cleanName(tokensOf(cell('name')));
    const valueTokens = tokensOf(cell('value'));
    const valueIdx = valueTokens.findIndex(
      (t) => parseValueToken(t) !== null || /^(?:<=|>=|≤|≥|<|>)$/.test(t),
    );
    if (!name || valueIdx === -1) return null;
    let parsed = parseValueToken(valueTokens[valueIdx] as string);
    let next = valueIdx + 1;
    if (!parsed) {
      const cmp = valueTokens[valueIdx] as string;
      const n = valueTokens[next] ? parseValueToken(valueTokens[next] as string) : null;
      if (!n) return null;
      parsed = { ...n, comparator: cmp.startsWith('<') || cmp === '≤' ? '<' : '>' };
      next += 1;
    }
    while (next < valueTokens.length && FLAG_TOKEN.test(valueTokens[next] as string)) next++;
    let unit = cell('unit');
    if (!unit) {
      const inCell = readUnit(valueTokens, next, knownUnits(dictionary, tokensOf(name)));
      unit = inCell?.unit ?? '';
    } else {
      const u = readUnit(tokensOf(unit), 0, knownUnits(dictionary, tokensOf(name)));
      unit = u?.unit ?? '';
    }
    if (!unit) return null;
    return { name, row: { nameTokens: tokensOf(name), value: parsed, unit, tail: cell('range') } };
  }

  // No header row: name cells, then the first cell that is a value, then unit, then range.
  const trimmed = cells.map(collapse);
  const v = trimmed.findIndex(
    (c, i) => i > 0 && tokensOf(c).some((t) => parseValueToken(t) !== null),
  );
  if (v === -1) return null;
  const name = cleanName(tokensOf(trimmed.slice(0, v).filter(Boolean).join(' ')));
  if (!name) return null;
  const rest = tokensOf(trimmed.slice(v).filter(Boolean).join(' '));
  const row = parseRow(['x', ...rest], dictionary, false);
  if (!row) return null;
  return { name, row: { ...row, nameTokens: tokensOf(name) } };
}

// ── A page ──────────────────────────────────────────────────────────────────

const rowText = (cells: string[]) => cells.map(collapse).filter(Boolean).join(' ');

function parsePage(
  page: ReportPageInput,
  dictionary: MarkerDictionary,
  policy: ExtractionPolicy,
): PageParse {
  const readings: ExtractedReading[] = [];
  const unassigned: string[] = [];
  let understood = 0;

  // Table rows first. Lines of text that are just a table's cells are then not
  // read a second time.
  const covered = new Set<string>();
  for (const table of page.tables) {
    let map: Map<Column, number> | null = null;
    for (const cells of table.rows) {
      const nonEmpty = cells.map(collapse).filter(Boolean);
      if (nonEmpty.length === 0) continue;
      for (const c of nonEmpty) covered.add(c);

      const header = headerMap(cells);
      if (header) {
        map = header;
        continue;
      }
      const text = rowText(cells);
      if (!hasNumericToken(tokensOf(text)) || isNoise(text) || QUALITATIVE.test(text)) continue;

      const got = rowFromCells(cells, map, dictionary);
      if (got && plausibleName(got.name, resolveName(dictionary, got.name) !== null)) {
        readings.push(makeReading(got.row, got.name, text, page, dictionary, false));
        understood++;
      } else if (!isRangeFragment(tokensOf(text))) {
        unassigned.push(text);
      }
    }
  }

  // Text lines.
  let pendingName: string | null = null;
  for (const raw of page.text.split(/\r?\n/)) {
    const line = collapse(raw);
    if (!line || covered.has(line)) continue;

    const tokens = tokensOf(line);
    const numeric = hasNumericToken(tokens);

    if (!numeric) {
      // Candidate first half of a wrapped name; qualitative results are understood and not readings.
      pendingName =
        !isNoise(line) && !QUALITATIVE.test(line) && /[a-zA-Z]{3}/.test(line) && line.length <= 80
          ? line
          : null;
      continue;
    }
    if (isNoise(line)) {
      pendingName = null;
      continue;
    }

    const nameless = isRangeFragment(tokens);
    const row = parseRow(tokens, dictionary, nameless && pendingName !== null);
    if (row) {
      const own = cleanName(row.nameTokens);
      let name = own;
      let snippet = line;
      let wrapped = false;
      if (pendingName) {
        const combined = `${pendingName} ${own}`.trim();
        const fragment =
          own === '' ||
          /^[(a-z]/.test(own) ||
          (own.length <= 6 && resolveName(dictionary, own) === null);
        if (
          own === '' ||
          (fragment && (resolveName(dictionary, combined) !== null || own === ''))
        ) {
          name = combined;
          snippet = `${pendingName} ${line}`;
          wrapped = true;
        }
      }
      if (
        plausibleName(name, resolveName(dictionary, name) !== null) &&
        name.length >= 3 &&
        snippet.length <= 300
      ) {
        readings.push(makeReading(row, name, snippet, page, dictionary, wrapped));
        understood++;
        pendingName = null;
        continue;
      }
    }

    pendingName = null;
    if (QUALITATIVE.test(line)) continue; // a qualitative result, not a reading
    if (nameless) continue; // a range fragment ("5.7 - 6.4 % pre-diabetes"), not a named result
    unassigned.push(line);
  }

  const content = understood + unassigned.length;
  const understoodShare = content === 0 ? 0 : Math.round((understood / content) * 1000) / 1000;

  let reason: string | null = null;
  if (readings.length === 0) reason = 'no readings found';
  else if (
    page.method === 'ocr' &&
    page.ocrConfidence !== null &&
    page.ocrConfidence < policy.minOcrConfidence
  ) {
    reason = `OCR confidence ${page.ocrConfidence} is below ${policy.minOcrConfidence}`;
  } else if (understoodShare < policy.minUnderstoodShare) {
    reason = `understood ${Math.round(understoodShare * 100)}% of lines, below ${Math.round(policy.minUnderstoodShare * 100)}%`;
  } else if (unassigned.length > UNASSIGNED_TOLERANCE) {
    reason = `${unassigned.length} numeric lines could not be assigned to a marker`;
  }

  return {
    pageNumber: page.pageNumber,
    readings,
    unassignedNumericLines: unassigned,
    understoodShare,
    readable: reason === null,
    reason,
  };
}

/** Parse every page. Pure and deterministic: the same pages give the same outcome. */
export function parsePages(
  pages: readonly ReportPageInput[],
  dictionary: MarkerDictionary,
  policy: ExtractionPolicy = DEFAULT_EXTRACTION_POLICY,
): ParseOutcome {
  return { pages: pages.map((p) => parsePage(p, dictionary, policy)) };
}
