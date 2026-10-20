import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { createLogger } from '@longeny/utils';
import { explicitAwsCredentials, hasExplicitAwsKeys } from '../../config/aws.js';
import { config as appConfig } from '../../config/index.js';
import { type UsageContext, classifyFailure, recordModelUsage } from '../usage/recorder.js';
import { parseDraftReply } from './parser.js';
import { DRAFT_PROMPT_VERSION, DRAFT_SYSTEM_PROMPT, buildDraftUserPrompt } from './prompt.js';
import type { DraftGenerated, DraftGenerator, DraftInput, DraftRefusal } from './types.js';

const logger = createLogger('care-plan-draft-bedrock');

export const DRAFT_MAX_OUTPUT_TOKENS = 3000;
const CALL_TIMEOUT_MS = 90_000;

/** The one SDK method used, so a test can sit at the SDK boundary without AWS. */
export interface DraftModelClient {
  send(
    command: InvokeModelCommand,
    options?: { abortSignal?: AbortSignal },
  ): Promise<{ body: Uint8Array }>;
}

interface Options {
  modelId?: string;
  client?: DraftModelClient;
  timeoutMs?: number;
}

/**
 * The model drafting a care plan (Sonnet, the RRO model). It writes the same items array the
 * deterministic drafter does, held to the same validator, and nothing it returns is repaired.
 * Anything unusable comes back as a refusal and the service drafts with the rules instead.
 * There is NO mock fallback here: invented plan content, stored as a draft the lead might
 * approve, is the failure this feature must not have.
 *
 * Temperature 0. The client is created on the first call, so constructing the generator
 * costs nothing and touches no AWS.
 */
export class BedrockDraftGenerator implements DraftGenerator {
  readonly name = 'bedrock' as const;
  readonly modelId: string;
  readonly promptVersion = DRAFT_PROMPT_VERSION;

  private client: DraftModelClient | null;
  private readonly timeoutMs: number;

  constructor(options: Options = {}) {
    this.modelId = options.modelId ?? appConfig.BEDROCK_MODEL_ID_RRO;
    this.client = options.client ?? null;
    this.timeoutMs = options.timeoutMs ?? CALL_TIMEOUT_MS;
  }

  private getClient(): DraftModelClient {
    if (!this.client) {
      this.client = new BedrockRuntimeClient({
        region: appConfig.AWS_BEDROCK_REGION,
        ...explicitAwsCredentials(),
      }) as unknown as DraftModelClient;
      logger.info(
        {
          region: appConfig.AWS_BEDROCK_REGION,
          modelId: this.modelId,
          explicitKeys: hasExplicitAwsKeys(),
        },
        'Bedrock care-plan-draft client created',
      );
    }
    return this.client;
  }

  async generate(
    input: DraftInput,
    usage: UsageContext = {},
  ): Promise<DraftGenerated | DraftRefusal> {
    const body = JSON.stringify({
      anthropic_version: 'bedrock-2023-05-31',
      max_tokens: DRAFT_MAX_OUTPUT_TOKENS,
      temperature: 0,
      system: DRAFT_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: [{ type: 'text', text: buildDraftUserPrompt(input) }] }],
    });

    const started = Date.now();
    const meter = (
      inputTokens: number,
      outputTokens: number,
      failure?: { status: 'error' | 'timeout'; errorCode: string },
    ) =>
      recordModelUsage({
        ...usage,
        purpose: 'care_plan_draft',
        modelId: this.modelId,
        promptVersion: DRAFT_PROMPT_VERSION,
        inputTokens,
        outputTokens,
        status: failure?.status ?? 'ok',
        errorCode: failure?.errorCode ?? null,
        durationMs: Date.now() - started,
      });

    let reply: {
      content?: { type: string; text?: string }[];
      stop_reason?: string;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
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
      logger.error({ error, modelId: this.modelId }, 'Bedrock care plan draft failed');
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

    if (reply.stop_reason === 'refusal') {
      return { refused: true, reason: 'model_refused', detail: 'the model declined to answer' };
    }
    if (reply.stop_reason === 'max_tokens') {
      return {
        refused: true,
        reason: 'malformed_output',
        detail: `reply cut off at ${DRAFT_MAX_OUTPUT_TOKENS} output tokens`,
      };
    }
    const text = reply.content?.find((part) => part.type === 'text')?.text ?? '';
    if (!text)
      return { refused: true, reason: 'malformed_output', detail: 'the model returned no text' };

    const parsed = parseDraftReply(text);
    if (!parsed.ok) return { refused: true, reason: parsed.reason, detail: parsed.detail };
    return {
      refused: false,
      title: parsed.title,
      summary: parsed.summary,
      items: parsed.items,
      tokens,
    };
  }
}
