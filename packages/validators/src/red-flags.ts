import { RED_FLAG_CLINICIAN_KEYS, RED_FLAG_STATUSES } from '@longeny/types';
import { z } from 'zod';

/**
 * POST /profiles/:id/red-flags. The clinician names the flag and says why: the note is part of
 * the audit trail, so it is required for every key, not only `other`.
 */
export const redFlagRaiseSchema = z
  .object({
    flag: z.enum(RED_FLAG_CLINICIAN_KEYS),
    note: z.string().trim().min(1).max(2000),
  })
  .strict();
export type RedFlagRaiseInput = z.infer<typeof redFlagRaiseSchema>;

/** POST /profiles/:id/red-flags/:flagId/clear. Clearing is a clinical decision and says why. */
export const redFlagClearSchema = z
  .object({
    note: z.string().trim().min(1).max(2000),
  })
  .strict();
export type RedFlagClearInput = z.infer<typeof redFlagClearSchema>;

/** GET /profiles/:id/red-flags?status=. */
export const redFlagListQuerySchema = z
  .object({
    status: z.enum([...RED_FLAG_STATUSES, 'all']).default('all'),
  })
  .strict();
export type RedFlagListQuery = z.infer<typeof redFlagListQuerySchema>;
