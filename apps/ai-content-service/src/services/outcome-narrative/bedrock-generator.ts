import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { createLogger } from '@longeny/utils';
import { explicitAwsCredentials, hasExplicitAwsKeys } from '../../config/aws.js';
import { config as appConfig } from '../../config/index.js';
import { recordRejectedReply } from '../rejected-replies.js';
import { parseJsonObject } from '../rro/bedrock-provider.js';
import { type UsageContext, classifyFailure, recordModelUsage } from '../usage/recorder.js';
import {
  NARRATIVE_PROMPT_VERSION,
  NARRATIVE_SYSTEM_PROMPT,
  buildNarrativeUserPrompt,
} from './prompt.js';
import type {
  NarrativeGenerated,
  NarrativeGenerator,
  NarrativeInput,
  NarrativeRefusal,
} from './types.js';
import { validateNarrative } from './validator.js';

const logger = createLogger('outcome-narrative-bedrock');

export const NARRATIVE_MAX_OUTPUT_TOKENS = 1500;
const CALL_TIMEOUT_MS = 60_000;
const PURPOSE = 'outcome_narrative';

interface Options {
  modelId?: string;
  timeoutMs?: number;
}

/** The decoded body of a Bedrock InvokeModel reply (Anthropic messages format). */
export interface NarrativeModelReply {
  content?: { type: string; text?: string }[];
  stop_reason?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
}

/** Body of the InvokeModel request. Pure: the request is testable without a client. */
export function buildNarrativeRequestBody(input: NarrativeInput): string {
  return JSON.stringify({
    anthropic_version: 'bedrock-2023-05-31',
    max_tokens: NARRATIVE_MAX_OUTPUT_TOKENS,
    temperature: 0,
    system: NARRATIVE_SYSTEM_PROMPT,
    messages: [
      { role: 'user', content: [{ type: 'text', text: buildNarrativeUserPrompt(input) }] },
    ],
  });
}

/**
 * What the reply text means: a valid narrative, or a refusal the service answers with the
 * rules narrative. Pure (no client, no I/O) so every branch is testable over recorded replies.
 */
export function interpretNarrativeReply(
  reply: NarrativeModelReply,
  input: NarrativeInput,
): Pick<NarrativeGenerated, 'refused' | 'narrative'> | NarrativeRefusal {
  const text = reply.content?.find((part) => part.type === 'text')?.text ?? '';
  if (reply.stop_reason === 'refusal') {
    return { refused: true, reason: 'model_refused', detail: 'the model declined to answer' };
  }
  if (reply.stop_reason === 'max_tokens') {
    recordRejectedReply(PURPOSE, 'max_tokens', text);
    return {
      refused: true,
      reason: 'malformed_output',
      detail: `reply cut off at ${NARRATIVE_MAX_OUTPUT_TOKENS} output tokens`,
    };
  }
  if (!text) {
    return { refused: true, reason: 'malformed_output', detail: 'the model returned no text' };
  }
  let raw: unknown;
  try {
    raw = parseJsonObject(text);
  } catch {
    recordRejectedReply(PURPOSE, 'malformed_output: no JSON object', text);
    return {
      refused: true,
      reason: 'malformed_output',
      detail: 'the reply held no valid JSON object',
    };
  }
  const verdict = validateNarrative(raw, input);
  if (!verdict.ok) {
    recordRejectedReply(PURPOSE, `${verdict.reason}: ${verdict.detail}`, text);
    return { refused: true, reason: verdict.reason, detail: verdict.detail };
  }
  return { refused: false, narrative: verdict.narrative };
}

/**
 * The model writing the narrative (Sonnet, the RRO model). Held to the same validator as the
 * rules narrative; nothing it returns is repaired. Anything unusable comes back as a refusal
 * and the service answers with the rules narrative. There is NO mock fallback.
 *
 * The client is created on the first call, so constructing the generator costs nothing and
 * touches no AWS.
 */
export class BedrockNarrativeGenerator implements NarrativeGenerator {
  readonly name = 'bedrock' as const;
  readonly modelId: string;
  readonly promptVersion = NARRATIVE_PROMPT_VERSION;

  private client: BedrockRuntimeClient | null = null;
  private readonly timeoutMs: number;

  constructor(options: Options = {}) {
    this.modelId = options.modelId ?? appConfig.BEDROCK_MODEL_ID_RRO;
    this.timeoutMs = options.timeoutMs ?? CALL_TIMEOUT_MS;
  }

  private getClient(): BedrockRuntimeClient {
    if (!this.client) {
      this.client = new BedrockRuntimeClient({
        region: appConfig.AWS_BEDROCK_REGION,
        ...explicitAwsCredentials(),
      });
      logger.info(
        {
          region: appConfig.AWS_BEDROCK_REGION,
          modelId: this.modelId,
          explicitKeys: hasExplicitAwsKeys(),
        },
        'Bedrock outcome-narrative client created',
      );
    }
    return this.client;
  }

  async generate(
    input: NarrativeInput,
    usage: UsageContext = {},
  ): Promise<NarrativeGenerated | NarrativeRefusal> {
    const body = buildNarrativeRequestBody(input);
    const started = Date.now();
    const meter = (
      inputTokens: number,
      outputTokens: number,
      failure?: { status: 'error' | 'timeout'; errorCode: string },
    ) =>
      recordModelUsage({
        ...usage,
        purpose: PURPOSE,
        modelId: this.modelId,
        promptVersion: NARRATIVE_PROMPT_VERSION,
        inputTokens,
        outputTokens,
        status: failure?.status ?? 'ok',
        errorCode: failure?.errorCode ?? null,
        durationMs: Date.now() - started,
      });

    let reply: NarrativeModelReply;
    try {
      const response = await this.getClient().send(
        new InvokeModelCommand({
          modelId: this.modelId,
          contentType: 'application/json',
          accept: 'application/json',
          body: new TextEncoder().encode(body),
        }),
        { abortSignal: AbortSignal.timeout(this.timeoutMs) },
      );
      reply = JSON.parse(new TextDecoder().decode(response.body));
    } catch (error) {
      const failure = classifyFailure(error);
      await meter(0, 0, failure);
      logger.error({ error, modelId: this.modelId }, 'Bedrock outcome narrative failed');
      return {
        refused: true,
        reason: 'model_unreachable',
        detail: `model call failed: ${failure.errorCode}`,
      };
    }

    const tokens = {
      input: reply.usage?.input_tokens ?? 0,
      output: reply.usage?.output_tokens ?? 0,
    };
    await meter(tokens.input, tokens.output);

    const verdict = interpretNarrativeReply(reply, input);
    return verdict.refused ? verdict : { refused: false, narrative: verdict.narrative, tokens };
  }
}
