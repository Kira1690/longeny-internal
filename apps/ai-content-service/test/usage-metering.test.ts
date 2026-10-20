/**
 * Usage metering: pricing, failure classification, the "metering never fails a
 * request" rule, the Bedrock and Textract hooks on a real failure, and the cost views.
 * Real PostgreSQL (rows are written and read back). No AWS stub: the hooks run the REAL SDK
 * clients pointed at a dead local port with placeholder keys (nothing real is reachable, no
 * credential file is read). What a model/Textract ANSWER meters (tokens and cost from a real
 * response) can only be shown by a paid run: see plan/rro/real-pipeline.md.
 *
 *   set -a; source .env; set +a; bun test test/usage-metering.test.ts
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { TextractClient } from '@aws-sdk/client-textract';
import { ServiceUnavailableError } from '@longeny/errors';
import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '../src/db/index.js';
import { ai_usage } from '../src/db/schema.js';
import { BedrockExtractionModel } from '../src/services/biomarkers/extraction-model.js';
import type { MarkerDictionary } from '../src/services/biomarkers/types.js';
import { createOcrProvider } from '../src/services/report-reader/ocr.js';
import { ReportReader } from '../src/services/report-reader/reader.js';
import { BedrockSectionsWriter } from '../src/services/report-sections/bedrock-writer.js';
import {
  PRICING_VERSION,
  modelCostUsd,
  priceFor,
  textractCostUsd,
} from '../src/services/usage/pricing.js';
import { profileUsage, reportUsage, usageSummary } from '../src/services/usage/queries.js';
import {
  classifyFailure,
  recordModelUsage,
  recordTextractUsage,
  setUsageSink,
} from '../src/services/usage/recorder.js';

const docs: string[] = [];
const newDoc = () => {
  const id = crypto.randomUUID();
  docs.push(id);
  return id;
};
const PROFILE = crypto.randomUUID();

beforeEach(() => setUsageSink(null));
afterAll(async () => {
  setUsageSink(null);
  // Test rows only: ids this file generated.
  if (docs.length) await db.delete(ai_usage).where(inArray(ai_usage.document_id, docs));
  await db.delete(ai_usage).where(eq(ai_usage.profile_id, PROFILE));
});

describe('pricing', () => {
  test('Sonnet 4.5 is $3 in / $15 out per million, whatever the profile prefix', () => {
    for (const id of [
      'global.anthropic.claude-sonnet-4-5-20250929-v1:0',
      'apac.anthropic.claude-sonnet-4-5-20250929-v1:0',
    ]) {
      expect(priceFor(id)).toEqual({ inputPerMillion: 3, outputPerMillion: 15 });
    }
    expect(modelCostUsd('global.anthropic.claude-sonnet-4-5-20250929-v1:0', 1000, 200)).toBeCloseTo(
      0.006,
      9,
    );
  });
  test('Haiku 4.5 is $1 / $5 through the global profile and $1.10 / $5.50 otherwise (ap-south-1)', () => {
    expect(
      modelCostUsd('global.anthropic.claude-haiku-4-5-20251001-v1:0', 1_000_000, 1_000_000),
    ).toBe(6);
    expect(
      modelCostUsd('anthropic.claude-haiku-4-5-20251001-v1:0', 1_000_000, 1_000_000),
    ).toBeCloseTo(6.6, 6);
    expect(
      modelCostUsd('apac.anthropic.claude-haiku-4-5-20251001-v1:0', 1_000_000, 1_000_000),
    ).toBeCloseTo(6.6, 6);
  });
  test('an unknown model has no cost: null, never a guess', () => {
    expect(modelCostUsd('anthropic.claude-mystery-9', 1000, 1000)).toBeNull();
    expect(priceFor('')).toBeNull();
  });
  test('Textract is $0.015 a page', () => {
    expect(textractCostUsd(4)).toBeCloseTo(0.06, 9);
    expect(PRICING_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('failure classification', () => {
  test('timeouts are told apart from errors; the code is the AWS error name', () => {
    expect(classifyFailure({ name: 'ThrottlingException' })).toEqual({
      status: 'error',
      errorCode: 'ThrottlingException',
    });
    expect(classifyFailure({ name: 'TimeoutError' }).status).toBe('timeout');
    expect(classifyFailure({ name: 'Error', code: 'ETIMEDOUT' })).toEqual({
      status: 'timeout',
      errorCode: 'ETIMEDOUT',
    });
    expect(classifyFailure(null)).toEqual({ status: 'error', errorCode: 'Error' });
    expect(classifyFailure({ name: 'X'.repeat(200) }).errorCode.length).toBe(60);
  });
});

describe('provider: fake OCR pages are recorded but are never spend', () => {
  const rowsOf = (documentId: string) =>
    db.select().from(ai_usage).where(eq(ai_usage.document_id, documentId));

  test('a fake page is written with provider fake and cost 0', async () => {
    const documentId = newDoc();
    await recordTextractUsage({
      provider: 'fake',
      profileId: PROFILE,
      documentId,
      pages: 2,
      status: 'ok',
      durationMs: 1,
    });
    const [row] = await rowsOf(documentId);
    expect(row).toMatchObject({ kind: 'textract', provider: 'fake', pages: 2, model_id: null });
    expect(Number(row?.cost_usd)).toBe(0);
  });

  test('a textract page is written with provider textract and $0.015', async () => {
    const documentId = newDoc();
    await recordTextractUsage({
      provider: 'textract',
      profileId: PROFILE,
      documentId,
      pages: 1,
      status: 'ok',
      durationMs: 2500,
    });
    const [row] = await rowsOf(documentId);
    expect(row).toMatchObject({ kind: 'textract', provider: 'textract', pages: 1 });
    expect(Number(row?.cost_usd)).toBeCloseTo(0.015, 6);
  });

  test('a model row is written with provider bedrock', async () => {
    const documentId = newDoc();
    await recordModelUsage({
      purpose: 'report_extraction',
      modelId: 'global.anthropic.claude-sonnet-4-5-20250929-v1:0',
      documentId,
      inputTokens: 10,
      outputTokens: 10,
      status: 'ok',
      durationMs: 5,
    });
    expect((await rowsOf(documentId))[0]?.provider).toBe('bedrock');
  });

  test('the cost views count paid rows only; fake pages are shown apart', async () => {
    const documentId = newDoc();
    const base = { profileId: PROFILE, documentId, status: 'ok' as const, durationMs: 1 };
    await recordTextractUsage({ ...base, provider: 'fake', pages: 4 });
    await recordTextractUsage({ ...base, provider: 'textract', pages: 2 });
    const u = await reportUsage(documentId);
    expect(u.fakePages).toBe(4);
    expect(u.textractPages).toBe(2);
    expect(u.textractCostUsd).toBeCloseTo(0.03, 6);
    expect(u.totalCostUsd).toBeCloseTo(0.03, 6);
    const p = await profileUsage(PROFILE, null);
    expect(p.totals.fakePages).toBeGreaterThanOrEqual(4);
    // The same rule over the summary: the fake provider is listed, but is not in byKind or the total.
    const sum = await usageSummary(new Date(Date.now() - 60_000));
    expect(sum.byProvider.some((x) => x.provider === 'fake')).toBe(true);
    const paid = sum.byProvider.filter((x) => x.provider !== 'fake');
    expect(sum.totalCostUsd).toBeCloseTo(
      Number(paid.reduce((a, x) => a + x.costUsd, 0).toFixed(6)),
      6,
    );
    expect(sum.byKind.reduce((a, k) => a + k.pages, 0)).toBe(paid.reduce((a, x) => a + x.pages, 0));
  });

  test('constraint probe: the database itself refuses a fake row with a cost, or a null cost', async () => {
    // Bypasses the recorder on purpose: this proves the CHECK, not the code that normally obeys it.
    const base = {
      kind: 'textract' as const,
      provider: 'fake',
      purpose: 'report_ocr',
      profile_id: PROFILE,
      pages: 1,
      status: 'ok' as const,
    };
    // Drizzle's builder is a thenable, not a Promise: wrap it so `rejects` can see the failure.
    const insert = async (row: typeof ai_usage.$inferInsert) => {
      await db.insert(ai_usage).values(row);
    };
    await expect(insert({ ...base, cost_usd: '0.015000' })).rejects.toThrow();
    await expect(insert({ ...base, cost_usd: null })).rejects.toThrow();
    // A model row cannot claim a textract/fake provider, and a textract row cannot claim bedrock.
    await expect(
      insert({ ...base, kind: 'model', model_id: 'm', pages: 0, cost_usd: '0' }),
    ).rejects.toThrow();
    await expect(insert({ ...base, provider: 'bedrock', cost_usd: '0' })).rejects.toThrow();
    const left = await db.execute(
      sql`SELECT count(*)::int AS n FROM ai_usage WHERE profile_id = ${PROFILE}::uuid AND pages = 1 AND provider = 'fake'`,
    );
    expect((left as unknown as { n: number }[])[0]?.n).toBe(0);
  });
});

describe('metering never fails a request', () => {
  test('a failing write is swallowed', async () => {
    setUsageSink(async () => {
      throw new Error('db down');
    });
    await expect(
      recordModelUsage({
        purpose: 'report_extraction',
        modelId: 'm',
        inputTokens: 1,
        outputTokens: 1,
        status: 'ok',
        durationMs: 1,
      }),
    ).resolves.toBeUndefined();
    await expect(
      recordTextractUsage({ provider: 'textract', pages: 2, status: 'ok', durationMs: 1 }),
    ).resolves.toBeUndefined();
  });
  test('zero pages is not a row', async () => {
    const rows: unknown[] = [];
    setUsageSink(async (r) => rows.push(r));
    await recordTextractUsage({ provider: 'textract', pages: 0, status: 'ok', durationMs: 1 });
    expect(rows).toHaveLength(0);
  });
  test('a failed call has no cost and carries its error code', async () => {
    const rows: Record<string, unknown>[] = [];
    setUsageSink(async (r) => rows.push(r as Record<string, unknown>));
    await recordModelUsage({
      purpose: 'rro_classify',
      modelId: 'apac.anthropic.claude-3-5-sonnet-20241022-v2:0',
      inputTokens: 0,
      outputTokens: 0,
      status: 'error',
      errorCode: 'AccessDeniedException',
      durationMs: 5,
    });
    expect(rows[0]).toMatchObject({
      cost_usd: null,
      status: 'error',
      error_code: 'AccessDeniedException',
    });
  });
});

// Real SDK clients, a dead local port, placeholder keys, one attempt: a genuine connection
// failure, nothing stubbed. Port 9 (discard) is closed on a developer machine.
const DEAD = {
  region: 'ap-south-1',
  endpoint: 'http://127.0.0.1:9',
  credentials: { accessKeyId: 'AKIAEXAMPLEDEADLOCAL', secretAccessKey: 'dead-local-secret' },
  maxAttempts: 1,
};
function deadBedrock<T extends object>(owner: T): T {
  (owner as unknown as { client: unknown }).client = new BedrockRuntimeClient(DEAD);
  return owner;
}
const dictionary = {
  all: () => [],
  get: () => null,
  resolve: () => null,
} as unknown as MarkerDictionary;
const page = [{ pageNumber: 1, text: 'x', tables: [] }] as never;

describe('Bedrock hooks on a real failure', () => {
  test('extraction: an unreachable model records one error row with its code and answers 503', async () => {
    const documentId = newDoc();
    const model = deadBedrock(new BedrockExtractionModel());
    await expect(
      model.extract(page, dictionary, { profileId: PROFILE, documentId }),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
    const rows = await db.select().from(ai_usage).where(eq(ai_usage.document_id, documentId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'model',
      purpose: 'report_extraction',
      status: 'error',
      input_tokens: 0,
      output_tokens: 0,
      profile_id: PROFILE,
    });
    expect(rows[0]?.error_code).toBeTruthy();
    expect(rows[0]?.cost_usd).toBeNull();
    expect(rows[0]?.prompt_version).toBeTruthy();
  });

  test('report sections: an unreachable model records an error row under report_sections and answers 503', async () => {
    const documentId = newDoc();
    const w = deadBedrock(new BedrockSectionsWriter());
    await expect(
      w.write({ markers: [] }, { profileId: PROFILE, documentId }),
    ).rejects.toMatchObject({ statusCode: 503 });
    const [row] = await db.select().from(ai_usage).where(eq(ai_usage.document_id, documentId));
    expect(row).toMatchObject({
      purpose: 'report_sections',
      status: 'error',
      input_tokens: 0,
      prompt_version: w.promptVersion,
    });
    expect(row?.error_code).toBeTruthy();
    expect(row?.cost_usd).toBeNull();
  });
});

describe('Textract hook on a real failure', () => {
  test('pages that failed are counted with their error code and cost nothing', async () => {
    const documentId = newDoc();
    const ocr = createOcrProvider('textract');
    (ocr as unknown as { client: unknown }).client = new TextractClient(DEAD);
    const reader = new ReportReader({} as never, ocr, 1000, 20);
    const m = (
      reader as unknown as {
        meterOcr(r: unknown): { provider: typeof ocr; flush(): Promise<void> };
      }
    ).meterOcr({ id: documentId, profile_id: PROFILE });
    for (let i = 0; i < 3; i++) {
      await expect(m.provider.readPage(new Uint8Array(10))).rejects.toThrow();
    }
    await m.flush();

    const rows = await db.select().from(ai_usage).where(eq(ai_usage.document_id, documentId));
    // No page was read, so there is no ok row: nothing is billed for a failure.
    expect(rows.find((r) => r.status === 'ok')).toBeUndefined();
    const failed = rows.filter((r) => r.status !== 'ok');
    expect(failed.reduce((n, r) => n + (r.pages ?? 0), 0)).toBe(3);
    for (const r of failed) {
      expect(r).toMatchObject({ kind: 'textract', provider: 'textract', profile_id: PROFILE });
      expect(r.error_code).toBeTruthy();
      expect(Number(r.cost_usd)).toBe(0);
    }
  });

  test('the reader meters the FAKE OCR as provider fake, cost 0 (the defect: it used to be priced as Textract)', async () => {
    const documentId = newDoc();
    const ocr = createOcrProvider('fake');
    const reader = new ReportReader({} as never, ocr, 1000, 20);
    const m = (
      reader as unknown as {
        meterOcr(r: unknown): { provider: typeof ocr; flush(): Promise<void> };
      }
    ).meterOcr({ id: documentId, profile_id: PROFILE });
    await m.provider.readPage(new Uint8Array(10));
    await m.provider.readPage(new Uint8Array(10));
    await m.flush();
    const rows = await db.select().from(ai_usage).where(eq(ai_usage.document_id, documentId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'textract', provider: 'fake', pages: 2, status: 'ok' });
    expect(Number(rows[0]?.cost_usd)).toBe(0);
  });
});

describe('the cost views', () => {
  test('cost of a report is one number, null-safe, with failures counted', async () => {
    const documentId = newDoc();
    const base = { profileId: PROFILE, documentId, durationMs: 10 };
    await recordModelUsage({
      ...base,
      purpose: 'report_extraction',
      modelId: 'global.anthropic.claude-sonnet-4-5-20250929-v1:0',
      inputTokens: 2000,
      outputTokens: 400,
      status: 'ok',
    });
    await recordModelUsage({
      ...base,
      purpose: 'report_extraction',
      modelId: 'anthropic.unpriced-model',
      inputTokens: 10,
      outputTokens: 10,
      status: 'ok',
    });
    await recordModelUsage({
      ...base,
      purpose: 'report_extraction',
      modelId: 'global.anthropic.claude-sonnet-4-5-20250929-v1:0',
      inputTokens: 0,
      outputTokens: 0,
      status: 'error',
      errorCode: 'ThrottlingException',
    });
    await recordTextractUsage({ ...base, provider: 'textract', pages: 3, status: 'ok' });

    const u = await reportUsage(documentId);
    expect(u.modelCalls).toBe(3);
    expect(u.inputTokens).toBe(2010);
    expect(u.modelCostUsd).toBeCloseTo(0.012, 6); // 2000*3/1e6 + 400*15/1e6
    expect(u.textractPages).toBe(3);
    expect(u.textractCostUsd).toBeCloseTo(0.045, 6);
    expect(u.totalCostUsd).toBeCloseTo(0.057, 6);
    expect(u.unpricedCalls).toBe(1);
    expect(u.failedCalls).toBe(1);
  });
  test('a report with no usage is a 404', async () => {
    await expect(reportUsage(crypto.randomUUID())).rejects.toMatchObject({ statusCode: 404 });
  });
});
