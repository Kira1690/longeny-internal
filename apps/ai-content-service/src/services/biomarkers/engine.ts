import type { BenchmarkTier, NoTierReason } from '@longeny/types';
import { sortByValue, tierFor, validateTiers } from './tiers.js';
import type {
  BenchmarkReading,
  BenchmarkResult,
  BenchmarkSubject,
  DistanceToOptimal,
  ReferenceInput,
} from './types.js';

/**
 * The benchmark engine — one reading, judged against the client's reference
 * tiers and, where the report printed one, the lab's own range.
 *
 * Pure: no database, no clock, no I/O. The service reads the rows and this
 * decides, so a result can be recomputed from stored inputs and come out the
 * same. It outputs a tier and a distance to Optimal and nothing else: it has no
 * way to name an RRO stage, so a benchmark can never move a patient between
 * stages. That stays a clinical decision.
 *
 * ── "The lab's range first" — how that is read ──
 * A printed range says only in or out; the client's tiers say how far in. So:
 *  1. Outside the lab's printed range → `low` / `high`, source `lab_printed`.
 *     The lab decided, whatever the sheet says.
 *  2. Inside it (or none printed) → the client's tier from the sheet, source
 *     `client_sheet`.
 *  3. Inside it and no usable sheet row → no tier, never an invented finer
 *     tier. `labRange` is still returned so a caller can show "within lab range".
 * When the sheet has a usable row, `optimalBand`, `distanceToOptimal` and
 * `referenceId` come from it even if the lab decided the tier; `source` says
 * who decided the tier, `referenceId` says which row the band came from.
 *
 * What it refuses to do, each of which turns a missing input into a
 * confident-looking wrong answer:
 *  - guess a reference when none applies
 *  - convert units itself — it asks `normalise`, which only knows safe pairs
 *  - apply a sex- or age-specific row to someone whose sex or age is unknown
 *  - place a value in a row with overlapping or gapped tiers (`needs_review`)
 *
 * Retired rows are not filtered here (a `ReferenceInput` carries no retirement):
 * the caller passes only live rows.
 */

export type Normalise = (
  markerCode: string,
  value: number,
  unit: string,
) => { value: number; unit: string } | null;

/** Case, space and micro-sign spelling ignored; nothing else. */
export function sameUnit(a: string, b: string): boolean {
  const n = (u: string) => u.trim().toLowerCase().replace(/[µμ]/g, 'u');
  return n(a) === n(b);
}

const round = (n: number) => Math.round(n * 1e9) / 1e9;

const noTier = (
  reason: NoTierReason,
  labRange: BenchmarkResult['labRange'] = null,
): BenchmarkResult => ({
  tier: null,
  reason,
  source: null,
  comparedValue: null,
  comparedUnit: null,
  distanceToOptimal: null,
  optimalBand: null,
  referenceId: null,
  labRange,
});

type Fit = 'applies' | 'needs_demographics' | 'excluded';

function fit(row: ReferenceInput, subject: BenchmarkSubject): Fit {
  let unknown = false;
  if (row.sex !== 'any') {
    if (subject.sex === undefined) unknown = true;
    else if (subject.sex !== row.sex) return 'excluded';
  }
  if (row.ageMinYears !== null || row.ageMaxYears !== null) {
    if (subject.ageYears === undefined || !Number.isFinite(subject.ageYears)) unknown = true;
    else if (row.ageMinYears !== null && subject.ageYears < row.ageMinYears) return 'excluded';
    else if (row.ageMaxYears !== null && subject.ageYears > row.ageMaxYears) return 'excluded';
  }
  return unknown ? 'needs_demographics' : 'applies';
}

/** Higher is more specific: a row written for this person beats a general one. */
function specificity(row: ReferenceInput): number {
  const bySex = row.sex === 'any' ? 0 : 2;
  const byAge = row.ageMinYears === null && row.ageMaxYears === null ? 0 : 1;
  return bySex + byAge;
}

type Selected = { row: ReferenceInput } | { reason: NoTierReason };

/**
 * The reference row for this marker and person, or why there is none.
 * Ties on specificity: a row with no time context wins. Several rows that differ
 * only by time context cannot be told apart (the reading does not say whether
 * it was fasting), so that is `needs_review`, not a pick.
 */
export function selectReference(
  markerCode: string,
  references: readonly ReferenceInput[],
  subject: BenchmarkSubject,
): Selected {
  const forMarker = references.filter((r) => r.markerCode === markerCode);
  if (forMarker.length === 0) return { reason: 'no_reference' };

  const applicable = forMarker.filter((r) => fit(r, subject) === 'applies');
  if (applicable.length === 0) {
    return {
      reason: forMarker.some((r) => fit(r, subject) === 'needs_demographics')
        ? 'needs_demographics'
        : 'no_reference',
    };
  }

  const top = Math.max(...applicable.map(specificity));
  const best = applicable.filter((r) => specificity(r) === top);
  const general = best.filter((r) => r.timeContext === null);
  const pool = general.length > 0 ? general : best;
  if (general.length === 0 && pool.length > 1) return { reason: 'needs_review' };

  const [chosen] = [...pool].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { row: chosen as ReferenceInput };
}

type Sheet =
  | { ok: true; row: ReferenceInput; value: number; unit: string }
  | { ok: false; reason: NoTierReason };

function resolveSheet(
  reading: BenchmarkReading & { markerCode: string },
  references: readonly ReferenceInput[],
  subject: BenchmarkSubject,
  normalise: Normalise,
): Sheet {
  const selected = selectReference(reading.markerCode, references, subject);
  if ('reason' in selected) return { ok: false, reason: selected.reason };
  const { row } = selected;

  if (row.kind === 'qualitative') return { ok: false, reason: 'qualitative' };
  if (row.reviewStatus === 'needs_review') return { ok: false, reason: 'needs_review' };

  if (sameUnit(reading.unit, row.unit)) {
    return { ok: true, row, value: reading.value, unit: row.unit };
  }
  const converted = normalise(reading.markerCode, reading.value, reading.unit);
  if (
    converted === null ||
    !Number.isFinite(converted.value) ||
    !sameUnit(converted.unit, row.unit)
  ) {
    return { ok: false, reason: 'unit_mismatch' };
  }
  return { ok: true, row, value: converted.value, unit: row.unit };
}

/** The lab's coarse verdict in the unit the lab printed it in. Null = no usable range. */
function labVerdict(reading: BenchmarkReading): 'low' | 'high' | 'inside' | null {
  const range = reading.labRange;
  if (range === null) return null;
  const low = range.low !== null && Number.isFinite(range.low) ? range.low : null;
  const high = range.high !== null && Number.isFinite(range.high) ? range.high : null;
  if (low === null && high === null) return null;
  if (low !== null && reading.value < low) return 'low';
  if (high !== null && reading.value > high) return 'high';
  return 'inside';
}

function optimalOf(row: ReferenceInput): { min: number | null; max: number | null } | null {
  const optimal = sortByValue(row.tiers).find((t) => t.tier === 'optimal');
  return optimal ? { min: optimal.min, max: optimal.max } : null;
}

function distance(
  value: number,
  band: { min: number | null; max: number | null },
  unit: string,
): DistanceToOptimal {
  if (band.min !== null && value < band.min) {
    return { direction: 'below', amount: round(band.min - value), unit };
  }
  if (band.max !== null && value > band.max) {
    return { direction: 'above', amount: round(value - band.max), unit };
  }
  return { direction: 'within', amount: 0, unit };
}

function bandAndDistance(sheet: Sheet & { ok: true }) {
  if (validateTiers(sheet.row.tiers).length > 0) return null;
  const band = optimalOf(sheet.row);
  if (band === null) return null;
  return {
    optimalBand: { min: band.min, max: band.max, unit: sheet.unit },
    distanceToOptimal: distance(sheet.value, band, sheet.unit),
  };
}

export function benchmark(
  reading: BenchmarkReading,
  references: readonly ReferenceInput[],
  subject: BenchmarkSubject,
  normalise: Normalise,
): BenchmarkResult {
  // Copied: the result never shares an object with the caller's input.
  const labRange = reading.labRange === null ? null : { ...reading.labRange };

  if (reading.markerCode === null) return noTier('unmapped_marker', labRange);
  if (!Number.isFinite(reading.value)) return noTier('no_reference', labRange);

  const marker = { ...reading, markerCode: reading.markerCode };
  const sheet = resolveSheet(marker, references, subject, normalise);
  const verdict = labVerdict(reading);

  // The lab's printed range decides low / high.
  if (verdict === 'low' || verdict === 'high') {
    const extra = sheet.ok ? bandAndDistance(sheet) : null;
    return {
      tier: verdict,
      reason: null,
      source: 'lab_printed',
      comparedValue: reading.value,
      comparedUnit: reading.unit,
      distanceToOptimal: extra?.distanceToOptimal ?? null,
      optimalBand: extra?.optimalBand ?? null,
      referenceId: extra ? (sheet as { row: ReferenceInput }).row.id : null,
      labRange,
    };
  }

  // Inside the lab's range, or none printed: the client's finer tier.
  if (!sheet.ok) return noTier(sheet.reason, labRange);

  const placed = tierFor(sheet.value, sheet.row.tiers);
  if (placed === null) {
    const ambiguous = validateTiers(sheet.row.tiers).length > 0;
    return noTier(ambiguous ? 'needs_review' : 'no_reference', labRange);
  }

  const extra = bandAndDistance(sheet);
  return {
    tier: placed.tier as BenchmarkTier,
    reason: null,
    source: 'client_sheet',
    comparedValue: sheet.value,
    comparedUnit: sheet.unit,
    distanceToOptimal: extra?.distanceToOptimal ?? null,
    optimalBand: extra?.optimalBand ?? null,
    referenceId: sheet.row.id,
    labRange,
  };
}
