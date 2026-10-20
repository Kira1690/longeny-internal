import { z } from 'zod';

/**
 * Report extraction contract v1 — what the model returns after reading the
 * pages of a lab report.
 *
 * Extraction **proposes**; it never commits. Output becomes `proposed`
 * readings a clinician confirms. A misread decimal in a lab value is a clinical
 * error, so the shape insists on:
 *  - `page` + `snippet` on every value — each can be traced to the report text
 *  - `confidence` and `uncertain` — an unsure value is marked, not guessed
 *  - `unmapped` / `unreadable` — anything seen and not extracted must be said;
 *    a silently skipped value is worse than a misread one
 *  - the lab's own printed reference range, kept apart from the value
 */

export const READING_EXTRACTION_CONTRACT = 'extract-v1' as const;

export const markerCodeSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]*$/)
  .max(64);

export const printedRangeSchema = z.object({
  low: z.number().finite().min(0).max(10_000_000).nullable(),
  high: z.number().finite().min(0).max(10_000_000).nullable(),
  /** The range exactly as printed, e.g. "4.0 - 5.6" or "< 100". */
  text: z.string().max(120),
});

export const extractedReadingSchema = z.object({
  /** Our code when the printed name maps to one; null when it does not. */
  markerCode: markerCodeSchema.nullable(),
  /** The test name exactly as printed. */
  printedName: z.string().min(1).max(200),
  /** The value exactly as printed ("5.8", "<0.5"). */
  rawValue: z.string().min(1).max(40),
  /** Numeric value; for "<0.5" the 0.5, with `comparator` saying "<". */
  value: z.number().finite().min(0).max(10_000_000),
  comparator: z.enum(['=', '<', '>']).default('='),
  /** As printed. Never converted here. Empty only for a unitless marker (a ratio); `checkReading` refuses it for any other. */
  unit: z.string().max(32),
  labRange: printedRangeSchema.nullable(),
  /** Sample date if the report prints one. */
  measuredAt: z.string().datetime({ offset: true }).nullable(),
  /** 1-based page the value was read from. */
  page: z.number().int().min(1),
  /** The line of report text the value came from, verbatim. */
  snippet: z.string().min(1).max(300),
  /** 0–1, the model's own confidence. Not calibrated; for ordering review only. */
  confidence: z.number().min(0).max(1),
  uncertain: z.boolean(),
  uncertainReason: z.string().max(300).nullable(),
});

export const readingExtractionOutputSchema = z.object({
  contract: z.literal(READING_EXTRACTION_CONTRACT),
  readings: z.array(extractedReadingSchema).max(250),
  /** Printed test names read but not mappable to a code (includes Absent/Present results). */
  unmapped: z.array(z.string().max(200)).max(250),
  /** Parts of the report that could not be read at all. */
  unreadable: z.array(z.string().max(300)).max(50),
});

export type ExtractedReading = z.infer<typeof extractedReadingSchema>;
export type ReadingExtractionOutput = z.infer<typeof readingExtractionOutputSchema>;
