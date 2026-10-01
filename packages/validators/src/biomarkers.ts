import { READING_STATUSES } from '@longeny/types';
import { z } from 'zod';
import { markerCodeSchema } from './readings-extraction.js';

/**
 * Biomarker API inputs. Strict: an unknown key is refused rather than ignored,
 * so a client that believes it set a field it cannot set finds out.
 */

/**
 * Largest value a lab result can take here. Far above any real one (platelets
 * run to hundreds of thousands) and low enough that converting units cannot
 * overflow the stored precision.
 */
export const MAX_LAB_VALUE = 10_000_000;

/** Optional: the profile's sex and age are not held by this service. */
export const subjectQuerySchema = z.object({
  sex: z.enum(['male', 'female']).optional(),
  age: z.coerce.number().int().min(0).max(120).optional(),
});

export const benchmarksQuerySchema = subjectQuerySchema
  .extend({ panel: z.string().trim().min(1).max(120).optional() })
  .strict();

export const readingsQuerySchema = z
  .object({
    marker: markerCodeSchema.optional(),
    status: z.enum(READING_STATUSES).optional(),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .merge(subjectQuerySchema)
  .strict();

export const referenceQuerySchema = z
  .object({ panel: z.string().trim().min(1).max(120).optional() })
  .strict();

/**
 * A clinician's correction. Anything omitted is carried over from the reading
 * it replaces. Writes a new reading; the original is never edited.
 */
export const correctReadingSchema = z
  .object({
    value: z.number().finite().min(0).max(MAX_LAB_VALUE).optional(),
    unit: z.string().trim().min(1).max(40).optional(),
    markerCode: markerCodeSchema.optional(),
    note: z.string().trim().min(1).max(300).optional(),
  })
  .strict()
  .refine((v) => v.value !== undefined || v.unit !== undefined || v.markerCode !== undefined, {
    message: 'Change at least one of value, unit or markerCode',
  });

export const rejectReadingSchema = z
  .object({ reason: z.string().trim().min(1).max(300).optional() })
  .strict();

export type BenchmarksQuery = z.infer<typeof benchmarksQuerySchema>;
export type ReadingsQuery = z.infer<typeof readingsQuerySchema>;
export type ReferenceQuery = z.infer<typeof referenceQuerySchema>;
export type CorrectReading = z.infer<typeof correctReadingSchema>;
export type RejectReading = z.infer<typeof rejectReadingSchema>;
