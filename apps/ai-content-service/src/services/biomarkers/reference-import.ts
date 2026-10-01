import type { BenchmarkTier, RangeSex, ReferenceTier } from '@longeny/types';
import { validateTiers } from './tiers.js';

/**
 * Reads the client's biomarker reference sheet into reference rows.
 *
 * The sheet is `;`-delimited and Windows-1252 (en-dashes, µ and ³ arrive as single
 * bytes 0x96/0xB5/0xB3, which is why it looks corrupted when read as UTF-8 or
 * Latin-1). Nothing is fixed silently:
 *  - a row whose tiers overlap, leave a gap or repeat a tier loads as `needs_review`
 *    with the reason, and never produces a tier
 *  - a row whose ranges cannot be read is `rejected`: listed, not seeded
 *
 * Tiers are inclusive. An exclusive bound (`<4.7`, `>5.6`) is moved EXCLUSIVE_EPSILON
 * (0.0001, the storage precision) inward (`≤4.6999`, `≥5.6001`), so no storable value
 * falls between it and the neighbouring tier. `<=N`, `>=N` and `a–b` stay as written.
 */

export const REFERENCE_SOURCE = 'client-reference-sheet-2025-10-24';

export interface ReferenceSeedRow {
  sourceRowId: number;
  source: string;
  panelName: string;
  markerCode: string;
  markerName: string;
  unit: string;
  sex: RangeSex;
  ageMinYears: number | null;
  ageMaxYears: number | null;
  timeContext: string | null;
  labReference: string | null;
  kind: 'numeric' | 'qualitative';
  tiers: ReferenceTier[];
  qualitativeLabels: string[];
  reviewStatus: 'ok' | 'needs_review';
  reviewNote: string | null;
  rawLabels: string;
  rawRanges: string;
}

export interface RejectedRow {
  sourceRowId: number;
  panelName: string;
  markerName: string;
  reason: string;
  rawRanges: string;
}

export interface ReferenceImport {
  rows: ReferenceSeedRow[];
  rejected: RejectedRow[];
}

export interface ImportReport {
  total: number;
  ok: number;
  needsReview: number;
  rejected: number;
  reviewRows: {
    sourceRowId: number;
    markerName: string;
    sex: RangeSex;
    timeContext: string | null;
    reason: string;
  }[];
  rejectedRows: RejectedRow[];
}

// ── CSV ──────────────────────────────────────────────────────

/** RFC-4180-style reader with a `;` delimiter and `""` escapes. */
export function parseCsv(text: string, delimiter = ';'): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let sawField = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      sawField = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
      sawField = true;
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      if (sawField || field !== '') {
        row.push(field);
        rows.push(row);
      }
      row = [];
      field = '';
      sawField = false;
    } else {
      field += ch;
      sawField = true;
    }
  }
  if (sawField || field !== '') {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const nullable = (v: string | undefined): string | null => {
  const t = (v ?? '').trim();
  return t === '' || t.toUpperCase() === 'NULL' ? null : t;
};

// ── Ranges ───────────────────────────────────────────────────

const TIER_BY_LABEL: Record<string, BenchmarkTier> = {
  low: 'low',
  'sub optimal': 'sub_optimal',
  optimal: 'optimal',
  'above optimal': 'above_optimal',
  high: 'high',
};

const labelKey = (s: string) => s.toLowerCase().replace(/[-_]/g, ' ').replace(/\s+/g, ' ').trim();

/** Dash variants, plus the replacement characters a mis-decoded dash turns into. */
const DASH = '[-\\u2010-\\u2015\\u2212\\uFFFD?]';
const NUM = '(\\d+(?:\\.\\d+)?)';

/**
 * How far an exclusive bound sits from its number: the storage precision of
 * `numeric(14,4)`. "<4.7" is "at most 4.6999", so no value a lab can report and we
 * can store falls between it and the next tier. Encoding it one printed step inward
 * ("4.6") would drop 4.65 into a gap and place it in the lower tier.
 */
export const EXCLUSIVE_EPSILON = 0.0001;

const round4 = (n: number) => Number(n.toFixed(4));

/** One range as printed → an inclusive tier span; null when it cannot be read. */
export function parseRangeToken(raw: string): { min: number | null; max: number | null } | null {
  const t = raw.trim().replace(/\s+/g, '');
  // "≤x" / "<=x" and "≥x" / ">=x" name x itself, so x is kept as written.
  let m = new RegExp(`^(?:<=|\u2264)${NUM}$`).exec(t);
  if (m) return { min: null, max: Number(m[1]) };
  m = new RegExp(`^(?:>=|\u2265)${NUM}$`).exec(t);
  if (m) return { min: Number(m[1]), max: null };
  m = new RegExp(`^<${NUM}$`).exec(t);
  if (m) {
    return { min: null, max: round4(Number(m[1]) - EXCLUSIVE_EPSILON) };
  }
  m = new RegExp(`^>${NUM}$`).exec(t);
  if (m) {
    return { min: round4(Number(m[1]) + EXCLUSIVE_EPSILON), max: null };
  }
  m = new RegExp(`^${NUM}${DASH}${NUM}$`).exec(t);
  if (m) return { min: Number(m[1]), max: Number(m[2]) };
  m = new RegExp(`^${NUM}$`).exec(t);
  if (m) return { min: Number(m[1]), max: Number(m[1]) };
  return null;
}

/** `["a", "b"]` as JSON, or `a,b` as the urine rows write it. */
function listOf(raw: string): string[] {
  const t = raw.trim();
  if (t.startsWith('[')) {
    try {
      const parsed = JSON.parse(t) as unknown;
      if (Array.isArray(parsed)) return parsed.map((x) => String(x).trim());
    } catch {
      /* fall through to the plain split */
    }
  }
  return t.split(',').map((x) => x.trim());
}

// ── Codes ────────────────────────────────────────────────────

/** `Hematocrit(pcv)` → `hematocrit`; `Lipoprotein (a) [Lp(a)]` keeps the 1–2 character `(a)`. */
export function slugMarkerName(name: string): string {
  let s = name;
  s = s.replace(/\s*[([]([^()[\]]{3,})[)\]]/g, '');
  s = s
    .toLowerCase()
    .replace(/%/g, ' percent ')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return /^[a-z]/.test(s) ? s : `m_${s}`;
}

// ── Rows ─────────────────────────────────────────────────────

const AGE_BANDS: Record<string, { min: number | null; max: number | null }> = {
  adult: { min: 18, max: null },
};

const SEXES: Record<string, RangeSex> = { m: 'male', f: 'female' };

export function parseReferenceCsv(bytes: Uint8Array): ReferenceImport {
  const text = new TextDecoder('windows-1252').decode(bytes);
  const table = parseCsv(text);
  const header = (table.shift() ?? []).map((h) => h.trim());
  const col = (name: string) => header.indexOf(name);
  const c = {
    id: col('id'),
    panel: col('panel_name'),
    marker: col('biomarker_name'),
    unit: col('unit'),
    labRef: col('laboratory_reference'),
    sex: col('gender'),
    age: col('age_range'),
    time: col('time_context'),
    labels: col('category_labels'),
    ranges: col('category_ranges'),
  };
  for (const [k, v] of Object.entries(c)) {
    if (v === -1) throw new Error(`Reference sheet is missing the "${k}" column`);
  }

  const rows: ReferenceSeedRow[] = [];
  const rejected: RejectedRow[] = [];

  for (const cells of table) {
    const sourceRowId = Number(cells[c.id]);
    const panelName = (cells[c.panel] ?? '').trim();
    const markerName = (cells[c.marker] ?? '').trim();
    const rawLabels = (cells[c.labels] ?? '').trim();
    const rawRanges = (cells[c.ranges] ?? '').trim();
    const reject = (reason: string) =>
      rejected.push({ sourceRowId, panelName, markerName, reason, rawRanges });

    if (!Number.isInteger(sourceRowId) || !markerName) {
      reject('row has no id or marker name');
      continue;
    }

    const labels = listOf(rawLabels);
    const tokens = listOf(rawRanges);
    const notes: string[] = [];

    const sexRaw = nullable(cells[c.sex]);
    const sex = sexRaw ? SEXES[sexRaw.toLowerCase()] : 'any';
    if (!sex) notes.push(`unrecognised sex "${sexRaw}"`);
    const ageRaw = nullable(cells[c.age]);
    const band = ageRaw ? AGE_BANDS[ageRaw.toLowerCase()] : { min: null, max: null };
    if (!band) notes.push(`unrecognised age range "${ageRaw}"`);

    const base = {
      sourceRowId,
      source: REFERENCE_SOURCE,
      panelName,
      markerCode: slugMarkerName(markerName),
      markerName,
      unit: nullable(cells[c.unit]) ?? '',
      sex: sex ?? 'any',
      ageMinYears: band?.min ?? null,
      ageMaxYears: band?.max ?? null,
      timeContext: nullable(cells[c.time]),
      labReference: nullable(cells[c.labRef]),
      rawLabels,
      rawRanges,
    };

    // Qualitative: no range carries a number (Absent/Present, colours, appearance).
    if (!tokens.some((tk) => /\d/.test(tk))) {
      rows.push({
        ...base,
        kind: 'qualitative',
        tiers: [],
        qualitativeLabels: labels,
        reviewStatus: notes.length ? 'needs_review' : 'ok',
        reviewNote: notes.length ? notes.join('; ') : null,
      });
      continue;
    }

    const asReceived = labels.map((l, i) => `${l} ${tokens[i] ?? '?'}`).join(' | ');
    const review = (kind: 'numeric', tiers: ReferenceTier[], reasons: string[]) =>
      rows.push({
        ...base,
        kind,
        tiers,
        qualitativeLabels: [],
        reviewStatus: 'needs_review',
        reviewNote: `${reasons.join('; ')}. As received: ${asReceived}`,
      });

    // Labels outside the client's five names (toxin exposure scale, epithelial cells).
    const tierNames = labels.map((l) => TIER_BY_LABEL[labelKey(l)]);
    if (tierNames.some((t) => t === undefined)) {
      const odd = labels.filter((l) => !TIER_BY_LABEL[labelKey(l)]).join(', ');
      review(
        'numeric',
        [],
        [...notes, `tier labels outside the five-tier names (${odd}); needs a clinical mapping`],
      );
      continue;
    }

    if (labels.length !== tokens.length) {
      review(
        'numeric',
        [],
        [...notes, `${labels.length} tier labels but ${tokens.length} ranges; cannot pair them`],
      );
      continue;
    }

    const tiers: ReferenceTier[] = [];
    const unreadable: string[] = [];
    labels.forEach((_, i) => {
      const span = parseRangeToken(tokens[i] as string);
      if (!span) unreadable.push(`"${tokens[i]}"`);
      else tiers.push({ tier: tierNames[i] as BenchmarkTier, ...span });
    });
    if (unreadable.length) {
      reject(`range not readable: ${unreadable.join(', ')}`);
      continue;
    }

    const problems = validateTiers(tiers).map((p) => p.detail);
    if (problems.length || notes.length) {
      review('numeric', tiers, [...notes, ...problems]);
      continue;
    }
    rows.push({
      ...base,
      kind: 'numeric',
      tiers,
      qualitativeLabels: [],
      reviewStatus: 'ok',
      reviewNote: null,
    });
  }

  separateCollidingCodes(rows);
  return { rows, rejected };
}

/**
 * Two rows may share a code only as sex / age / time variants of one marker. When two
 * different markers slug to the same code and variant, the second gets its panel as a
 * suffix, so a code never names two things.
 */
function separateCollidingCodes(rows: ReferenceSeedRow[]): void {
  const variant = (r: ReferenceSeedRow) =>
    `${r.markerCode}|${r.sex}|${r.ageMinYears}|${r.ageMaxYears}|${r.timeContext}`;
  const seen = new Map<string, ReferenceSeedRow>();
  for (const r of rows) {
    const key = variant(r);
    if (seen.has(key)) r.markerCode = `${r.markerCode}_${slugMarkerName(r.panelName)}`;
    else seen.set(key, r);
  }
}

export function buildReport(result: ReferenceImport): ImportReport {
  const review = result.rows.filter((r) => r.reviewStatus === 'needs_review');
  return {
    total: result.rows.length + result.rejected.length,
    ok: result.rows.length - review.length,
    needsReview: review.length,
    rejected: result.rejected.length,
    reviewRows: review.map((r) => ({
      sourceRowId: r.sourceRowId,
      markerName: r.markerName,
      sex: r.sex,
      timeContext: r.timeContext,
      reason: r.reviewNote ?? '',
    })),
    rejectedRows: result.rejected,
  };
}

// ── Generator ────────────────────────────────────────────────
//
//   bun run src/services/biomarkers/reference-import.ts <path/to/sheet.csv>
//
// Rewrites src/db/reference-data/biomarker-reference.seed.json from the client's sheet. The
// sheet itself is not shipped; the JSON is what the service seeds from.

if (import.meta.main) {
  const { readFileSync, writeFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const csvPath = process.argv[2];
  if (!csvPath) {
    console.error('Usage: bun run reference-import.ts <path/to/sheet.csv>');
    process.exit(1);
  }
  const out = fileURLToPath(
    new URL('../../db/reference-data/biomarker-reference.seed.json', import.meta.url),
  );
  const result = parseReferenceCsv(readFileSync(csvPath));
  writeFileSync(
    out,
    `${JSON.stringify({ source: REFERENCE_SOURCE, rows: result.rows, rejected: result.rejected }, null, 2)}\n`,
  );
  const r = buildReport(result);
  console.log(`wrote ${out}`);
  console.log(`rows ${r.total}: ok ${r.ok}, needs_review ${r.needsReview}, rejected ${r.rejected}`);
}
