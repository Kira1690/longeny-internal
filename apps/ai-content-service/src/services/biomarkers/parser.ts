import type { ExtractedReading } from '@longeny/validators';
import { isUnitlessMarker, nameKey } from './dictionary.js';
import { snippetInPage } from './shared-checks.js';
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

/**
 * A number as a lab prints it: plain (`290000`, `5.8`), thousands-grouped
 * (`4,000`, `1,234,567`) or Indian lakh/crore-grouped (`1,50,000`, `4,00,000`).
 * A comma-grouped number is one number, never two.
 */
const NUM = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d{1,2}(?:,\d{2})+,\d{3}(?:\.\d+)?|\d+(?:\.\d+)?`;
/**
 * The same number inside free text (a range cell). Not part of a longer number:
 * it may not follow a digit, comma or point, nor be followed by a digit or ",digit"
 * (so "1,5" is not read as 5 and "4,000" is not read as 4 and 000).
 */
const RANGE_NUM = String.raw`(?<![\d,.])(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3}|\d+)(?:\.\d+)?(?!\d|,\d)`;
const plainNumber = (s: string) => Number(s.replace(/,/g, ''));
const CMP = String.raw`<=|>=|≤|≥|<|>|=`;
/** `5.8`, `<0.5`, `1,200`, `5.8H`, `5.8*` — a whole token. */
const VALUE_TOKEN = new RegExp(String.raw`^(${CMP})?(${NUM})(?:\*|\(?[HL]{1,2}\)?)?$`, 'i');
const FLAG_TOKEN = /^(?:\*|\(?\[?(?:H|L|HH|LL|HIGH|LOW|CRITICAL|ABNORMAL)\]?\)?|↑|↓|▲|▼)$/i;
/**
 * Words a lab prints in a flag column between the result and the range:
 * "High", "Very High", "Normal", "Diabetes", "Borderline High". Skipped, never
 * kept as range text. Only read directly after a value.
 */
const FLAG_WORD =
  /^(?:high|low|normal|very|borderline|diabetes|prediabetes|abnormal|critical|optimal|desirable|elevated|increased|decreased|deficient|insufficient|sufficient|borderline)$/i;
const isFlagToken = (t: string) => FLAG_TOKEN.test(t) || FLAG_WORD.test(t);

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
  // A phone number, an accession or a barcode is not a lab value: no analyte
  // is reported to eight whole digits.
  if ((rawNumber.split('.')[0] ?? '').length > 7) return null;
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

  const between = [
    ...text.matchAll(
      new RegExp(String.raw`(-?${RANGE_NUM})\s*(?:-|–|—|to)\s*(-?${RANGE_NUM})`, 'gi'),
    ),
  ];
  if (between.length > 1) return { low: null, high: null, text };
  if (between.length === 1) {
    const m = between[0] as RegExpMatchArray;
    const low = plainNumber(m[1] as string);
    const high = plainNumber(m[2] as string);
    if (low <= high) return { low, high, text: m[0] };
    return { low: null, high: null, text };
  }
  const upper = new RegExp(
    String.raw`(?:<=|≤|<|up to|upto|less than|below)\s*(${RANGE_NUM})`,
    'i',
  ).exec(text);
  if (upper) return { low: null, high: plainNumber(upper[1] as string), text: upper[0] };
  const lower = new RegExp(String.raw`(?:>=|≥|>|more than|above)\s*(${RANGE_NUM})`, 'i').exec(text);
  if (lower) return { low: plainNumber(lower[1] as string), high: null, text: lower[0] };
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
  /^(?:patient|name|age|sex|gender|dob|date|sample|specimen|collected|collection|received|reported|report|lab|referred|ref by|doctor|dr\.?|consultant|address|phone|tel|mobile|email|e-?mail|barcode|uhid|mrn|visit|bill|invoice|page|printed|authori[sz]ed|verified|checked|signature|nabl|note|notes|method|interpretation|comments?|remarks?|disclaimer|end of|instructions?|kindly|please|clinical|as per|criteria|guidelines?|reference|registered|generated|pid|tat|thanks|therapeutic)\b/i;

const INTERPRETATION_LINE =
  /^(?:desirable|borderline|optimal|near optimal|very high|normal|pre-?diabetes|diabetes|non-?diabetic|criteria|guidelines?)\s*[:(<>≤≥-]/i;

const DATE_LIKE =
  /\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b|\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*,?\s+\d{0,4}[0-9xX]*/i;

const QUALITATIVE = /\b(?:absent|present|negative|positive|nil|trace|not detected|detected)\b/i;

const tokensOf = (line: string) => line.split(' ').filter(Boolean);
const hasNumericToken = (tokens: string[]) => tokens.some((t) => parseValueToken(t) !== null);

/** Words that make the number after them a bound, not a result. */
const BOUND_WORD = /^(?:between|over|under|above|below|than|upto|up|to|and|from|goal|age)$/i;
const AFTER_BOUND = /^(?:or|and|-|–|—|to)$/i;

/**
 * True when every number on the line is a bound — `< 40`, `100 - 129`,
 * `between 100 and 125`, `126 mg/dL or higher` — which is how interpretation
 * grids and reference-range prose read. Such a line is understood and carries
 * no result; it must not be counted as a result the parser failed to place.
 */
function onlyBounds(tokens: string[]): boolean {
  let sawNumber = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as string;
    const numeric = parseValueToken(t);
    const cmpAlone = /^(?:<=|>=|≤|≥|<|>)$/.test(t);
    if (!numeric && !(cmpAlone && tokens[i + 1] && parseValueToken(tokens[i + 1] as string)))
      continue;
    if (cmpAlone) {
      sawNumber = true;
      i += 1;
      continue;
    }
    sawNumber = true;
    const m = numeric as ParsedValue;
    const prev = tokens[i - 1] ?? '';
    const next = tokens[i + 1] ?? '';
    const next2 = tokens[i + 2] ?? '';
    const next3 = tokens[i + 3] ?? '';
    const bound =
      m.comparator !== '=' ||
      (/^(?:19|20)\d{2}$/.test(m.rawNumber) && !isUnit(next)) ||
      BOUND_WORD.test(prev) ||
      (AFTER_BOUND.test(next) && parseValueToken(next2) !== null) ||
      (/^(?:-|–|—|to)$/.test(prev) && parseValueToken(tokens[i - 2] ?? '') !== null) ||
      (isUnit(next) &&
        /^or$/i.test(next2) &&
        /^(?:higher|lower|more|less|above|below)$/i.test(next3)) ||
      /^(?:years?|yrs?|days?|hrs?|hours?|weeks?|months?)$/i.test(next);
    if (!bound) return false;
  }
  return sawNumber;
}

/**
 * An interpretation-grid row: a category label and two or more bare numbers, no unit anywhere and
 * no marker named ("At risk (Prediabetes)  5.7  6.4", "Above Optimal < 200  100- 129"). A reading
 * needs a unit (unless its marker is unitless, and then the marker is named), so such a row can
 * only be a band of a guide: understood, and carrying no result.
 */
function isGridRow(tokens: string[], dictionary: MarkerDictionary): boolean {
  if (tokens.some(isUnit)) return false;
  const numeric = tokens.filter((t) => parseValueToken(t) !== null || /^\d+(?:\.\d+)?-$/.test(t));
  return numeric.length >= 2 && !mentionsMarker(tokens, dictionary);
}

/** A sentence, not a table row: this many words is prose, never `name value unit`. */
const NARRATIVE_TOKENS = 12;

const TRAILING_STOPWORD =
  /\b(?:of|than|is|are|was|were|to|at|in|by|and|or|the|a|an|above|below|between|over|under|about|for|with|from|may|can|be|as|on|that|which|levels?)$/i;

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

/** Does any 1–5 word run in the line name a marker the dictionary knows? */
function mentionsMarker(tokens: string[], dictionary: MarkerDictionary): boolean {
  for (let i = 0; i < tokens.length; i++) {
    for (let len = 1; len <= 5 && i + len <= tokens.length; len++) {
      const run = tokens.slice(i, i + len).join(' ');
      if (run.length >= 3 && dictionary.resolve(run.replace(/[,:;.]+$/, ''))) return true;
    }
  }
  return false;
}

/**
 * The result of a row whose own line carries only the name, range and unit: the
 * next one or two lines hold a lone number, optionally after a method name
 * ("Spectrophotometry  100.00"). Method words never resolve to a marker.
 */
function findLoneResult(
  lines: readonly string[],
  at: number,
  consumed: ReadonlySet<number>,
  dictionary: MarkerDictionary,
): { token: string; index: number } | null {
  for (let k = at + 1; k <= at + 2 && k < lines.length; k++) {
    const line = lines[k] as string;
    if (!line || consumed.has(k)) continue;
    const t = tokensOf(line);
    const last = t[t.length - 1] as string;
    const parsed = parseValueToken(last);
    const prefix = t.slice(0, -1);
    // A bare method line ("Calculated") between the row and its result is skipped.
    if (
      !parsed &&
      t.length <= 3 &&
      !t.some((w) => /\d/.test(w)) &&
      dictionary.resolve(line) === null
    ) {
      continue;
    }
    if (!parsed || parsed.comparator !== '=') return null;
    if (prefix.length > 3 || prefix.some((w) => /\d/.test(w))) return null;
    if (prefix.length > 0 && dictionary.resolve(prefix.join(' ')) !== null) return null;
    return { token: last, index: k };
  }
  return null;
}

// ── The test name, without its method ────────────────────────────────────────

/** Exact printed forms the dictionary knows (marker names and spellings), as name keys. */
const knownForms = new WeakMap<MarkerDictionary, Set<string>>();
function isKnownForm(dictionary: MarkerDictionary, name: string): boolean {
  let forms = knownForms.get(dictionary);
  if (!forms) {
    forms = new Set<string>();
    for (const def of dictionary.all()) {
      forms.add(nameKey(def.name));
      for (const synonym of def.synonyms) forms.add(nameKey(synonym));
    }
    knownForms.set(dictionary, forms);
  }
  return forms.has(nameKey(name));
}

/**
 * Words that qualify WHICH test is meant (sample, fraction), as against the way it
 * was measured. "Bilirubin (Total)" and "Glucose (Fasting)" name a test.
 */
const QUALIFIER_WORD =
  /^(?:total|direct|indirect|free|bound|conjugated|unconjugated|delta|fasting|random|serum|plasma|urine|blood|absolute)$/i;

/**
 * Does a bracketed group belong to the test name, or does it describe the method?
 * It belongs when it is a spelling the dictionary knows ("ALT", "HCT", "Hb",
 * "Glycosylated Haemoglobin": an abbreviation or alias of a marker) or a qualifier
 * word ("Total", "Fasting"). Everything else is method text: "Calculated",
 * "Biuret", "UV, P5P IFCC", "Electrical impedance", "Light scattering-Flow
 * cytometry method".
 */
function groupBelongsToName(inner: string, dictionary: MarkerDictionary): boolean {
  const text = collapse(inner);
  if (!text) return false;
  return QUALIFIER_WORD.test(text) || dictionary.resolve(text) !== null;
}

/**
 * The test name without trailing method groups, as a lab prints
 * `S.G.P.T (ALT)(UV, P5P IFCC)`, `MCV (Calculated)`, `GGT(G-glutamyl-carboxy-nitroanilide)`.
 *
 * Rules, in order:
 *  1. A name the dictionary knows exactly as printed is kept whole, brackets
 *     included ("Urea (calculated)", "HbA1c (Glycosylated Haemoglobin)").
 *  2. Otherwise the brackets directly after the name are read left to right; a
 *     group that belongs to the name (see `groupBelongsToName`) is kept, written
 *     with one space before it ("PCV(HCT)" becomes "PCV (HCT)"), and the first group
 *     that does not, with everything after it, is dropped.
 *  3. Text that follows a bracket without being a bracket itself, an unbalanced
 *     bracket, or a name that begins with a bracket is left alone: nothing is guessed.
 *
 * The method is not stored: the reading has no column for it, and the whole printed
 * line stays in the snippet.
 */
export function splitMethodGroups(name: string, dictionary: MarkerDictionary): string {
  const printed = collapse(name);
  const open = printed.indexOf('(');
  if (open <= 0 || isKnownForm(dictionary, cleanName(tokensOf(printed)))) return printed;
  const base = printed.slice(0, open).trim();
  let kept = base;
  let rest = printed.slice(open);
  for (let group = /^\(([^()]*)\)\s*/.exec(rest); group; group = /^\(([^()]*)\)\s*/.exec(rest)) {
    if (!groupBelongsToName(group[1] as string, dictionary)) break;
    kept = `${kept} (${collapse(group[1] as string)})`;
    rest = rest.slice(group[0].length);
  }
  // Only a method group (balanced, starting with a bracket, followed by nothing but punctuation) is dropped.
  const dropsMethod = rest.startsWith('(') && /^(?:\([^()]*\)\s*)+[\s:.\-–—]*$/.test(rest);
  if (!dropsMethod && rest !== '') return printed;
  return kept;
}

// ── Row parsing ─────────────────────────────────────────────────────────────

interface Row {
  nameTokens: string[];
  value: ParsedValue;
  unit: string;
  tail: string;
  /** Set by the table path when the range cell is judged on its own; wins over parsing `tail`. */
  labRange?: ExtractedReading['labRange'];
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

const RANGE_SHAPE = /^(?:(?:<=|>=|≤|≥|<|>)\s*)?\d[\d.,]*(?:\s*(?:-|–|—|to)\s*\d[\d.,]*)?$/i;

/** `< 5.70 %` / `70.00 - 100.00 mg/dL`: a range, then the unit that closes the cell. */
function rangeThenUnit(
  tokens: string[],
  from: number,
  known: ReadonlySet<string>,
): { range: string; unit: string; end: number } | null {
  for (let j = from + 1; j < tokens.length && j <= from + 5; j++) {
    const range = tokens.slice(from, j).join(' ');
    if (!RANGE_SHAPE.test(range)) continue;
    const unit = readUnit(tokens, j, known);
    if (unit) return { range, unit: unit.unit, end: j + unit.used };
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
    while (i < tokens.length && isFlagToken(tokens[i] as string)) i++;
    const known = knownUnits(dictionary, nameTokens);
    const unit = readUnit(tokens, i, known);
    if (unit) {
      const tail = tokens
        .slice(i + unit.used)
        .filter((t) => !isFlagToken(t))
        .join(' ');
      return { nameTokens, value: parsed, unit: unit.unit, tail };
    }
    // Real layouts: `value  flag  range  unit` — the range sits BEFORE the unit.
    const afterRange = rangeThenUnit(tokens, i, known);
    if (afterRange) {
      return {
        nameTokens,
        value: parsed,
        unit: afterRange.unit,
        tail: [afterRange.range, ...tokens.slice(afterRange.end).filter((t) => !isFlagToken(t))]
          .join(' ')
          .trim(),
      };
    }
    // A result with no unit at all (`A/G Ratio  1.58  0.9 - 2.9`): read only when the name is a
    // marker the dictionary knows to be unitless, and only when what follows the number is
    // nothing or a printed range. A bare number on a line the dictionary cannot place is not a reading.
    if (nameTokens.length > 0 && isUnitlessMarker(resolveName(dictionary, cleanName(nameTokens)))) {
      const after = tokens
        .slice(i)
        .filter((t) => !isFlagToken(t))
        .join(' ')
        .trim();
      if (after === '' || RANGE_SHAPE.test(after)) {
        return { nameTokens, value: parsed, unit: '', tail: after };
      }
    }
  }
  return null;
}

const cleanName = (tokens: string[]) =>
  tokens
    .join(' ')
    .replace(/^[\s:.\-–—*=,]+|[\s:.\-–—*=,]+$/g, '')
    .replace(/^(?:\*|H|L)\s+(?=\S)/, '')
    .replace(/\s+(?:HH|LL|H|L|\*|↑|↓)$/, '')
    .trim();

/** Bare modifiers a lab prints as the row name under a group heading: "Total", "Direct", "Indirect". */
const BARE_MODIFIER = /^(?:total|direct|indirect|free|bound|conjugated|unconjugated|delta)$/i;

/** A valueless line short enough to be a group heading ("Bilirubin"): words only, no bracket, no colon. */
function groupHeaderLine(line: string): boolean {
  return (
    /^[A-Za-z][A-Za-z .,&/-]*$/.test(line) &&
    line.split(' ').length <= 3 &&
    line.length >= 3 &&
    !isNoise(line) &&
    !QUALITATIVE.test(line) &&
    !BARE_MODIFIER.test(line) &&
    !METHOD_NAME.test(line)
  );
}

/** Words that make a "name" a sentence or an instruction rather than a test. */
const SENTENCE_WORDS =
  /\b(?:ignore|disregard|instructions?|system|assistant|prompt|output|please|report as|you)\b/i;

/**
 * Analytical methods a lab prints on the line under a test name. They are never
 * the test: when page text arrives with the method line standing where the name
 * should be, the row is refused and the page goes to the fallback.
 */
const METHOD_NAME =
  /^(?:hplc|hexokinase|spectrophotometry|spectrophotometric|calculated|derived|colou?rimetric|colou?rimetry|turbidimetry|turbidimetric|nephelometry|immunoassay|immunoturbidimetry|chemiluminescence|clia|eclia|elisa|enzymatic|photometry|photometric|jaffe|god-?pod|ise|ion selective electrode|electrical impedance|flow cytometry|microscopic|microscopy|chromatography|electrophoresis|capillary|boronate|immunoinhibition|uricase|glucose oxidase|kinetic)\b/i;

/**
 * A name worth keeping: letters in it, not a sentence. A name the dictionary
 * knows is accepted as is; an unknown one has to look like a test name, so text
 * that merely sits next to a number and a unit is not turned into a reading.
 */
function plausibleName(name: string, known: boolean): boolean {
  const letters = (name.match(/[a-zA-Z]/g) ?? []).length;
  if (letters < 2 || name.length > 120) return false;
  if (known) return name.split(' ').length <= 12;
  if (METHOD_NAME.test(name)) return false;
  return (
    name.split(' ').length <= 7 &&
    !SENTENCE_WORDS.test(name) &&
    // "2. Target goals of", "Diabetes: Fasting Plasma Glucose levels of": a fragment of
    // a sentence that happens to sit next to a number and a unit.
    !/^\d+[.)]\s/.test(name) &&
    !TRAILING_STOPWORD.test(name) &&
    !/:\s*\S/.test(name)
  );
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
  const labRange = row.labRange !== undefined ? row.labRange : parseRange(row.tail);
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

// ── Tables, read by column ──────────────────────────────────────────────────
//
// An OCR table arrives as rows of cells. Scanned lab reports break the older
// reading of it in four ways: the header row has fewer (or differently placed)
// cells than the data rows because the flag column has no heading; the method a
// lab prints under a test name ("Hexokinase", "Calculated") sits in the name
// cell; the heading may be missing from the table altogether; and a range cell
// may be garbled. So the columns are found from the header text AND the cell
// contents, each header guess is checked against what is actually in that
// column, and the name is taken from the name column only.

const rowText = (cells: string[]) => cells.map(collapse).filter(Boolean).join(' ');

/** What a header cell calls a column. Method is only recognised so it can be ignored. */
const HEADER_ROLES: [Column | 'method', RegExp][] = [
  ...COLUMN_WORDS,
  ['method', /^method(?:ology)?$/i],
];

function headerRoles(row: string[]): Map<Column | 'method', number> {
  const roles = new Map<Column | 'method', number>();
  row.forEach((cell, i) => {
    const c = collapse(cell);
    if (!c) return;
    for (const [role, re] of HEADER_ROLES) {
      if (!roles.has(role) && re.test(c)) {
        roles.set(role, i);
        break;
      }
    }
  });
  return roles;
}

export interface TablePlan {
  /** Index of the first row that can hold a result (after the header row, when there is one). */
  first: number;
  hasHeader: boolean;
  name: number;
  value: number;
  /** Null when the unit is printed inside the result cell. */
  unit: number | null;
  range: number | null;
}

const RANGE_CELL = /(?:<=|>=|≤|≥|<|>)\s*\d|\d\s*(?:-|–|—|to)\s*\d/i;

interface CellKind {
  plain: boolean;
  plainWithUnit: boolean;
  unit: boolean;
  range: boolean;
  alpha: boolean;
  digit: boolean;
}

function kindOf(cell: string): CellKind {
  const toks = tokensOf(cell);
  const first = toks[0] === undefined ? null : parseValueToken(toks[0]);
  const rangeLike = RANGE_CELL.test(cell);
  const rest = toks.slice(1).filter((t) => !isFlagToken(t));
  const unitAfter = rest.length > 0 && readUnit(rest, 0, new Set())?.used === rest.length;
  const plain =
    first !== null && first.comparator === '=' && !rangeLike && (rest.length === 0 || unitAfter);
  const unit = toks.length > 0 && readUnit(toks, 0, new Set())?.used === toks.length;
  return {
    plain,
    plainWithUnit: plain && unitAfter,
    unit,
    range: rangeLike,
    digit: /\d/.test(cell),
    alpha: /[a-zA-Z]{3}/.test(cell) && !unit && !toks.every(isFlagToken),
  };
}

/**
 * Decide which column is which. Null when the table does not look like a
 * results table (an interpretation grid, a letterhead, a layout this does not
 * recognise): the caller then reads it the way it always did.
 */
export function planTable(rows: readonly string[][]): TablePlan | null {
  const grid = rows.map((r) => r.map(collapse));
  const width = Math.max(0, ...grid.map((r) => r.length));
  if (width < 2) return null;

  let headerAt = -1;
  let header = new Map<Column | 'method', number>();
  for (let i = 0; i < Math.min(grid.length, 4); i++) {
    const roles = headerRoles(grid[i] as string[]);
    if (roles.has('name') && roles.size >= 2) {
      headerAt = i;
      header = roles;
      break;
    }
  }
  const first = headerAt + 1;

  // Column profiles over the rows after the header.
  const kinds = grid.slice(first).map((r) => r.map(kindOf));
  const cells = grid.slice(first);
  const share = (col: number, pick: (k: CellKind) => boolean) => {
    let filled = 0;
    let hit = 0;
    cells.forEach((r, ri) => {
      if (!(r[col] ?? '')) return;
      filled++;
      if (pick((kinds[ri] as CellKind[])[col] as CellKind)) hit++;
    });
    return filled === 0 ? 0 : hit / filled;
  };
  const cols = Array.from({ length: width }, (_, i) => i);
  const fits = (col: number | undefined, pick: (k: CellKind) => boolean) =>
    col !== undefined && col < width && share(col, pick) >= 0.5;

  const isAlpha = (k: CellKind) => k.alpha;
  const isPlain = (k: CellKind) => k.plain;
  const isUnitCell = (k: CellKind) => k.unit;
  const isRange = (k: CellKind) => k.range;
  const hasDigit = (k: CellKind) => k.digit;

  const name = fits(header.get('name'), isAlpha)
    ? (header.get('name') as number)
    : cols.find((c) => share(c, isAlpha) >= 0.5);
  if (name === undefined) return null;

  const value = fits(header.get('value'), (k) => k.plain || k.range)
    ? (header.get('value') as number)
    : cols.find((c) => c !== name && share(c, isPlain) >= 0.5);
  if (value === undefined || value === name) return null;

  let unit: number | null = fits(header.get('unit'), isUnitCell)
    ? (header.get('unit') as number)
    : (cols
        .filter((c) => c !== name && c !== value && share(c, isUnitCell) >= 0.5)
        .sort((a, b) => share(b, isUnitCell) - share(a, isUnitCell) || b - a)[0] ?? null);
  if (unit === null && share(value, (k) => k.plainWithUnit) < 0.5) return null;
  if (unit === value) unit = null;

  const rangeHeader = header.get('range');
  const range: number | null =
    rangeHeader !== undefined &&
    rangeHeader !== name &&
    rangeHeader !== value &&
    rangeHeader !== unit &&
    (share(rangeHeader, isRange) >= 0.3 || share(rangeHeader, hasDigit) >= 0.5)
      ? rangeHeader
      : (cols
          .filter((c) => c !== name && c !== value && c !== unit && share(c, isRange) >= 0.5)
          .sort((a, b) => share(b, isRange) - share(a, isRange) || a - b)[0] ?? null);

  return { first, hasHeader: headerAt >= 0, name, value, unit, range };
}

/**
 * The name cell without the analytical method a lab prints under the test
 * ("GLUCOSE, FASTING, PLASMA Hexokinase" → "GLUCOSE, FASTING, PLASMA"). A name
 * the dictionary knows is kept as printed. Otherwise the name is cut at the
 * first method word; if text sits between the name and the method (a watermark
 * that landed in the cell) the longest leading run the dictionary knows wins.
 */
export function stripMethod(name: string, dictionary: MarkerDictionary): string {
  const clean = (t: string[]) => cleanName(t);
  const tokens = tokensOf(splitMethodGroups(name, dictionary));
  if (resolveName(dictionary, clean(tokens)) !== null) return clean(tokens);
  for (let k = 1; k < tokens.length; k++) {
    if (!METHOD_NAME.test(tokens.slice(k).join(' '))) continue;
    for (let j = k; j >= 1; j--) {
      const head = clean(tokens.slice(0, j));
      if (head && resolveName(dictionary, head) !== null) return head;
    }
    return clean(tokens.slice(0, k));
  }
  return clean(tokens);
}

/** Words that may stand in a range cell besides numbers, comparators and the unit. */
const RANGE_WORD =
  /^(?:to|up|upto|less|than|below|above|more|and|male|females?|males?|adults?|children|child|m|f)[:,]?$/i;

/**
 * A printed range read from its own cell. Stricter than `parseRange`: a cell
 * with anything in it besides a range (`130.00 borat`, a dropped `<` leaving
 * `200.00`) is kept as printed text with no bounds, so no limit is guessed.
 */
function rangeFromCell(cell: string, unit: string): ExtractedReading['labRange'] {
  const text = collapse(cell);
  if (!text) return null;
  const toks = tokensOf(text).filter((t) => !isFlagToken(t));
  const body = toks.filter((t) => t.toLowerCase() !== unit.toLowerCase() && !isUnit(t));
  const parsed = parseRange(body.join(' '));
  if (!parsed) return null;
  // Anything in the cell besides a range — noise words, a number the range does not account for.
  const numbers = (t: string) => t.match(new RegExp(RANGE_NUM, 'g'))?.length ?? 0;
  const garbled =
    body.some((t) => /[a-zA-Z]/.test(t) && !RANGE_WORD.test(t) && !isUnit(t)) ||
    numbers(body.join(' ')) > numbers(parsed.text);
  if (garbled) return { low: null, high: null, text: text.slice(0, 120) };
  return parsed;
}

/** A row's value cell: `245.00`, `104 H`, `< 0.5`, `245.00 Very High`, `212 mg/dL`. */
function readValueCell(
  cell: string,
  dictionary: MarkerDictionary,
  name: string,
  unitCell: string,
): { value: ParsedValue; unit: string } | null {
  const toks = tokensOf(cell);
  const at = toks.findIndex((t) => parseValueToken(t) !== null || /^(?:<=|>=|≤|≥|<|>)$/.test(t));
  if (at === -1) return null;
  let parsed = parseValueToken(toks[at] as string);
  let next = at + 1;
  if (!parsed) {
    const cmp = toks[at] as string;
    const n = toks[next] ? parseValueToken(toks[next] as string) : null;
    if (!n || n.comparator !== '=') return null;
    parsed = { ...n, comparator: cmp.startsWith('<') || cmp === '≤' ? '<' : '>' };
    next += 1;
  }
  const known = knownUnits(dictionary, tokensOf(name));
  const rest = toks.slice(next).filter((t) => !isFlagToken(t));
  const unit =
    readUnit(tokensOf(unitCell), 0, known)?.unit ??
    (unitCell ? '' : readUnit(rest, 0, known)?.unit);
  return unit ? { value: parsed, unit } : null;
}

/** Candidates for a reading's snippet, best first; the first one found on the page text is used. */
function provenSnippet(pageText: string, candidates: string[]): string {
  for (const c of candidates) if (c && snippetInPage(pageText, c)) return c;
  return candidates[0] as string;
}

/**
 * The page's own lines around a table row, joined, when the row as the table gives it is not a
 * run of the page text. Textract prints each cell as a line of its own, and a name that wraps
 * over two lines ("GLUCOSE, FASTING," ... "PLASMA") has the result, status, range and unit
 * between its halves, so name + result + unit in table order is not on the page in that order.
 * The smallest run of consecutive lines around the result's line that holds every word of the
 * name and the unit is a stretch of the page by construction. Null when no such run exists.
 */
function pageLinesAround(
  pageText: string,
  valueCell: string,
  name: string,
  unit: string,
): string | null {
  const lines = pageText.split(/\r?\n/).map(collapse).filter(Boolean);
  const valueToken = tokensOf(collapse(valueCell)).find((t) => parseValueToken(t) !== null);
  if (!valueToken) return null;
  const need = [...tokensOf(name), ...(unit ? [unit] : [])].map((w) => w.toLowerCase());
  for (let at = 0; at < lines.length; at++) {
    if (!tokensOf(lines[at] as string).includes(valueToken)) continue;
    const spans: [number, number][] = [];
    for (let from = Math.max(0, at - 3); from <= at; from++)
      for (let to = at; to <= Math.min(lines.length - 1, at + 6); to++) spans.push([from, to]);
    spans.sort((a, b) => a[1] - a[0] - (b[1] - b[0]));
    for (const [from, to] of spans) {
      const run = lines.slice(from, to + 1).join(' ');
      const have = new Set(tokensOf(run).map((w) => w.toLowerCase()));
      if (need.every((w) => have.has(w)) && run.length <= 300) return run;
    }
  }
  return null;
}

interface TableRead {
  readings: ExtractedReading[];
  unassigned: string[];
}

function readTableByPlan(
  rows: readonly string[][],
  plan: TablePlan,
  page: ReportPageInput,
  dictionary: MarkerDictionary,
): TableRead {
  const out: TableRead = { readings: [], unassigned: [] };
  let pendingName: string | null = null;
  // A row that has its name, unit and range but whose result is drawn in a row below.
  let partial: { cells: string[]; text: string } | null = null;

  const flushPartial = () => {
    if (partial && !onlyBounds(tokensOf(partial.text))) out.unassigned.push(partial.text);
    partial = null;
  };

  const emit = (cells: string[], text: string, wrapped: boolean): boolean => {
    const cell = (i: number | null) => (i === null ? '' : (cells[i] ?? ''));
    const own = stripMethod(cell(plan.name), dictionary);
    let name = own;
    let isWrapped = wrapped;
    if (pendingName) {
      const combined = `${pendingName} ${own}`.trim();
      if (
        own === '' ||
        (resolveName(dictionary, own) === null && resolveName(dictionary, combined) !== null)
      ) {
        name = combined;
        isWrapped = true;
      }
    }
    const got = readValueCell(cell(plan.value), dictionary, name, cell(plan.unit));
    if (!got || !name) return false;
    if (!plausibleName(name, resolveName(dictionary, name) !== null) || name.length < 3)
      return false;
    const row: Row = {
      nameTokens: tokensOf(name),
      value: got.value,
      unit: got.unit,
      tail: cell(plan.range),
      labRange: plan.range === null ? null : rangeFromCell(cell(plan.range), got.unit),
    };
    const nameCell = collapse(cell(plan.name));
    const snippet = provenSnippet(page.text, [
      text,
      [name, collapse(cell(plan.value)), got.unit].filter(Boolean).join(' '),
      [nameCell, collapse(cell(plan.value))].filter(Boolean).join(' '),
      [name, collapse(cell(plan.value))].filter(Boolean).join(' '),
      pageLinesAround(page.text, cell(plan.value), name, got.unit) ?? '',
    ]);
    out.readings.push(makeReading(row, name, snippet, page, dictionary, isWrapped));
    pendingName = null;
    return true;
  };

  for (const raw of rows.slice(plan.first)) {
    const cells = raw.map(collapse);
    const text = rowText(cells);
    if (!text) continue;
    const nameCell = collapse(cells[plan.name] ?? '');
    const valueCell = collapse(cells[plan.value] ?? '');
    const numeric = hasNumericToken(tokensOf(text));

    // A result drawn in the row below its name: complete the held row.
    if (
      partial &&
      valueCell &&
      !collapse(cells[plan.unit ?? -1] ?? '') &&
      (nameCell === '' || METHOD_NAME.test(nameCell))
    ) {
      const merged = [...partial.cells];
      merged[plan.value] = valueCell;
      const both = `${partial.text} ${text}`;
      const held = partial;
      partial = null;
      if (emit(merged, both, true)) continue;
      out.unassigned.push(held.text);
      continue;
    }
    flushPartial();

    // A method sitting in a row of its own, or a heading: never a test, never a reading.
    if (!numeric) {
      const own = stripMethod(nameCell, dictionary);
      pendingName =
        nameCell &&
        !METHOD_NAME.test(nameCell) &&
        !isNoise(text) &&
        !QUALITATIVE.test(text) &&
        /[a-zA-Z]{3}/.test(own)
          ? own
          : null;
      continue;
    }
    if (isNoise(text) || QUALITATIVE.test(text)) {
      pendingName = null;
      continue;
    }

    if (!valueCell) {
      // Name and unit present, result missing from its cell: wait for the row below.
      if (nameCell && collapse(cells[plan.unit ?? -1] ?? '')) {
        partial = { cells, text };
        continue;
      }
      if (onlyBounds(tokensOf(text))) continue;
      if (!isRangeFragment(tokensOf(text))) out.unassigned.push(text);
      continue;
    }

    if (!emit(cells, text, false)) {
      // A ragged row the column plan does not fit: read it by shape, as an unplanned table is.
      const shaped = rowFromCells(cells, null, dictionary);
      if (shaped) {
        const name = stripMethod(shaped.name, dictionary);
        if (name && plausibleName(name, resolveName(dictionary, name) !== null)) {
          out.readings.push(makeReading(shaped.row, name, text, page, dictionary, false));
          pendingName = null;
          continue;
        }
      }
      pendingName = null;
      // An interpretation grid row (`Optimal < 40 < 100`) is understood and carries no result.
      if (!isRangeFragment(tokensOf(text)) && !onlyBounds(tokensOf(text)))
        out.unassigned.push(text);
    }
  }
  flushPartial();
  return out;
}

// ── A page ──────────────────────────────────────────────────────────────────

function parsePage(
  page: ReportPageInput,
  dictionary: MarkerDictionary,
  policy: ExtractionPolicy,
): PageParse {
  const readings: ExtractedReading[] = [];
  const unassigned: string[] = [];
  let understood = 0;

  // Table rows first. A table whose columns can be identified is read by column
  // (name cell, result cell, unit cell, range cell); any other table is read row
  // by row as before. Lines of text that are just a table's cells are then not
  // read a second time.
  const covered = new Set<string>();
  const coveredTokens = new Set<string>();
  for (const table of page.tables) {
    const plan = planTable(table.rows);
    if (plan) {
      const read = readTableByPlan(table.rows, plan, page, dictionary);
      readings.push(...read.readings);
      unassigned.push(...read.unassigned);
      understood += read.readings.length;
      for (const cells of table.rows)
        for (const c of cells) for (const t of tokensOf(collapse(c))) coveredTokens.add(t);
      continue;
    }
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
      } else if (
        !isRangeFragment(tokensOf(text)) &&
        !onlyBounds(tokensOf(text)) &&
        !isGridRow(tokensOf(text), dictionary)
      ) {
        unassigned.push(text);
      }
    }
  }

  // Text lines.
  const lines = page.text.split(/\r?\n/).map(collapse);
  const consumed = new Set<number>();
  let pendingName: string | null = null;
  let groupHeader: string | null = null;
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at] as string;
    if (!line || covered.has(line) || consumed.has(at)) continue;

    const tokens = tokensOf(line);
    const numeric = hasNumericToken(tokens);
    // A numeric line made only of words that sit in a table read by column is that
    // table's cell (Textract prints every cell as a line of its own): already read.
    if (numeric && coveredTokens.size > 0 && tokens.every((t) => coveredTokens.has(t))) continue;

    if (!numeric) {
      // A group heading ("Bilirubin") above bare-modifier rows ("Total", "Direct", "Indirect").
      // A method line under a row ("(Jaffe)") neither starts nor ends a group.
      if (groupHeaderLine(line)) groupHeader = line;
      else if (!line.startsWith('(') && !METHOD_NAME.test(line)) groupHeader = null;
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
    let row = parseRow(tokens, dictionary, nameless && pendingName !== null);
    let rowSnippet = line;
    let split = false;

    // `Triglycerides  < 150.00  mg/dL` with the result drawn on a nearby line
    // (labs centre a result vertically in a tall row). The comparator number is the
    // printed range; the result is the lone number just below or above.
    if (row && row.value.comparator !== '=' && row.tail === '') {
      const found = findLoneResult(lines, at, consumed, dictionary);
      if (found) {
        const joined = [...row.nameTokens, found.token, ...tokens.slice(row.nameTokens.length)];
        const merged = parseRow(joined, dictionary, false);
        if (merged) {
          row = merged;
          rowSnippet = lines
            .slice(at, found.index + 1)
            .filter(Boolean)
            .join(' ');
          consumed.add(found.index);
          split = true;
        }
      }
    }

    if (row) {
      const own = stripMethod(cleanName(row.nameTokens), dictionary);
      let name = own;
      let snippet = rowSnippet;
      let wrapped = split;
      const carried = groupHeader !== null && BARE_MODIFIER.test(own);
      if (carried) {
        // The heading is the first half of the name; the snippet stays the row's own line.
        name = `${groupHeader} ${own}`;
      } else if (pendingName) {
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
          snippet = `${pendingName} ${rowSnippet}`;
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
        if (!carried) groupHeader = null;
        continue;
      }
    }

    pendingName = null;
    groupHeader = null;
    if (QUALITATIVE.test(line)) continue; // a qualitative result, not a reading
    if (nameless) continue; // a range fragment ("5.7 - 6.4 % pre-diabetes"), not a named result
    if (onlyBounds(tokens)) continue; // interpretation grid or reference-range prose
    if (isGridRow(tokens, dictionary)) continue; // a band of a guide: label and bare numbers
    // Prose is not a table row. One that names a marker beside a bare number and a
    // unit is still counted, so a result stated only in a sentence is not lost silently.
    if (tokens.length >= NARRATIVE_TOKENS && !mentionsMarker(tokens, dictionary)) continue;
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
