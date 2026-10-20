import { REPORT_SECTION_SEVERITIES, REPORT_SECTION_TYPES } from '@longeny/types';
import { z } from 'zod';
import { markerCodeSchema } from './readings-extraction.js';

/**
 * Report narrative contract v1 — what the writer returns for one report.
 *
 * The reply is a flat list of sections, never prose with headings in it: each
 * becomes a row, so the front end owns layout. The writer is given values and
 * tiers only; it describes where they sit and what to ask a clinician, and it
 * does not diagnose, prescribe or change a dose.
 */
export const REPORT_SECTIONS_CONTRACT = 'sections-v1' as const;

export const MAX_REPORT_SECTIONS = 60;

export const reportSectionTypeSchema = z.enum(REPORT_SECTION_TYPES);
export const reportSectionSeveritySchema = z.enum(REPORT_SECTION_SEVERITIES);

export const reportSectionDraftSchema = z
  .object({
    type: reportSectionTypeSchema,
    /** The marker this is about, from the report's own markers; null for report-wide sections. */
    markerCode: markerCodeSchema.nullable().default(null),
    title: z.string().trim().min(1).max(160),
    body: z.string().trim().min(1).max(2000),
    severity: reportSectionSeveritySchema.nullable().default(null),
  })
  .superRefine((s, ctx) => {
    if ((s.type === 'flag' || s.type === 'red_flag') && s.severity === null) {
      ctx.addIssue({ code: 'custom', path: ['severity'], message: `${s.type} needs a severity` });
    }
    if (s.type === 'marker_card' && s.markerCode === null) {
      ctx.addIssue({ code: 'custom', path: ['markerCode'], message: 'marker_card needs a marker' });
    }
  });

export const reportSectionsOutputSchema = z
  .object({
    contract: z.literal(REPORT_SECTIONS_CONTRACT),
    sections: z.array(reportSectionDraftSchema).min(1).max(MAX_REPORT_SECTIONS),
  })
  .superRefine((o, ctx) => {
    if (o.sections.filter((s) => s.type === 'summary').length > 1) {
      ctx.addIssue({ code: 'custom', path: ['sections'], message: 'at most one summary' });
    }
  });

export type ReportSectionDraft = z.infer<typeof reportSectionDraftSchema>;
export type ReportSectionsOutput = z.infer<typeof reportSectionsOutputSchema>;

export const reportSectionsQuerySchema = z.object({
  type: reportSectionTypeSchema.optional(),
});
export type ReportSectionsQuery = z.infer<typeof reportSectionsQuerySchema>;
