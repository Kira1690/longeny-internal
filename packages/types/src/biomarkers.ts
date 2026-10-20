/**
 * Biomarker taxonomy — readings, reference tiers and benchmark results.
 *
 * Chain: `report page text → proposed reading → benchmark against a reference`.
 * This file holds the words each step speaks, so the database enums, validators
 * and API contract cannot drift apart.
 */

/**
 * The client's five bands, lowest to highest value. A marker may use fewer
 * (e.g. LDL has no `low`), never different names.
 */
export const BENCHMARK_TIERS = ['low', 'sub_optimal', 'optimal', 'above_optimal', 'high'] as const;
export type BenchmarkTier = (typeof BENCHMARK_TIERS)[number];

/** How a reading reached the system. */
export const READING_ENTRY_METHODS = ['manual', 'extracted'] as const;
export type ReadingEntryMethod = (typeof READING_ENTRY_METHODS)[number];

/** Nothing is a fact until a clinician confirms it. */
export const READING_STATUSES = ['proposed', 'confirmed', 'rejected'] as const;
export type ReadingStatus = (typeof READING_STATUSES)[number];

export const RANGE_SEXES = ['any', 'male', 'female'] as const;
export type RangeSex = (typeof RANGE_SEXES)[number];

/** A reference row is usable only once its tiers are unambiguous. */
export const REFERENCE_REVIEW_STATUSES = ['ok', 'needs_review'] as const;
export type ReferenceReviewStatus = (typeof REFERENCE_REVIEW_STATUSES)[number];

/** Which source decided a benchmark. A lab-printed range always wins. */
export const BENCHMARK_SOURCES = ['lab_printed', 'client_sheet'] as const;
export type BenchmarkSource = (typeof BENCHMARK_SOURCES)[number];

/**
 * Why a reading has no tier. Never guessed.
 *  - `unmapped_marker`      the printed name is not in the marker dictionary
 *  - `no_reference`         marker known, no usable reference row
 *  - `needs_demographics`   only sex/age-specific rows exist and the subject's are unknown
 *  - `needs_review`         the matching reference row has overlapping/gapped tiers
 *  - `unit_mismatch`        reading unit cannot be brought to the reference unit
 *  - `qualitative`          the marker is Absent/Present, not a number
 */
export const NO_TIER_REASONS = [
  'unmapped_marker',
  'no_reference',
  'needs_demographics',
  'needs_review',
  'unit_mismatch',
  'qualitative',
] as const;
export type NoTierReason = (typeof NO_TIER_REASONS)[number];

/** One band of a reference row. `min`/`max` null = open end. Inclusive both ends. */
export interface ReferenceTier {
  tier: BenchmarkTier;
  min: number | null;
  max: number | null;
}

/**
 * What a report's written narrative is made of. One row per section, so the
 * front end lays them out in any order and a template is only a layout.
 * Listed in the order a report reads: the summary first, next steps last.
 */
export const REPORT_SECTION_TYPES = [
  'summary',
  'red_flag',
  'flag',
  'marker_card',
  'suggestion',
  'next_step',
] as const;
export type ReportSectionType = (typeof REPORT_SECTION_TYPES)[number];

/** How much a section asks of the reader. Never a diagnosis. */
export const REPORT_SECTION_SEVERITIES = ['info', 'attention', 'critical'] as const;
export type ReportSectionSeverity = (typeof REPORT_SECTION_SEVERITIES)[number];
