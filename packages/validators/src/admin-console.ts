import {
  CONSOLE_AUDIT_DEFAULT_LIMIT,
  CONSOLE_AUDIT_MAX_LIMIT,
  CONSOLE_AUDIT_TYPES,
  CONSOLE_PROVIDERS_DEFAULT_LIMIT,
  CONSOLE_PROVIDERS_MAX_LIMIT,
  CONSOLE_PROVIDER_STATES,
} from '@longeny/types';
import { z } from 'zod';
import { isoDate } from './outcomes-reporting.js';

/** GET /admin/console/summary takes no parameter; an unknown one is a 400. */
export const consoleSummaryQuerySchema = z.object({}).strict();
export type ConsoleSummaryQuery = z.infer<typeof consoleSummaryQuerySchema>;

/** GET /admin/console/providers. Strict. */
export const consoleProvidersQuerySchema = z
  .object({
    state: z.enum(CONSOLE_PROVIDER_STATES).default('pending'),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(CONSOLE_PROVIDERS_MAX_LIMIT)
      .default(CONSOLE_PROVIDERS_DEFAULT_LIMIT),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
  })
  .strict();
export type ConsoleProvidersQuery = z.infer<typeof consoleProvidersQuerySchema>;

/**
 * GET /admin/console/audit. `from` / `to` are UTC dates (same rule as the reports: both inclusive,
 * default the last 90 days, at most 366 days; order and width are judged by resolveReportRange).
 */
export const consoleAuditQuerySchema = z
  .object({
    type: z.enum(CONSOLE_AUDIT_TYPES).optional(),
    from: isoDate.optional(),
    to: isoDate.optional(),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(CONSOLE_AUDIT_MAX_LIMIT)
      .default(CONSOLE_AUDIT_DEFAULT_LIMIT),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
  })
  .strict();
export type ConsoleAuditQuery = z.infer<typeof consoleAuditQuerySchema>;
