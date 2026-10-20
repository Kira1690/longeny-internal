import {
  ADHERENCE_REPORT_DEFAULT_WINDOW,
  ADHERENCE_REPORT_MAX_WINDOW,
  REPORT_DEFAULT_GRANULARITY,
  REPORT_GRANULARITIES,
  REPORT_LIST_DEFAULT_LIMIT,
  REPORT_LIST_MAX_LIMIT,
  RRO_STATES,
} from '@longeny/types';
import { z } from 'zod';

const boolString = z.enum(['true', 'false']).transform((v) => v === 'true');

/** `YYYY-MM-DD` and a real calendar date (2026-02-30 is refused). */
export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-10-31')
  .refine((v) => {
    const t = Date.parse(`${v}T00:00:00Z`);
    return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
  }, 'Not a calendar date');

/**
 * `from` / `to` are optional UTC dates. Whether they are in order and not wider than 366 days is
 * judged once the defaults are known (resolveReportRange), because a lone `from` is judged
 * against today.
 */
const range = { from: isoDate.optional(), to: isoDate.optional() };

/** GET /providers/me/reports/transitions. Strict: an unknown parameter is a 400. */
export const transitionsReportQuerySchema = z
  .object({
    ...range,
    granularity: z.enum(REPORT_GRANULARITIES).default(REPORT_DEFAULT_GRANULARITY),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(REPORT_LIST_MAX_LIMIT)
      .default(REPORT_LIST_DEFAULT_LIMIT),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
  })
  .strict();
export type TransitionsReportQuery = z.infer<typeof transitionsReportQuerySchema>;

/** GET /providers/me/reports/adherence. */
export const adherenceReportQuerySchema = z
  .object({
    window: z.coerce
      .number()
      .int()
      .min(1)
      .max(ADHERENCE_REPORT_MAX_WINDOW)
      .default(ADHERENCE_REPORT_DEFAULT_WINDOW),
    stage: z.enum(RRO_STATES).optional(),
    lead_only: boolString.optional(),
  })
  .strict();
export type AdherenceReportQuery = z.infer<typeof adherenceReportQuerySchema>;

/** GET /admin/reports/outcomes. */
export const adminOutcomesQuerySchema = z
  .object({
    ...range,
    granularity: z.enum(REPORT_GRANULARITIES).default(REPORT_DEFAULT_GRANULARITY),
  })
  .strict();
export type AdminOutcomesQuery = z.infer<typeof adminOutcomesQuerySchema>;
