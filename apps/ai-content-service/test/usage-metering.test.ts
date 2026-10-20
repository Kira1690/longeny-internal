/**
 * Usage metering: pricing, failure classification, the "metering never fails a
 * request" rule, the Bedrock hook, the Textract hook and the cost views.
 * Real PostgreSQL (rows are written and read back); AWS clients are stubbed at
 * the SDK `send` boundary only.
 *
 *   set -a; source .env; set +a; bun test test/usage-metering.test.ts
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { ServiceUnavailableError } from '@longeny/errors';
import { eq, inArray } from 'drizzle-orm';
import { db } from '../src/db/index.js';
import { ai_usage } from '../src/db/schema.js';
import { BedrockExtractionModel } from '../src/services/biomarkers/extraction-model.js';
import type { MarkerDictionary } from '../src/services/biomarkers/types.js';
import { ReportReader } from '../src/services/report-reader/reader.js';
import {
  PRICING_VERSION,
  modelCostUsd,
  priceFor,
  textractCostUsd,
} from '../src/services/usage/pricing.js';
import { reportUsage } from '../src/services/usage/queries.js';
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
      recordTextractUsage({ pages: 2, status: 'ok', durationMs: 1 }),
    ).resolves.toBeUndefined();
  });
  test('zero pages is not a row', async () => {
    const rows: unknown[] = [];
    setUsageSink(async (r) => rows.push(r));
    await recordTextractUsage({ pages: 0, status: 'ok', durationMs: 1 });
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

function modelWith(send: (cmd: unknown) => Promise<unknown>) {
  const model = new BedrockExtractionModel();
  (model as unknown as { client: unknown }).client = { send };
  return model;
}
const dictionary = {
  all: () => [],
  get: () => null,
  resolve: () => null,
} as unknown as MarkerDictionary;
const page = [{ pageNumber: 1, text: 'x', tables: [] }] as never;
const reply = (usage: unknown) => ({
  body: new TextEncoder().encode(
    JSON.stringify({
      content: [
        {
          type: 'text',
          text: '{"contract":"extract-v1","readings":[],"unmapped":[],"unreadable":[]}',
        },
      ],
      usage,
    }),
  ),
});

describe('Bedrock extraction hook', () => {
  test('one row per call with the tokens the response reported', async () => {
    const documentId = newDoc();
    const model = modelWith(async () => reply({ input_tokens: 1000, output_tokens: 200 }));
    await model.extract(page, dictionary, { profileId: PROFILE, documentId });
    const rows = await db.select().from(ai_usage).where(eq(ai_usage.document_id, documentId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'model',
      purpose: 'report_extraction',
      status: 'ok',
      input_tokens: 1000,
      output_tokens: 200,
      profile_id: PROFILE,
    });
    expect(Number(rows[0]?.cost_usd)).toBeCloseTo(0.006, 6);
    expect(rows[0]?.prompt_version).toBeTruthy();
  });

  test('an outage records an error row and still answers 503', async () => {
    const documentId = newDoc();
    const model = modelWith(async () => {
      throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
    });
    await expect(
      model.extract(page, dictionary, { profileId: PROFILE, documentId }),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
    const [row] = await db.select().from(ai_usage).where(eq(ai_usage.document_id, documentId));
    expect(row).toMatchObject({
      status: 'error',
      error_code: 'AccessDeniedException',
      input_tokens: 0,
    });
    expect(row?.cost_usd).toBeNull();
  });

  test('a timeout is recorded as one', async () => {
    const documentId = newDoc();
    const model = modelWith(async () => {
      throw Object.assign(new Error('slow'), { name: 'TimeoutError' });
    });
    await expect(model.extract(page, dictionary, { documentId })).rejects.toBeInstanceOf(
      ServiceUnavailableError,
    );
    const [row] = await db.select().from(ai_usage).where(eq(ai_usage.document_id, documentId));
    expect(row?.status).toBe('timeout');
  });

  test('a metering failure does not break the extraction', async () => {
    setUsageSink(async () => {
      throw new Error('db down');
    });
    const model = modelWith(async () => reply({ input_tokens: 5, output_tokens: 5 }));
    const out = await model.extract(page, dictionary, { documentId: newDoc() });
    expect(out.usage).toEqual({ inputTokens: 5, outputTokens: 5 });
  });
});

describe('Textract hook', () => {
  test('pages sent are counted by outcome, failures with their error code', async () => {
    const documentId = newDoc();
    const ocr = {
      name: 'textract' as const,
      async readPage(bytes: Uint8Array) {
        if (bytes.byteLength === 1)
          throw Object.assign(new Error('x'), { name: 'ProvisionedThroughputExceededException' });
        return { text: 't', tables: [], confidence: 90 };
      },
    };
    const reader = new ReportReader({} as never, ocr, 1000, 20);
    const m = (
      reader as unknown as {
        meterOcr(r: unknown): { provider: typeof ocr; flush(): Promise<void> };
      }
    ).meterOcr({ id: documentId, profile_id: PROFILE });
    await m.provider.readPage(new Uint8Array(10));
    await m.provider.readPage(new Uint8Array(10));
    await m.provider.readPage(new Uint8Array(10));
    await expect(m.provider.readPage(new Uint8Array(1))).rejects.toThrow();
    await m.flush();

    const rows = await db.select().from(ai_usage).where(eq(ai_usage.document_id, documentId));
    const ok = rows.find((r) => r.status === 'ok');
    const bad = rows.find((r) => r.status === 'error');
    expect(ok).toMatchObject({ kind: 'textract', pages: 3, profile_id: PROFILE });
    expect(Number(ok?.cost_usd)).toBeCloseTo(0.045, 6);
    expect(bad).toMatchObject({ pages: 1, error_code: 'ProvisionedThroughputExceededException' });
    expect(Number(bad?.cost_usd)).toBe(0);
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
    await recordTextractUsage({ ...base, pages: 3, status: 'ok' });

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
