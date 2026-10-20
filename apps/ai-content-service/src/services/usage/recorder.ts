import { createLogger } from '@longeny/utils';
import { db } from '../../db/index.js';
import { type NewAiUsageRow, ai_usage } from '../../db/schema.js';
import { modelCostUsd, textractCostUsd } from './pricing.js';

const logger = createLogger('usage-metering');

export type UsagePurpose =
  | 'report_extraction'
  | 'rro_classify'
  | 'rro_summarise'
  | 'rro_domain_assessment'
  | 'report_sections'
  | 'report_ocr'
  | 'care_plan_draft'
  | 'outcome_narrative';

export type UsageStatus = 'ok' | 'error' | 'timeout';

/** Who and what a call was for. Ids only: never report text, never a name. */
export interface UsageContext {
  profileId?: string | null;
  documentId?: string | null;
  actorAuthId?: string | null;
}

const TIMEOUT_NAMES = new Set([
  'TimeoutError',
  'RequestTimeout',
  'RequestTimeoutException',
  'ModelTimeoutException',
  'AbortError',
]);
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNABORTED']);

/** An SDK failure as `{status, errorCode}`. The code is the AWS error name, never the message. */
export function classifyFailure(error: unknown): {
  status: 'error' | 'timeout';
  errorCode: string;
} {
  const e = (error ?? {}) as { name?: unknown; code?: unknown };
  const name = typeof e.name === 'string' && e.name ? e.name : 'Error';
  const code = typeof e.code === 'string' ? e.code : null;
  const timedOut = TIMEOUT_NAMES.has(name) || (code !== null && TIMEOUT_CODES.has(code));
  return { status: timedOut ? 'timeout' : 'error', errorCode: (code ?? name).slice(0, 60) };
}

/** Where rows go. Replaceable so a test can make the write fail. */
export type UsageSink = (row: NewAiUsageRow) => Promise<unknown>;

const dbSink: UsageSink = (row) => db.insert(ai_usage).values(row);

let sink: UsageSink = dbSink;
export function setUsageSink(next: UsageSink | null): void {
  sink = next ?? dbSink;
}

/**
 * Write one usage row. Metering must never fail or slow a request: the write
 * is not awaited by callers that use `recordUsage`, and a failure is logged and
 * swallowed. The log message is stable because an alert watches it.
 */
async function write(row: NewAiUsageRow): Promise<void> {
  try {
    await sink(row);
  } catch (error) {
    logger.error(
      {
        error,
        errorName: (error as Error)?.name,
        kind: row.kind,
        purpose: row.purpose,
        documentId: row.document_id ?? null,
        profileId: row.profile_id ?? null,
      },
      'usage metering write failed',
    );
  }
}

export interface ModelUsageInput extends UsageContext {
  purpose: UsagePurpose;
  modelId: string;
  promptVersion?: string | null;
  inputTokens: number;
  outputTokens: number;
  status: UsageStatus;
  errorCode?: string | null;
  durationMs: number;
}

/** Record one model call. Returns when the write settles; never throws. */
export function recordModelUsage(input: ModelUsageInput): Promise<void> {
  try {
    const cost =
      input.status === 'ok'
        ? modelCostUsd(input.modelId, input.inputTokens, input.outputTokens)
        : null;
    if (input.status === 'ok' && cost === null) {
      logger.warn({ modelId: input.modelId }, 'usage metering: no price for model, cost left null');
    }
    return write({
      kind: 'model',
      provider: 'bedrock',
      purpose: input.purpose,
      profile_id: input.profileId ?? null,
      document_id: input.documentId ?? null,
      actor_auth_id: input.actorAuthId ?? null,
      model_id: input.modelId,
      prompt_version: input.promptVersion ?? null,
      input_tokens: input.inputTokens,
      output_tokens: input.outputTokens,
      cost_usd: cost === null ? null : cost.toFixed(6),
      status: input.status,
      error_code: input.status === 'ok' ? null : (input.errorCode ?? 'unknown'),
      duration_ms: Math.max(0, Math.round(input.durationMs)),
    });
  } catch (error) {
    logger.error({ error, purpose: input.purpose }, 'usage metering write failed');
    return Promise.resolve();
  }
}

/** Which OCR served the pages. 'fake' is the local stand-in: it is recorded, never priced. */
export type OcrUsageProvider = 'textract' | 'fake';

export interface TextractUsageInput extends UsageContext {
  /** The OCR provider that read the pages (`OcrProvider.name`). Required: no silent default. */
  provider: OcrUsageProvider;
  pages: number;
  status: UsageStatus;
  errorCode?: string | null;
  durationMs: number;
}

/**
 * Record OCR pages sent. A count of zero or less is not a row (the table forbids it).
 * Fake pages are written with provider 'fake' and cost 0, so they can never look like AWS spend.
 */
export function recordTextractUsage(input: TextractUsageInput): Promise<void> {
  if (!Number.isInteger(input.pages) || input.pages <= 0) return Promise.resolve();
  try {
    return write({
      kind: 'textract',
      provider: input.provider,
      purpose: 'report_ocr',
      profile_id: input.profileId ?? null,
      document_id: input.documentId ?? null,
      actor_auth_id: input.actorAuthId ?? null,
      pages: input.pages,
      // A page that failed was not analysed, so it is not billed.
      cost_usd: (input.status === 'ok' && input.provider === 'textract'
        ? textractCostUsd(input.pages)
        : 0
      ).toFixed(6),
      status: input.status,
      error_code: input.status === 'ok' ? null : (input.errorCode ?? 'unknown'),
      duration_ms: Math.max(0, Math.round(input.durationMs)),
    });
  } catch (error) {
    logger.error({ error, purpose: 'report_ocr' }, 'usage metering write failed');
    return Promise.resolve();
  }
}
