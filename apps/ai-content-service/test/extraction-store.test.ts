/**
 * The extraction service on the REAL store and REAL PostgreSQL: what is written
 * to biomarker_readings, phi_access_log and ai_usage, and what is not.
 *
 * No stub, no in-memory store: the pages are the real fixture PDFs read by the real
 * text-layer reader, the dictionary is the shipped seed, the audit sink is the real
 * writePhiAccessLog. The model is the REAL BedrockExtractionModel with its SDK client
 * pointed at a dead local port (placeholder keys, one attempt, set on the provider's own
 * client field, not through process env): a genuine connection failure, nothing reachable.
 *
 * What the model ANSWERING adds (a reading stored with the model's id, tokens and cost
 * in ai_usage) needs a real answer and is asserted only by the paid run:
 * plan/rro/real-pipeline.md. Here the model path is proved up to the store: a hand-written
 * valid reply goes through the real validation and the real store function.
 *
 * Direct inserts: the `documents` row (the FK parent a report upload creates through the
 * upload route, covered by reports.e2e.ts) and its `report_pages` (what the reader writes,
 * here the real reader's output for the real PDFs). Nothing else is seeded. Rows this
 * file writes are deleted by id in afterAll, except phi_access_log, which the database
 * keeps append-only by design (one small row per extraction attempt, random ids).
 *
 *   set -a; source .env; set +a; bun test apps/ai-content-service/test/extraction-store.test.ts
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { NotFoundError, ServiceUnavailableError } from '@longeny/errors';
import { and, asc, eq, inArray, ne } from 'drizzle-orm';
import { db } from '../src/db/index.js';
import {
  ai_usage,
  biomarker_readings,
  documents,
  phi_access_log,
  report_pages,
} from '../src/db/schema.js';
import { getDictionary } from '../src/services/biomarkers/dictionary.js';
import {
  buildNewRows,
  routePages,
  validateModelOutput,
} from '../src/services/biomarkers/extraction-logic.js';
import { BedrockExtractionModel } from '../src/services/biomarkers/extraction-model.js';
import { EXTRACTION_PROMPT_VERSION } from '../src/services/biomarkers/extraction-prompt.js';
import {
  createDbExtractionService,
  createDbExtractionStore,
} from '../src/services/biomarkers/extraction-store.js';
import type { ReportPageInput } from '../src/services/biomarkers/types.js';
import { readTextLayer } from '../src/services/report-reader/pdf.js';
import { page } from './fixtures/biomarkers/pages.js';

const dictionary = getDictionary();
const LAYOUTS = join(import.meta.dir, 'fixtures', 'real-layouts');
const ACTOR = crypto.randomUUID();
const OWNER = crypto.randomUUID();

const DEAD = {
  region: 'ap-south-1',
  endpoint: 'http://127.0.0.1:9',
  credentials: { accessKeyId: 'AKIAEXAMPLEDEADLOCAL', secretAccessKey: 'dead-local-secret' },
  maxAttempts: 1,
};
function deadModel(): BedrockExtractionModel {
  const m = new BedrockExtractionModel();
  (m as unknown as { client: unknown }).client = new BedrockRuntimeClient(DEAD);
  return m;
}

/** The same lookup the API wires (routes/index.ts): a real read of the documents row. */
async function loadReport(reportId: string) {
  const [row] = await db
    .select({
      id: documents.id,
      profile_id: documents.profile_id,
      processing_status: documents.processing_status,
      rro_state_at_upload: documents.rro_state_at_upload,
    })
    .from(documents)
    .where(and(eq(documents.id, reportId), ne(documents.status, 'deleted')))
    .limit(1);
  if (!row || !row.profile_id) throw new NotFoundError('Report');
  return { ...row, profile_id: row.profile_id };
}

const created: string[] = [];

async function newReport(
  pages: ReportPageInput[],
  status: 'read' | 'reading' = 'read',
): Promise<{ id: string; profile: string }> {
  const id = crypto.randomUUID();
  const profile = crypto.randomUUID();
  created.push(id);
  await db.insert(documents).values({
    id,
    owner_id: OWNER,
    owner_type: 'user',
    profile_id: profile,
    document_type: 'lab_report',
    title: 'extraction-store test report',
    file_key: `test/${id}.pdf`,
    file_name: 'test.pdf',
    file_size: 1n,
    mime_type: 'application/pdf',
    rro_state_at_upload: 'reverse',
    processing_status: status,
    page_count: pages.length,
  });
  if (pages.length > 0) {
    await db.insert(report_pages).values(
      pages.map((p) => ({
        document_id: id,
        profile_id: profile,
        page_number: p.pageNumber,
        method: p.method,
        text: p.text,
        tables: p.tables,
        ocr_confidence: p.ocrConfidence === null ? null : String(p.ocrConfidence),
      })),
    );
  }
  return { id, profile };
}

afterAll(async () => {
  if (created.length === 0) return;
  await db.delete(biomarker_readings).where(inArray(biomarker_readings.document_id, created));
  await db.delete(report_pages).where(inArray(report_pages.document_id, created));
  await db.delete(ai_usage).where(inArray(ai_usage.document_id, created));
  await db.delete(documents).where(inArray(documents.id, created));
});

const readings = (documentId: string) =>
  db
    .select()
    .from(biomarker_readings)
    .where(eq(biomarker_readings.document_id, documentId))
    .orderBy(asc(biomarker_readings.created_at), asc(biomarker_readings.printed_name));
const audits = (documentId: string) =>
  db.select().from(phi_access_log).where(eq(phi_access_log.resource_id, documentId));
const usage = (documentId: string) =>
  db.select().from(ai_usage).where(eq(ai_usage.document_id, documentId));

async function pdfPage(name: string, pageNumber = 1): Promise<ReportPageInput> {
  const layer = await readTextLayer(new Uint8Array(readFileSync(join(LAYOUTS, `${name}.pdf`))));
  return page(pageNumber, layer.pages[0] as string);
}
/** Pages the parser hands to the model (the old extractor's stored text), page 1 aside. */
const oldOrderPages = (): ReportPageInput[] =>
  (
    JSON.parse(readFileSync(join(LAYOUTS, 'drlogy-sample-pages.json'), 'utf8')) as {
      text: string;
    }[]
  ).map((p, i) => page(i + 1, p.text));

const run = (
  svc: ReturnType<typeof createDbExtractionService>,
  r: { id: string; profile: string },
  profileId = r.profile,
) =>
  svc.extractReport({
    documentId: r.id,
    profileId,
    actorAuthId: ACTOR,
    actorType: 'user',
  });
const service = (model = deadModel()) =>
  createDbExtractionService({ dictionary, model, loadReport });

describe('parser-only run on a real report (the model must never be called)', () => {
  test('stores the printed values, provenance parser, one audit row, no model usage', async () => {
    const r = await newReport([await pdfPage('drlogy-lipid-normal')]);
    // The service holds the dead-port model: had it been called, the run would be a 503.
    const s = await run(service(), r);
    expect(s).toMatchObject({
      readingsProposed: 6,
      alreadyStored: 0,
      byMethod: { parser: 6, model: 0 },
      pagesParsed: 1,
      pagesFallback: 0,
      unmapped: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    });

    const rows = await readings(r.id);
    expect(rows).toHaveLength(6);
    const byCode = new Map(rows.map((x) => [x.marker_code, x]));
    // The gold values printed in the PDF.
    const want: [string, string][] = [
      ['total_cholesterol', '150.0000'],
      ['triglycerides', '100.0000'],
      ['hdl_cholesterol_direct', '50.0000'],
      ['ldl_cholesterol_direct', '80.0000'],
      ['vldl_cholesterol', '20.0000'],
      ['non_hdl_cholesterol', '100.0000'],
    ];
    for (const [code, value] of want) expect(byCode.get(code)?.value).toBe(value);
    for (const row of rows) {
      expect(row).toMatchObject({
        profile_id: r.profile,
        document_id: r.id,
        status: 'proposed',
        entry_method: 'extracted',
        extraction_method: 'parser',
        model_id: null,
        prompt_version: null,
        rro_state_at_reading: 'reverse',
        created_by_auth_id: ACTOR,
        page_number: 1,
        unit: 'mg/dL',
        reviewed_at: null,
        reviewed_by_auth_id: null,
        supersedes_id: null,
      });
      // extracted_has_source: the snippet is a verbatim line of the stored page.
      expect(row.source_snippet).toBeTruthy();
    }

    // No model call, so no model usage row.
    expect(await usage(r.id)).toHaveLength(0);

    const log = await audits(r.id);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      action: 'biomarkers.extract',
      resource_type: 'report',
      purpose: 'extraction',
      actor_id: ACTOR,
      actor_role: 'user',
      profile_id: r.profile,
      method: 'POST',
      path: `/reports/${r.id}/extract`,
      status_code: 200,
      success: true,
    });
  });

  test('a printed name the dictionary does not know is stored unmapped and reported', async () => {
    const r = await newReport([
      page(
        1,
        'Test Result Unit Reference Range\nHbA1c 5.8 % 4.0 - 5.6\nZorblax Index 12.5 mg/dL 1 - 20',
      ),
    ]);
    const s = await run(service(), r);
    expect(s.unmapped).toEqual(['Zorblax Index']);
    const rows = await readings(r.id);
    const z = rows.find((x) => x.printed_name === 'Zorblax Index');
    expect(z).toMatchObject({ marker_code: null, uncertain: true, normalised_value: null });
    expect(rows.find((x) => x.marker_code === 'hba1c')?.normalised_unit).toBe('%');
  });
});

describe('rerun: nothing stored twice, nothing stored touched', () => {
  test('a second run proposes nothing and leaves every row as it was', async () => {
    const r = await newReport([await pdfPage('drlogy-lipid')]);
    const first = await run(service(), r);
    const before = await readings(r.id);
    const second = await run(service(), r);
    const after = await readings(r.id);
    expect(first.readingsProposed).toBe(6);
    expect(second).toMatchObject({ readingsProposed: 0, alreadyStored: 6 });
    expect(after).toEqual(before);
    expect(await audits(r.id)).toHaveLength(2);
  });

  test('a reading already stored is skipped, whatever its review state; a missing one is added back', async () => {
    const r = await newReport([await pdfPage('drlogy-lipid-normal')]);
    await run(service(), r);
    const rows = await readings(r.id);
    const [lost, confirmed, rejected] = [rows[0], rows[1], rows[2]];
    if (!lost || !confirmed || !rejected) throw new Error('expected six stored readings');

    // The one state change the clinician's review route makes (covered end to end in
    // biomarkers.e2e.ts); done here directly because this file has no route to call.
    await db
      .update(biomarker_readings)
      .set({ status: 'confirmed', reviewed_at: new Date(), reviewed_by_auth_id: ACTOR })
      .where(eq(biomarker_readings.id, confirmed.id));
    await db
      .update(biomarker_readings)
      .set({ status: 'rejected', reviewed_at: new Date(), reviewed_by_auth_id: ACTOR })
      .where(eq(biomarker_readings.id, rejected.id));
    await db.delete(biomarker_readings).where(eq(biomarker_readings.id, lost.id));

    const s = await run(service(), r);
    // 4 untouched proposed + 1 confirmed are skipped; the deleted one and the REJECTED one come back as proposals.
    expect(s).toMatchObject({ readingsProposed: 2, alreadyStored: 4 });
    const now = await readings(r.id);
    expect(now).toHaveLength(7);
    expect(now.filter((x) => x.status === 'confirmed')).toHaveLength(1);
    expect(now.filter((x) => x.status === 'rejected')).toHaveLength(1);
    expect(now.find((x) => x.id === confirmed.id)?.status).toBe('confirmed');
  });

  test('two extractions of one report at the same moment store each reading once', async () => {
    const r = await newReport([await pdfPage('drlogy-lipid')]);
    const [a, b] = await Promise.all([run(service(), r), run(service(), r)]);
    expect(a.readingsProposed + b.readingsProposed).toBe(6);
    expect(a.alreadyStored + b.alreadyStored).toBe(6);
    expect(await readings(r.id)).toHaveLength(6);
  });
});

describe('model path: a validated reply through the real store', () => {
  // A recorded reply for page 4 (lipid) of the stored old-order pages. It is test data: the
  // model's ANSWER, with tokens and cost, is the paid run's to assert.
  const LINE = 'Spectrophotometry 150.00 Normal < 200.00 mg/dL';
  const reply = {
    contract: 'extract-v1' as const,
    readings: [
      {
        markerCode: 'total_cholesterol',
        printedName: 'Cholesterol Total',
        rawValue: '150.00',
        value: 150,
        comparator: '=' as const,
        unit: 'mg/dL',
        labRange: { low: null, high: 200, text: '< 200.00' },
        measuredAt: null,
        page: 4,
        snippet: LINE,
        confidence: 0.82,
        uncertain: false,
        uncertainReason: null,
      },
    ],
    unmapped: [],
    unreadable: [],
  };

  test('model rows carry model id and prompt version; parser rows do not; the CHECKs hold', async () => {
    const r = await newReport(oldOrderPages());
    const store = createDbExtractionStore();
    const pages = await store.loadPages(r.id);
    expect(pages).toHaveLength(5);

    const routing = routePages(pages, dictionary);
    expect([...routing.fallbackPageNumbers].sort()).toEqual([2, 3, 4, 5]);
    const validated = validateModelOutput(reply, pages, routing.fallbackPageNumbers, dictionary);
    expect(validated.candidates).toHaveLength(1);
    const candidates = [...routing.parserCandidates, ...validated.candidates];
    const ctx = {
      profileId: r.profile,
      documentId: r.id,
      rroStateAtUpload: 'reverse' as const,
      actorAuthId: ACTOR,
      model: { modelId: 'recorded.reply-model', promptVersion: EXTRACTION_PROMPT_VERSION },
    };

    let built = buildNewRows(candidates, [], ctx, dictionary);
    await store.storeNew(r.id, (existing) => {
      built = buildNewRows(candidates, existing, ctx, dictionary);
      return built.rows;
    });
    const rows = await readings(r.id);
    expect(rows).toHaveLength(built.rows.length);
    const modelRows = rows.filter((x) => x.extraction_method === 'model');
    const parserRows = rows.filter((x) => x.extraction_method === 'parser');
    expect(modelRows).toHaveLength(1);
    expect(parserRows.length).toBeGreaterThan(0);
    expect(modelRows[0]).toMatchObject({
      marker_code: 'total_cholesterol',
      status: 'proposed',
      entry_method: 'extracted',
      model_id: 'recorded.reply-model',
      prompt_version: EXTRACTION_PROMPT_VERSION,
      confidence: '0.820',
      page_number: 4,
      source_snippet: LINE,
      value: '150.0000',
    });
    for (const p of parserRows) expect([p.model_id, p.prompt_version]).toEqual([null, null]);

    // Storing the same validated output again stores nothing.
    await store.storeNew(r.id, (existing) => {
      const again = buildNewRows(candidates, existing, ctx, dictionary);
      expect(again.rows).toHaveLength(0);
      expect(again.alreadyStored).toBe(candidates.length);
      return again.rows;
    });
    expect(await readings(r.id)).toHaveLength(rows.length);
  });

  test('the database itself refuses an extracted row with no source, and a model row with no version', async () => {
    const r = await newReport([page(1, 'x')]);
    const base = {
      profile_id: r.profile,
      document_id: r.id,
      printed_name: 'HbA1c',
      raw_value: '5.8',
      value: '5.8',
      unit: '%',
      entry_method: 'extracted' as const,
      created_by_auth_id: ACTOR,
    };
    const store = createDbExtractionStore();
    const attempt = (row: Record<string, unknown>) =>
      store.storeNew(r.id, () => [{ ...base, ...row }] as never);

    // drizzle-orm 0.45 wraps the driver error ("Failed query: ...") and keeps Postgres's own message,
    // which names the violated constraint, on .cause; older versions threw it directly. Read the chain.
    const refusal = async (row: Record<string, unknown>): Promise<string> => {
      try {
        await attempt(row);
      } catch (e) {
        const parts: string[] = [];
        for (let cur: unknown = e, i = 0; cur && i < 5; i++) {
          const err = cur as { message?: string; constraint?: string; cause?: unknown };
          parts.push(err.message ?? '', err.constraint ?? '');
          cur = err.cause;
        }
        return parts.join(' | ');
      }
      return 'NOT REFUSED';
    };
    expect(
      await refusal({ extraction_method: 'parser', page_number: 1, source_snippet: null }),
    ).toMatch(/biomarker_reading_extracted_has_source/);
    expect(
      await refusal({ extraction_method: 'model', page_number: 1, source_snippet: 'HbA1c 5.8 %' }),
    ).toMatch(/biomarker_reading_model_has_version/);
    expect(await readings(r.id)).toHaveLength(0);
  });
});

describe('model unreachable', () => {
  test('503, nothing written, an error row in ai_usage, an audit row that says it failed', async () => {
    // Page 1 the parser reads; pages 2-5 it hands over, so the model is needed.
    const r = await newReport(oldOrderPages());
    await expect(run(service(), r)).rejects.toBeInstanceOf(ServiceUnavailableError);

    // Even the page the parser could read is not stored: a half-extracted report looks complete.
    expect(await readings(r.id)).toHaveLength(0);

    const u = await usage(r.id);
    expect(u).toHaveLength(1);
    expect(u[0]).toMatchObject({
      kind: 'model',
      purpose: 'report_extraction',
      status: 'error',
      input_tokens: 0,
      output_tokens: 0,
      profile_id: r.profile,
      actor_auth_id: ACTOR,
      cost_usd: null,
    });
    expect(u[0]?.error_code).toBeTruthy();
    expect(u[0]?.prompt_version).toBe(EXTRACTION_PROMPT_VERSION);

    const log = await audits(r.id);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      action: 'biomarkers.extract',
      status_code: 503,
      success: false,
      profile_id: r.profile,
    });
  });
});

describe('refusals: nothing read, nothing written, the attempt audited', () => {
  test('a report that has not been read is a 409', async () => {
    const r = await newReport([await pdfPage('drlogy-fbs')], 'reading');
    await expect(run(service(), r)).rejects.toMatchObject({
      statusCode: 409,
      code: 'REPORT_STATE',
    });
    expect(await readings(r.id)).toHaveLength(0);
    expect(await usage(r.id)).toHaveLength(0);
    const log = await audits(r.id);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ status_code: 409, success: false, profile_id: r.profile });
  });

  test('another profile’s report is a 404, and the audit row names the report’s own profile', async () => {
    const r = await newReport([await pdfPage('drlogy-fbs')]);
    const stranger = crypto.randomUUID();
    await expect(run(service(), r, stranger)).rejects.toBeInstanceOf(NotFoundError);
    expect(await readings(r.id)).toHaveLength(0);
    const log = await audits(r.id);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ status_code: 404, success: false, profile_id: r.profile });
  });

  test('a report that does not exist is refused by the loader with a 404, audited under the caller’s profile', async () => {
    const ghost = { id: crypto.randomUUID(), profile: crypto.randomUUID() };
    await expect(run(service(), ghost)).rejects.toBeInstanceOf(NotFoundError);
    const log = await audits(ghost.id);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      status_code: 404,
      success: false,
      resource_id: ghost.id,
      profile_id: ghost.profile,
    });
  });
});
