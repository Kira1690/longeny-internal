import type {
  BenchmarkSource,
  BenchmarkTier,
  NoTierReason,
  RangeSex,
  ReferenceTier,
} from '@longeny/types';
import type { ExtractedReading } from '@longeny/validators';

/**
 * Shared shapes for the biomarker modules. Pure data: no database, no I/O.
 * Each module (dictionary, engine, parser, extraction) imports from here so
 * they can be built and tested apart.
 */

// ── Dictionary ───────────────────────────────────────────────

/** `to = value × factor + offset` — covers mg/dL⇄mmol/L (factor) and % ⇄ mmol/mol (factor + offset). */
export interface UnitConversion {
  from: string;
  to: string;
  factor: number;
  offset: number;
}

export interface MarkerDefinition {
  /** Canonical code, `^[a-z][a-z0-9_]*$`. */
  code: string;
  name: string;
  panel: string;
  /** The unit the client's reference sheet uses for this marker. */
  canonicalUnit: string;
  /** Other spellings of the name labs print: "Glycated Haemoglobin", "A1C". */
  synonyms: string[];
  /** Units accepted as-is or convertible to `canonicalUnit`. */
  conversions: UnitConversion[];
  /** Absent/Present markers are never numeric. */
  kind: 'numeric' | 'qualitative';
}

export interface MarkerDictionary {
  /** Printed name → definition. Case, spacing, punctuation and bracketed codes ignored. Null = unmapped. */
  resolve(printedName: string): MarkerDefinition | null;
  get(code: string): MarkerDefinition | null;
  all(): readonly MarkerDefinition[];
  /**
   * Bring a value to the canonical unit. Null when the unit is neither the
   * canonical one nor on the conversion list — never a guess.
   */
  normalise(code: string, value: number, unit: string): { value: number; unit: string } | null;
}

// ── Benchmark engine ─────────────────────────────────────────

export interface ReferenceInput {
  id: string;
  markerCode: string;
  markerName: string;
  panelName: string;
  unit: string;
  sex: RangeSex;
  ageMinYears: number | null;
  ageMaxYears: number | null;
  timeContext: string | null;
  kind: 'numeric' | 'qualitative';
  tiers: ReferenceTier[];
  reviewStatus: 'ok' | 'needs_review';
}

export interface BenchmarkReading {
  markerCode: string | null;
  /** Value in the unit it was printed in. */
  value: number;
  unit: string;
  /** The range the lab printed on the report, if it did. */
  labRange: { low: number | null; high: number | null; text: string } | null;
}

export interface BenchmarkSubject {
  sex?: 'male' | 'female';
  ageYears?: number;
}

export interface DistanceToOptimal {
  direction: 'below' | 'within' | 'above';
  /** Absolute gap to the nearest Optimal bound, in `unit`; 0 when within. */
  amount: number;
  unit: string;
}

export interface BenchmarkResult {
  /** Null = no tier; `reason` says why. */
  tier: BenchmarkTier | null;
  reason: NoTierReason | null;
  /** What decided: the lab's own range, or the client sheet. Null when no tier. */
  source: BenchmarkSource | null;
  /** The value actually compared and its unit (normalised when a conversion applied). */
  comparedValue: number | null;
  comparedUnit: string | null;
  distanceToOptimal: DistanceToOptimal | null;
  optimalBand: { min: number | null; max: number | null; unit: string } | null;
  /** The reference row that decided, when the client sheet did. */
  referenceId: string | null;
  /** Lab-printed range echoed back when it decided. */
  labRange: { low: number | null; high: number | null; text: string } | null;
}

// ── Parser and extraction ────────────────────────────────────

/** One stored page of a report (Week 8 `report_pages`). */
export interface ReportPageInput {
  pageNumber: number;
  method: 'text_layer' | 'ocr';
  text: string;
  /** `[{ rows: string[][] }]` as Textract returned them. */
  tables: { rows: string[][] }[];
  ocrConfidence: number | null;
}

export interface PageParse {
  pageNumber: number;
  readings: ExtractedReading[];
  /** Lines carrying a number that the parser could not attach to a marker. */
  unassignedNumericLines: string[];
  /** Share (0–1) of the page's content lines the parser understood. */
  understoodShare: number;
  /** The parser's verdict: false sends this page to the model fallback. */
  readable: boolean;
  /** Why `readable` is false. */
  reason: string | null;
}

export interface ParseOutcome {
  pages: PageParse[];
}

export interface ExtractionPolicy {
  /** Minimum understood share for a page to count as read by the parser. Default 0.7. */
  minUnderstoodShare: number;
  /** OCR confidence (0–100) below which a page goes to the model. */
  minOcrConfidence: number;
}

export const DEFAULT_EXTRACTION_POLICY: ExtractionPolicy = {
  minUnderstoodShare: 0.7,
  minOcrConfidence: 60,
};
