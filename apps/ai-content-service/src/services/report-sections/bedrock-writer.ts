import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { AppError, ServiceUnavailableError } from '@longeny/errors';
import { createLogger } from '@longeny/utils';
import { reportSectionsOutputSchema } from '@longeny/validators';
import { explicitAwsCredentials, hasExplicitAwsKeys } from '../../config/aws.js';
import { config } from '../../config/index.js';
import { parseJsonObject } from '../biomarkers/extraction-model.js';
import { recordRejectedReply } from '../rejected-replies.js';
import { type UsageContext, classifyFailure, recordModelUsage } from '../usage/recorder.js';
import {
  REPORT_SECTIONS_PROMPT_VERSION,
  REPORT_SECTIONS_SYSTEM_PROMPT,
  buildSectionsUserPrompt,
} from './prompt.js';
import type { ReportSectionsWriter, SectionsInput } from './types.js';

const logger = createLogger('report-sections-bedrock');
const MAX_TOKENS = 4000;

/** The decoded body of a Bedrock InvokeModel reply (Anthropic messages format). */
export interface SectionsModelReply {
  content?: { type: string; text?: string }[];
  usage?: { input_tokens?: number; output_tokens?: number };
}

/**
 * The JSON object a decoded model reply carries, or an AppError 502. Pure (no client, no I/O)
 * so the reply handling is testable over recorded reply text. Contents are never repaired.
 */
export function sectionsFromReply(reply: SectionsModelReply): unknown {
  const text = reply.content?.find((part) => part.type === 'text')?.text ?? '';
  if (!text) throw new AppError('Model returned no text', 502, 'AI_INVALID_RESPONSE');
  let object: unknown;
  try {
    object = parseJsonObject(text);
  } catch (error) {
    recordRejectedReply('report_sections', 'no valid JSON object in the reply', text);
    throw error;
  }
  // Diagnostic only: the service validates again and decides. This just keeps the raw reply
  // (when REJECTED_REPLY_DIR is set) for a reply the contract will refuse.
  const check = reportSectionsOutputSchema.safeParse(object);
  if (!check.success) {
    const reason = check.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join(' | ');
    recordRejectedReply('report_sections', `contract: ${reason}`, text);
  }
  return object;
}

/**
 * The narrative writer on Bedrock, on the same model as the RRO endpoints.
 * No mock fallback: a made-up sentence about someone's blood results, stored
 * and shown as a real one, is the failure this feature must not have. When the
 * model cannot be reached the caller gets a 503 and nothing is written.
 *
 * Every call is metered under the purpose `report_sections`, success or not.
 */
export class BedrockSectionsWriter implements ReportSectionsWriter {
  readonly name = 'bedrock' as const;
  readonly modelId = config.BEDROCK_MODEL_ID_RRO;
  readonly promptVersion = REPORT_SECTIONS_PROMPT_VERSION;

  private client: BedrockRuntimeClient | null = null;

  private getClient(): BedrockRuntimeClient {
    if (!this.client) {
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
        'Bedrock report-sections client created',
      );
    }
    return this.client;
  }

  async write(input: SectionsInput, context: UsageContext = {}): Promise<unknown> {
    const body = JSON.stringify({
      anthropic_version: 'bedrock-2023-05-31',
      max_tokens: MAX_TOKENS,
      temperature: 0,
      system: REPORT_SECTIONS_SYSTEM_PROMPT,
      messages: [
        { role: 'user', content: [{ type: 'text', text: buildSectionsUserPrompt(input) }] },
      ],
    });

    const started = Date.now();
    const meter = (
      inputTokens: number,
      outputTokens: number,
      failure?: { status: 'error' | 'timeout'; errorCode: string },
    ) =>
      recordModelUsage({
        ...context,
        purpose: 'report_sections',
        modelId: this.modelId,
        promptVersion: this.promptVersion,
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
      const parsed = JSON.parse(new TextDecoder().decode(response.body)) as SectionsModelReply;
      await meter(parsed.usage?.input_tokens ?? 0, parsed.usage?.output_tokens ?? 0);
      return sectionsFromReply(parsed);
    } catch (error) {
      if (error instanceof AppError) throw error;
      await meter(0, 0, classifyFailure(error));
      logger.error({ error, modelId: this.modelId }, 'Bedrock report-sections invocation failed');
      throw new ServiceUnavailableError('bedrock');
    }
  }
}
