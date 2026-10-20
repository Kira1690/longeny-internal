import { auditLog, limit, permissionGuard, rateLimit, requireAuth } from '@longeny/middleware';
import type { LimitName } from '@longeny/middleware';
import { REPORT_SECTION_SEVERITIES, REPORT_SECTION_TYPES } from '@longeny/types';
import { Elysia, t } from 'elysia';
import type { ReportSectionsController } from '../controllers/report-sections.controller.js';
import { writePhiAccessLog } from '../services/phi-audit.service.js';
import { type OpenApiFragment, errorDoc, okDoc } from './swagger-helpers.js';

const bearer = { security: [{ BearerAuth: [] }] };
const TAGS = ['reports'];
const reportIdParam = t.Object({ reportId: t.String({ format: 'uuid' }) });

const SECTION_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    report_id: { type: 'string', format: 'uuid' },
    profile_id: { type: 'string', format: 'uuid' },
    section_type: { type: 'string', enum: [...REPORT_SECTION_TYPES] },
    sort_order: {
      type: 'integer',
      description: 'Position in the report, 0-based and unique per report. Sort by it.',
    },
    marker_code: { type: 'string', nullable: true, description: 'Null for a report-wide section' },
    title: { type: 'string' },
    body: { type: 'string' },
    severity: { type: 'string', enum: [...REPORT_SECTION_SEVERITIES], nullable: true },
    model: { type: 'string', description: 'Model id, or `deterministic` when no model wrote it' },
    prompt_version: { type: 'string' },
    created_at: { type: 'string', format: 'date-time' },
  },
};

const SECTION_EXAMPLE = {
  id: '6f1c2a40-0000-4000-8000-000000000101',
  report_id: '6f1c2a40-0000-4000-8000-0000000000bb',
  profile_id: '6f1c2a40-0000-4000-8000-0000000000aa',
  section_type: 'flag',
  sort_order: 1,
  marker_code: 'hba1c',
  title: 'HbA1c is high',
  body: 'HbA1c is 6.2 %, which is high. The optimal band is 5.2 to 5.4 %. This value has not been confirmed by a clinician yet.',
  severity: 'attention',
  model: 'deterministic',
  prompt_version: 'sections-rules-1',
  created_at: '2026-10-07T10:00:00.000Z',
};

const e400 = errorDoc('Malformed id or unknown `type`', 'VALIDATION_ERROR');
const e401 = errorDoc('Missing or invalid token', 'UNAUTHORIZED');
const e403 = errorDoc('Token lacks `documents:read`', 'FORBIDDEN');
const e404 = errorDoc(
  'No such report, or one this caller may not see — deliberately indistinguishable',
  'NOT_FOUND',
);
const e429 = errorDoc('Too many requests from this account', 'RATE_LIMITED');
const e503 = errorDoc(
  'Ownership, the model, storage or the audit trail could not be reached',
  'SERVICE_UNAVAILABLE',
);

const READ_RULE =
  'Readable by the account that owns the profile, or by a provider with an active booking for it. Anyone else gets 404.';

function group(prefix: string, action: string, opts: { limited?: boolean } = {}) {
  const base = new Elysia({ prefix }).use(requireAuth({ onRevocationCheckFailure: 'closed' })).use(
    auditLog({
      action,
      resourceType: 'report',
      resourceParam: 'reportId',
      purpose: 'care_delivery',
      sink: writePhiAccessLog,
    }),
  );
  return opts.limited
    ? base.use(rateLimit(limit(action as LimitName)))
    : base.use(rateLimit(limit('ai-content.read'))).use(rateLimit(limit('ai-content.write')));
}

export function createReportSectionsRoutes(controller: ReportSectionsController) {
  const generate = group('/reports', 'report_sections.generate', { limited: true }).post(
    '/:reportId/sections/generate',
    controller.generate,
    {
      beforeHandle: permissionGuard('documents:read'),
      params: reportIdParam,
      detail: {
        tags: TAGS,
        summary: 'Write the narrative of a report',
        description: `Writes the report's narrative as sections (summary, flags, red flags, marker cards, suggestions, next steps) from its confirmed and proposed readings and their tiers, and stores one row per section. Running it again **replaces** the report's sections in one step. The sections are returned in reading order.\n\nThe report must be \`read\` (409 \`REPORT_STATE\`) and have at least one non-rejected reading (409 \`NO_READINGS\`). Sections written from values a clinician has not confirmed say so. Nothing here is a diagnosis. Every model call is metered.\n\n${READ_RULE} At most 10 per minute per account.`,
        ...bearer,
        responses: {
          200: okDoc('Sections written', { type: 'array', items: SECTION_SHAPE }, [
            SECTION_EXAMPLE,
          ]),
          400: e400,
          401: e401,
          403: e403,
          404: e404,
          409: errorDoc('The report is not read yet, or has no readings', 'REPORT_STATE'),
          429: e429,
          502: errorDoc(
            'The model returned something unusable; nothing was saved',
            'AI_INVALID_RESPONSE',
          ),
          503: e503,
        },
      },
    },
  );

  const list = group('/reports', 'report_sections.list').get(
    '/:reportId/sections',
    controller.list,
    {
      beforeHandle: permissionGuard('documents:read'),
      params: reportIdParam,
      query: t.Object({
        type: t.Optional(t.Union(REPORT_SECTION_TYPES.map((s) => t.Literal(s)))),
      }),
      detail: {
        tags: TAGS,
        summary: 'Sections of a report',
        description: `The stored sections, ordered by \`sort_order\`. \`type\` narrows to one section type. Data only: layout and templates are the front end's. An empty array means no narrative has been written yet.\n\n${READ_RULE}`,
        ...bearer,
        responses: {
          200: okDoc('Sections', { type: 'array', items: SECTION_SHAPE }, [SECTION_EXAMPLE]),
          400: e400,
          401: e401,
          403: e403,
          404: e404,
          503: e503,
        },
      },
    },
  );

  return new Elysia().use(generate).use(list);
}
