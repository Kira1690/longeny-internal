import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { AppError, ServiceUnavailableError } from '@longeny/errors';
import { createLogger } from '@longeny/utils';
import { type ReadingExtractionOutput, readingExtractionOutputSchema } from '@longeny/validators';
import { explicitAwsCredentials, hasExplicitAwsKeys } from '../../config/aws.js';
import { config } from '../../config/index.js';
import { type UsageContext, classifyFailure, recordModelUsage } from '../usage/recorder.js';
import {
  EXTRACTION_PROMPT_VERSION,
  buildSystemPrompt,
  buildUserPrompt,
} from './extraction-prompt.js';
import type { MarkerDictionary, ReportPageInput } from './types.js';

const logger = createLogger('biomarker-extraction-model');

export interface ExtractionUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface ModelExtraction {
  output: ReadingExtractionOutput;
  modelId: string;
  promptVersion: string;
  usage: ExtractionUsage;
}

/**
 * Reads values out of report pages when the parser could not. Proposes only:
 * everything it returns passes the same checks as the parser's output.
 */
export interface ExtractionModel {
  extract(
    pages: ReportPageInput[],
    dictionary: MarkerDictionary,
    usage?: UsageContext,
  ): Promise<ModelExtraction>;
}

/** Pages per model call. Smaller calls fail small and keep the reply well under the token limit. */
const PAGES_PER_CALL = 4;
const MAX_TOKENS = 8000;

/**
 * Pull the JSON object out of a model reply. Recovering the object from a code
 * fence or a stray sentence is fair; repairing its contents is not.
 */
export function parseJsonObject(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = (fenced?.[1] ?? text).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) {
    throw new AppError('Model reply contained no JSON object', 502, 'AI_INVALID_RESPONSE');
  }
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    throw new AppError('Model reply was not valid JSON', 502, 'AI_INVALID_RESPONSE');
  }
}

/**
 * The extraction model, on Bedrock. No mock fallback: a fabricated lab value that a clinician
 * sees as a real one is the worst failure this feature can produce. When the
 * model cannot be reached the caller gets a 503 and nothing is written.
 */
export class BedrockExtractionModel implements ExtractionModel {
  readonly modelId = config.BEDROCK_MODEL_ID_EXTRACTION;
  private client: BedrockRuntimeClient | null = null;

  private getClient(): BedrockRuntimeClient {
    if (!this.client) {
      // See config/aws.ts: a placeholder key would override the instance role.
      this.client = new BedrockRuntimeClient({
        region: config.AWS_BEDROCK_REGION,
        ...explicitAwsCredentials(),
      });
      logger.info(
        {
          region: config.AWS_BEDROCK_REGION,
          modelId: this.modelId,
          explicitKeys: hasExplicitAwsKeys(),
        },
        'Bedrock extraction client created',
      );
    }
    return this.client;
  }

  async extract(
    pages: ReportPageInput[],
    dictionary: MarkerDictionary,
    context: UsageContext = {},
  ): Promise<ModelExtraction> {
    const system = buildSystemPrompt(dictionary);
    const merged: ReadingExtractionOutput = {
      contract: 'extract-v1',
      readings: [],
      unmapped: [],
      unreadable: [],
    };
    const usage: ExtractionUsage = { inputTokens: 0, outputTokens: 0 };

    for (let i = 0; i < pages.length; i += PAGES_PER_CALL) {
      const chunk = pages.slice(i, i + PAGES_PER_CALL);
      const { text, usage: u } = await this.invoke(system, buildUserPrompt(chunk), context);
      usage.inputTokens += u.inputTokens;
      usage.outputTokens += u.outputTokens;

      const parsed = readingExtractionOutputSchema.safeParse(parseJsonObject(text));
      if (!parsed.success) {
        logger.warn(
          { issues: parsed.error.issues.slice(0, 3) },
          'Extraction reply failed the contract',
        );
        throw new AppError(
          'Model reply did not match the extraction contract',
          502,
          'AI_INVALID_RESPONSE',
        );
      }
      merged.readings.push(...parsed.data.readings);
      merged.unmapped.push(...parsed.data.unmapped);
      merged.unreadable.push(...parsed.data.unreadable);
    }

    return {
      output: merged,
      modelId: this.modelId,
      promptVersion: EXTRACTION_PROMPT_VERSION,
      usage,
    };
  }

  /** One model call. Temperature 0: the same page should read the same way twice. */
  private async invoke(
    system: string,
    user: string,
    context: UsageContext,
  ): Promise<{ text: string; usage: ExtractionUsage }> {
    const body = JSON.stringify({
      anthropic_version: 'bedrock-2023-05-31',
      max_tokens: MAX_TOKENS,
      temperature: 0,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
    });

    const started = Date.now();
    const meter = (
      inputTokens: number,
      outputTokens: number,
      failure?: { status: 'error' | 'timeout'; errorCode: string },
    ) =>
      recordModelUsage({
        ...context,
        purpose: 'report_extraction',
        modelId: this.modelId,
        promptVersion: EXTRACTION_PROMPT_VERSION,
        inputTokens,
        outputTokens,
        status: failure?.status ?? 'ok',
        errorCode: failure?.errorCode ?? null,
        durationMs: Date.now() - started,
      });

    try {
      const response = await this.getClient().send(
        new InvokeModelCommand({
          modelId: this.modelId,
          contentType: 'application/json',
          accept: 'application/json',
          body: new TextEncoder().encode(body),
        }),
      );
      const parsed = JSON.parse(new TextDecoder().decode(response.body)) as {
        content?: { type: string; text?: string }[];
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      const usage = {
        inputTokens: parsed.usage?.input_tokens ?? 0,
        outputTokens: parsed.usage?.output_tokens ?? 0,
      };
      // The call was made and billed even if the reply is unusable.
      await meter(usage.inputTokens, usage.outputTokens);
      const text = parsed.content?.find((part) => part.type === 'text')?.text ?? '';
      if (!text) throw new AppError('Model returned no text', 502, 'AI_INVALID_RESPONSE');
      return { text, usage };
    } catch (error) {
      if (error instanceof AppError) throw error;
      await meter(0, 0, classifyFailure(error));
      logger.error({ error, modelId: this.modelId }, 'Bedrock extraction invocation failed');
      throw new ServiceUnavailableError('bedrock');
    }
  }
}

// ── Fake, for tests ─────────────────────────────────────────────────────────

export interface FakeExtractionModel extends ExtractionModel {
  /** Every call's page numbers, in order. */
  readonly calls: number[][];
}

/**
 * Deterministic stand-in: `answer` decides what the "model" returns for the
 * pages it is given. Records which pages it was asked about, so "only failed
 * pages are sent" is checked, not assumed. Throws `failWith` when set.
 */
export function createFakeExtractionModel(opts: {
  answer?: (pages: ReportPageInput[]) => ReadingExtractionOutput;
  failWith?: Error;
}): FakeExtractionModel {
  const calls: number[][] = [];
  return {
    calls,
    async extract(pages) {
      calls.push(pages.map((p) => p.pageNumber));
      if (opts.failWith) throw opts.failWith;
      const output = opts.answer?.(pages) ?? {
        contract: 'extract-v1' as const,
        readings: [],
        unmapped: [],
        unreadable: [],
      };
      return {
        output,
        modelId: 'fake.extraction-model',
        promptVersion: EXTRACTION_PROMPT_VERSION,
        usage: { inputTokens: 100 * pages.length, outputTokens: 10 },
      };
    },
  };
}
