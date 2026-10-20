import { auditLog, limit, permissionGuard, rateLimit, requireAuth } from '@longeny/middleware';
import type { LimitName } from '@longeny/middleware';
import {
  BENCHMARK_SOURCES,
  BENCHMARK_TIERS,
  NO_TIER_REASONS,
  READING_STATUSES,
  RRO_STATES,
} from '@longeny/types';
import { correctReadingSchema } from '@longeny/validators';
import { Elysia, t } from 'elysia';
import type { ReadingsController } from '../controllers/readings.controller.js';
import { writePhiAccessLog } from '../services/phi-audit.service.js';
import { type OpenApiFragment, bodyDoc, documented, errorDoc, okDoc } from './swagger-helpers.js';

const bearer = { security: [{ BearerAuth: [] }] };
const TAGS = ['biomarkers'];
const reportIdParam = t.Object({ reportId: t.String({ format: 'uuid' }) });
const profileIdParam = t.Object({ profileId: t.String({ format: 'uuid' }) });
const readingIdParam = t.Object({ readingId: t.String({ format: 'uuid' }) });

const subjectQuery = {
  sex: t.Optional(t.Union([t.Literal('male'), t.Literal('female')])),
  age: t.Optional(t.Numeric({ minimum: 0, maximum: 120 })),
};

const BENCHMARK_SHAPE: OpenApiFragment = {
  type: 'object',
  description:
    'Where the value sits against the client’s reference tiers. Computed when asked, never stored. A benchmark never changes a person’s care stage.',
  properties: {
    tier: {
      type: 'string',
      enum: [...BENCHMARK_TIERS],
      nullable: true,
      description: 'Null when no tier can be given; `reason` says why. Never guessed.',
    },
    reason: { type: 'string', enum: [...NO_TIER_REASONS], nullable: true },
    source: {
      type: 'string',
      enum: [...BENCHMARK_SOURCES],
      nullable: true,
      description: 'What decided: the range the lab printed on the report, or the client’s sheet.',
    },
    compared_value: { type: 'number', nullable: true },
    compared_unit: { type: 'string', nullable: true },
    distance_to_optimal: {
      type: 'object',
      nullable: true,
      properties: {
        direction: { type: 'string', enum: ['below', 'within', 'above'] },
        amount: { type: 'number', description: 'Gap to the nearest Optimal bound; 0 when within' },
        unit: { type: 'string' },
      },
    },
    optimal_band: {
      type: 'object',
      nullable: true,
      properties: {
        min: { type: 'number', nullable: true },
        max: { type: 'number', nullable: true },
        unit: { type: 'string' },
      },
    },
    reference_id: { type: 'string', format: 'uuid', nullable: true },
    lab_range: {
      type: 'object',
      nullable: true,
      properties: {
        low: { type: 'number', nullable: true },
        high: { type: 'number', nullable: true },
        text: { type: 'string' },
      },
    },
  },
};

const READING_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    profile_id: { type: 'string', format: 'uuid' },
    report_id: { type: 'string', format: 'uuid' },
    page_number: { type: 'integer', nullable: true },
    source_snippet: {
      type: 'string',
      nullable: true,
      description: 'The line of the report this value was read from, verbatim',
    },
    printed_name: { type: 'string', description: 'The test name as the lab printed it' },
    marker_code: { type: 'string', nullable: true, description: 'Null = not recognised' },
    marker_name: { type: 'string', nullable: true },
    panel: { type: 'string', nullable: true },
    raw_value: { type: 'string' },
    comparator: { type: 'string', enum: ['=', '<', '>'] },
    value: { type: 'number', description: 'As printed. Never converted.' },
    unit: { type: 'string' },
    normalised_value: { type: 'number', nullable: true },
    normalised_unit: { type: 'string', nullable: true },
    lab_range: {
      type: 'object',
      properties: {
        low: { type: 'number', nullable: true },
        high: { type: 'number', nullable: true },
        text: { type: 'string', nullable: true },
      },
    },
    measured_at: { type: 'string', format: 'date-time', nullable: true },
    status: { type: 'string', enum: [...READING_STATUSES] },
    entry_method: { type: 'string', enum: ['manual', 'extracted'] },
    extraction_method: {
      type: 'string',
      enum: ['parser', 'model'],
      nullable: true,
      description: '`parser`: read by rules. `model`: the parser could not read the page.',
    },
    confidence: { type: 'number', nullable: true },
    uncertain: { type: 'boolean' },
    uncertain_reason: { type: 'string', nullable: true },
    rro_state_at_reading: { type: 'string', enum: [...RRO_STATES], nullable: true },
    reviewed_at: { type: 'string', format: 'date-time', nullable: true },
    supersedes_id: { type: 'string', format: 'uuid', nullable: true },
    created_at: { type: 'string', format: 'date-time' },
    provisional: {
      type: 'boolean',
      description: 'True until a clinician confirms. Never show a provisional value as verified.',
    },
    benchmark: BENCHMARK_SHAPE,
  },
};

const READING_EXAMPLE = {
  id: '6f1c2a40-0000-4000-8000-000000000001',
  profile_id: '6f1c2a40-0000-4000-8000-0000000000aa',
  report_id: '6f1c2a40-0000-4000-8000-0000000000bb',
  page_number: 1,
  source_snippet: 'HbA1c (Glycosylated Haemoglobin)  5.8 %  4.0 - 5.6',
  printed_name: 'HbA1c (Glycosylated Haemoglobin)',
  marker_code: 'hba1c',
  marker_name: 'HbA1c',
  panel: 'Diabetes',
  raw_value: '5.8',
  comparator: '=',
  value: 5.8,
  unit: '%',
  normalised_value: 5.8,
  normalised_unit: '%',
  lab_range: { low: 4.0, high: 5.6, text: '4.0 - 5.6' },
  measured_at: '2026-09-01T08:30:00.000Z',
  status: 'proposed',
  entry_method: 'extracted',
  extraction_method: 'parser',
  confidence: 0.97,
  uncertain: false,
  uncertain_reason: null,
  rro_state_at_reading: 'reverse',
  reviewed_at: null,
  supersedes_id: null,
  created_at: '2026-10-01T10:00:00.000Z',
  provisional: true,
  benchmark: {
    tier: 'high',
    reason: null,
    source: 'lab_printed',
    compared_value: 5.8,
    compared_unit: '%',
    distance_to_optimal: { direction: 'above', amount: 0.4, unit: '%' },
    optimal_band: { min: 5.2, max: 5.4, unit: '%' },
    reference_id: '6f1c2a40-0000-4000-8000-0000000000cc',
    lab_range: { low: 4.0, high: 5.6, text: '4.0 - 5.6' },
  },
};

const e400 = errorDoc('Body or query failed validation', 'VALIDATION_ERROR');
const e401 = errorDoc('Missing or invalid token', 'UNAUTHORIZED');
const e403 = errorDoc('Token lacks the required permission', 'FORBIDDEN');
const e404 = errorDoc(
  'No such report, profile or reading, or one this caller may not see — deliberately indistinguishable',
  'NOT_FOUND',
);
const e503 = errorDoc(
  'Ownership, the model, storage or the audit trail could not be reached',
  'SERVICE_UNAVAILABLE',
);
const e429 = errorDoc('Too many requests from this account', 'RATE_LIMITED');

const READ_RULE =
  'Readable by the account that owns the profile, or by a provider with an active booking for it. Anyone else gets 404.';
const DECIDE_RULE =
  'A provider with an active booking for the profile only. The owning account is refused with 403; anyone else gets 404.';
const PROPOSE_RULE =
  'Values read from a report are **proposed**. Nothing is a fact until a clinician confirms it.';

function group(
  prefix: string,
  action: string,
  resourceType: string,
  resourceParam: string | undefined,
  opts: { limited?: boolean } = {},
) {
  const base = new Elysia({ prefix }).use(requireAuth({ onRevocationCheckFailure: 'closed' })).use(
    auditLog({
      action,
      resourceType,
      resourceParam,
      purpose: 'care_delivery',
      sink: writePhiAccessLog,
    }),
  );
  return opts.limited
    ? base.use(rateLimit(limit(action as LimitName)))
    : base.use(rateLimit(limit('ai-content.read'))).use(rateLimit(limit('ai-content.write')));
}

export function createReadingsRoutes(controller: ReadingsController) {
  const extract = group('/reports', 'readings.extract', 'report', 'reportId', {
    limited: true,
  }).post('/:reportId/extract', controller.extract, {
    beforeHandle: permissionGuard('documents:write'),
    params: reportIdParam,
    detail: {
      tags: TAGS,
      summary: 'Read values out of a report',
      description: `Reads the lab values from a report that is \`read\` (409 \`REPORT_STATE\` otherwise) and saves them as **proposed** readings.\n\nA rule-based parser reads each page first. A page it cannot read is sent to the model instead, and only that page. Every reading records which one produced it (\`extraction_method\`) and carries the page and the exact line it came from. A value that cannot be traced to the report text is dropped, never saved.\n\nRunning it again is safe: values already saved are not duplicated.\n\n${PROPOSE_RULE}\n\nOnly the account that owns the report's profile — it spends model money on their own report. A provider gets 404. At most 10 per minute per account.`,
      ...bearer,
      responses: {
        202: okDoc(
          'Extracted',
          {
            type: 'object',
            properties: {
              documentId: { type: 'string', format: 'uuid' },
              readingsProposed: { type: 'integer' },
              byMethod: {
                type: 'object',
                properties: { parser: { type: 'integer' }, model: { type: 'integer' } },
              },
              pagesParsed: { type: 'integer' },
              pagesFallback: { type: 'integer' },
              unmapped: { type: 'array', items: { type: 'string' } },
              unreadable: { type: 'array', items: { type: 'string' } },
            },
          },
          {
            documentId: READING_EXAMPLE.report_id,
            readingsProposed: 14,
            byMethod: { parser: 12, model: 2 },
            pagesParsed: 2,
            pagesFallback: 1,
            unmapped: ['Special Test X'],
            unreadable: [],
          },
        ),
        401: e401,
        403: e403,
        404: e404,
        409: errorDoc('The report has not been read yet', 'REPORT_STATE'),
        429: e429,
        502: errorDoc(
          'The model returned something unusable; nothing was saved',
          'AI_INVALID_RESPONSE',
        ),
        503: e503,
      },
    },
  });

  const forReport = group('/reports', 'readings.report', 'report', 'reportId').get(
    '/:reportId/readings',
    controller.forReport,
    {
      beforeHandle: permissionGuard('documents:read'),
      params: reportIdParam,
      detail: {
        tags: TAGS,
        summary: 'Readings from one report',
        description: `Every reading taken from the report, in page order, each with its benchmark. A reading that was corrected is shown as its latest version.\n\n${PROPOSE_RULE}\n\n${READ_RULE}`,
        ...bearer,
        responses: {
          200: okDoc('Readings', { type: 'array', items: READING_SHAPE }, [READING_EXAMPLE]),
          401: e401,
          403: e403,
          404: e404,
          503: e503,
        },
      },
    },
  );

  const benchmarks = group('/profiles', 'readings.benchmarks', 'profile', 'profileId').get(
    '/:profileId/benchmarks',
    controller.benchmarks,
    {
      beforeHandle: permissionGuard('documents:read'),
      params: profileIdParam,
      query: t.Object({
        panel: t.Optional(t.String({ minLength: 1, maxLength: 120 })),
        ...subjectQuery,
      }),
      detail: {
        tags: TAGS,
        summary: 'Where a person stands — latest value per marker, by panel',
        description: `The table API. The most recent value of each marker for the profile, grouped by panel, each with its tier (Low / Sub-Optimal / Optimal / Above Optimal / High), the distance to the Optimal band, the Optimal band itself and what decided it.\n\nA rejected reading never appears. A proposed one does, with \`provisional: true\`. Values the dictionary could not recognise are listed under \`unmapped\`.\n\n\`panel\` narrows to one panel. \`sex\` and \`age\` are optional: this service does not hold them, and a sex- or age-specific range is only applied when you pass them (otherwise the marker answers \`needs_demographics\`).\n\n${READ_RULE}`,
        ...bearer,
        responses: {
          200: okDoc(
            'Benchmarks by panel',
            {
              type: 'object',
              properties: {
                profile_id: { type: 'string', format: 'uuid' },
                subject: {
                  type: 'object',
                  properties: {
                    sex: { type: 'string', nullable: true },
                    age: { type: 'integer', nullable: true },
                  },
                },
                panels: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      panel: { type: 'string' },
                      markers: { type: 'array', items: READING_SHAPE },
                    },
                  },
                },
                unmapped: { type: 'array', items: READING_SHAPE },
              },
            },
            {
              profile_id: READING_EXAMPLE.profile_id,
              subject: { sex: null, age: null },
              panels: [{ panel: 'Diabetes', markers: [READING_EXAMPLE] }],
              unmapped: [],
            },
          ),
          400: e400,
          401: e401,
          403: e403,
          404: e404,
          503: e503,
        },
      },
    },
  );

  const history = group('/profiles', 'readings.history', 'profile', 'profileId').get(
    '/:profileId/readings',
    controller.history,
    {
      beforeHandle: permissionGuard('documents:read'),
      params: profileIdParam,
      query: t.Object({
        marker: t.Optional(t.String({ pattern: '^[a-z][a-z0-9_]*$', maxLength: 64 })),
        status: t.Optional(
          t.Union([t.Literal('proposed'), t.Literal('confirmed'), t.Literal('rejected')]),
        ),
        page: t.Optional(t.Numeric({ minimum: 1, maximum: 10000 })),
        limit: t.Optional(t.Numeric({ minimum: 1, maximum: 100 })),
        ...subjectQuery,
      }),
      detail: {
        tags: TAGS,
        summary: 'A person’s readings over time',
        description: `Newest first. \`marker\` (for example \`hba1c\`) shows one marker's history. Without \`status\`, rejected readings are left out.\n\n${READ_RULE}`,
        ...bearer,
        responses: {
          200: okDoc('Readings', { type: 'array', items: READING_SHAPE }, [READING_EXAMPLE]),
          400: e400,
          401: e401,
          403: e403,
          404: e404,
          503: e503,
        },
      },
    },
  );

  const correct = group('/readings', 'readings.correct', 'reading', 'readingId').patch(
    '/:readingId',
    controller.correct,
    {
      beforeHandle: permissionGuard('documents:write'),
      params: readingIdParam,
      body: documented(correctReadingSchema, { value: 5.4, unit: '%', note: 'Misread decimal' }),
      detail: {
        tags: TAGS,
        summary: 'Correct a reading',
        description: `Change a reading's value, unit or marker. The original is never edited: a new reading is written that replaces it, already confirmed by you. Omitted fields carry over.\n\n${DECIDE_RULE}`,
        ...bearer,
        requestBody: bodyDoc(correctReadingSchema),
        responses: {
          200: okDoc('The corrected reading', READING_SHAPE, {
            ...READING_EXAMPLE,
            status: 'confirmed',
            provisional: false,
            entry_method: 'manual',
          }),
          400: e400,
          401: e401,
          403: errorDoc('The owning account cannot decide on a reading', 'FORBIDDEN'),
          404: e404,
          409: errorDoc('Already rejected, or the marker is unknown', 'READING_STATE'),
          503: e503,
        },
      },
    },
  );

  const confirm = group('/readings', 'readings.confirm', 'reading', 'readingId').post(
    '/:readingId/confirm',
    controller.confirm,
    {
      beforeHandle: permissionGuard('documents:write'),
      params: readingIdParam,
      detail: {
        tags: TAGS,
        summary: 'Confirm a proposed reading',
        description: `Marks the value as verified. Only from \`proposed\` (409 \`READING_STATE\`), and only when the marker is recognised (409 \`UNMAPPED_MARKER\` — correct it first).\n\n${DECIDE_RULE}`,
        ...bearer,
        responses: {
          200: okDoc('Confirmed', READING_SHAPE, {
            ...READING_EXAMPLE,
            status: 'confirmed',
            provisional: false,
          }),
          401: e401,
          403: errorDoc('The owning account cannot decide on a reading', 'FORBIDDEN'),
          404: e404,
          409: errorDoc('Not proposed, or marker not recognised', 'READING_STATE'),
          503: e503,
        },
      },
    },
  );

  const reject = group('/readings', 'readings.reject', 'reading', 'readingId').post(
    '/:readingId/reject',
    controller.reject,
    {
      beforeHandle: permissionGuard('documents:write'),
      params: readingIdParam,
      detail: {
        tags: TAGS,
        summary: 'Reject a proposed reading',
        description: `The value is wrong or does not belong. It disappears from benchmarks and history and is kept for the record. Only from \`proposed\`.\n\n${DECIDE_RULE}`,
        ...bearer,
        responses: {
          200: okDoc('Rejected', READING_SHAPE, { ...READING_EXAMPLE, status: 'rejected' }),
          401: e401,
          403: errorDoc('The owning account cannot decide on a reading', 'FORBIDDEN'),
          404: e404,
          409: errorDoc('Not proposed', 'READING_STATE'),
          503: e503,
        },
      },
    },
  );

  // Reference data: the client's tiers. Not patient data, so no audit row.
  const refBase = new Elysia({ prefix: '/biomarkers' })
    .use(requireAuth({ onRevocationCheckFailure: 'closed' }))
    .use(rateLimit(limit('ai-content.read')));

  const panels = refBase.get('/panels', controller.panels, {
    detail: {
      tags: TAGS,
      summary: 'Biomarker panels',
      description:
        'The panels in the client’s reference sheet, with how many markers each holds and how many still need a clinician to settle ambiguous tiers (`needs_review`: those return no tier).',
      ...bearer,
      responses: {
        200: okDoc(
          'Panels',
          {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                panel: { type: 'string' },
                markers: { type: 'integer' },
                needs_review: { type: 'integer' },
              },
            },
          },
          [{ panel: 'Diabetes', markers: 7, needs_review: 0 }],
        ),
        401: e401,
        503: e503,
      },
    },
  });

  const reference = refBase.get('/reference', controller.reference, {
    query: t.Object({ panel: t.Optional(t.String({ minLength: 1, maxLength: 120 })) }),
    detail: {
      tags: TAGS,
      summary: 'The client’s reference tiers',
      description:
        'Every marker with its unit, sex/age variant and tiers (lowest value first), as loaded from the client’s sheet. `review_status: needs_review` means the sheet’s own ranges overlap or leave a gap; the reason is in `review_note`, and the marker returns no tier until a clinician resolves it. `panel` narrows to one panel.',
      ...bearer,
      responses: {
        200: okDoc(
          'Reference rows',
          { type: 'array', items: { type: 'object', additionalProperties: true } },
          [
            {
              panel: 'Diabetes',
              marker_code: 'hba1c',
              marker_name: 'HbA1c',
              unit: '%',
              sex: 'any',
              kind: 'numeric',
              tiers: [
                { tier: 'low', min: null, max: 4.6 },
                { tier: 'sub_optimal', min: 4.7, max: 5.1 },
                { tier: 'optimal', min: 5.2, max: 5.4 },
                { tier: 'above_optimal', min: 5.5, max: 5.6 },
                { tier: 'high', min: 5.7, max: null },
              ],
              review_status: 'ok',
            },
          ],
        ),
        400: e400,
        401: e401,
        503: e503,
      },
    },
  });

  return new Elysia()
    .use(extract)
    .use(forReport)
    .use(benchmarks)
    .use(history)
    .use(correct)
    .use(confirm)
    .use(reject)
    .use(panels)
    .use(reference);
}
