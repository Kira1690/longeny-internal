import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import type { DomainEvidenceInput, RroDomainConfigV1 } from '@longeny/types';
import { createLogger } from '@longeny/utils';
import { explicitAwsCredentials, hasExplicitAwsKeys } from '../../../../config/aws.js';
import { config as appConfig } from '../../../../config/index.js';
import { type UsageContext, classifyFailure, recordModelUsage } from '../../../usage/recorder.js';
import { parseDomainAssessment } from './domain-assessment-parser.js';
import {
  PROMPT_VERSION,
  buildSystemPrompt,
  buildUserPrompt,
  hasNoEvidence,
} from './domain-assessment-prompt.js';
import { buildRetryMessage, decideRetry } from './domain-assessment-retry.js';
import type {
  AssessOptions,
  DomainAssessed,
  DomainAssessmentProvider,
  DomainAssessmentRefusal,
  DomainAssessmentResult,
} from './types.js';

const logger = createLogger('rro-domain-bedrock');

/** Eight domains with a basis each: room for a full answer so a long one is never cut off. */
export const DOMAIN_MAX_OUTPUT_TOKENS = 4096;
const CALL_TIMEOUT_MS = 90_000;

interface Options {
  modelId?: string;
  timeoutMs?: number;
}

/** The decoded body of a Bedrock InvokeModel reply (Anthropic messages format). */
export interface DomainModelReply {
  content?: { type: string; text?: string }[];
  stop_reason?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
}

/** The InvokeModel request body for one assessment. Pure; temperature 0 so the same evidence assesses the same way twice. */
export function buildDomainRequestBody(
  evidence: DomainEvidenceInput,
  config: RroDomainConfigV1,
  options: AssessOptions = {},
  /** The retry's follow-up (see domain-assessment-retry.ts); absent on the first call. */
  correction?: string,
) {
  const prompt = buildUserPrompt(evidence, config, { markerName: options.markerName });
  return {
    anthropic_version: 'bedrock-2023-05-31',
    max_tokens: DOMAIN_MAX_OUTPUT_TOKENS,
    temperature: 0,
    system: buildSystemPrompt(config),
    messages: [
      {
        role: 'user',
        // One user turn, two blocks on a retry: the first reply is never sent back.
        content: [
          { type: 'text', text: prompt },
          ...(correction === undefined ? [] : [{ type: 'text', text: correction }]),
        ],
      },
    ],
  };
}

/**
 * What a decoded model reply means: an assessment or a refusal (the caller uses the engine).
 * Pure (no client, no I/O) so every branch is testable over recorded reply text.
 */
export function interpretDomainReply(
  reply: DomainModelReply,
  evidence: DomainEvidenceInput,
  config: RroDomainConfigV1,
): Omit<DomainAssessed, 'tokens'> | DomainAssessmentRefusal {
  if (reply.stop_reason === 'refusal') {
    return { refused: true, reason: 'model_refused', detail: 'the model declined to answer' };
  }
  const replyText = reply.content?.find((part) => part.type === 'text')?.text ?? '';
  if (reply.stop_reason === 'max_tokens') {
    return {
      refused: true,
      reason: 'malformed_output',
      detail: `reply cut off at ${DOMAIN_MAX_OUTPUT_TOKENS} output tokens`,
    };
  }
  if (!replyText) {
    return { refused: true, reason: 'malformed_output', detail: 'the model returned no text' };
  }

  const parsed = parseDomainAssessment(replyText, evidence, config);
  if (!parsed.ok) return { refused: true, reason: parsed.reason, detail: parsed.detail };
  if (!parsed.diagnostics.gatingConsistent) {
    logger.warn(
      { violations: parsed.diagnostics.gatingViolations },
      'model overall status does not follow the gating rule on its own scores',
    );
  }
  return {
    refused: false,
    classification: parsed.classification,
    diagnostics: parsed.diagnostics,
  };
}

/**
 * The model assessing the raw evidence (P-W11-3).
 *
 * It is shown the evidence and the framework, never the engine's output, and nothing it
 * returns is repaired or relabelled. Anything unusable comes back as a refusal and the
 * caller uses the engine instead: this provider never invents a result of its own, and it
 * writes nothing but usage rows.
 *
 * Temperature is 0: the same evidence should assess the same way twice. The client is
 * created on the first call, so constructing the provider costs nothing and touches no AWS.
 */
export class BedrockDomainProvider implements DomainAssessmentProvider {
  readonly name = 'bedrock' as const;
  readonly modelId: string;
  readonly promptVersion = PROMPT_VERSION;

  private client: BedrockRuntimeClient | null = null;
  private readonly timeoutMs: number;

  constructor(options: Options = {}) {
    this.modelId = options.modelId ?? appConfig.BEDROCK_MODEL_ID_RRO;
    this.timeoutMs = options.timeoutMs ?? CALL_TIMEOUT_MS;
  }

  private getClient(): BedrockRuntimeClient {
    if (!this.client) {
      // See config/aws.ts: a placeholder key would override the instance role.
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
        'Bedrock domain-assessment client created',
      );
    }
    return this.client;
  }

  async assess(
    evidence: DomainEvidenceInput,
    config: RroDomainConfigV1,
    usage: UsageContext = {},
    options: AssessOptions = {},
  ): Promise<DomainAssessmentResult> {
    // Nothing to assess: calling the model would be paid noise.
    if (hasNoEvidence(evidence)) {
      return {
        refused: true,
        reason: 'no_evidence',
        detail: 'no evidence to assess; model not called',
      };
    }

    const first = await this.attempt(evidence, config, usage, options);
    const decision = decideRetry(first.verdict);
    if (!decision.retry) return withAttempts(first, 1);

    logger.warn(
      { modelId: this.modelId },
      'domain assessment broke the overall-state contract; retrying once',
    );
    const second = await this.attempt(
      evidence,
      config,
      usage,
      options,
      buildRetryMessage(decision.violation),
    );
    // Tokens of both calls were billed; the result reports their sum.
    const tokens =
      first.tokens && second.tokens
        ? {
            input: first.tokens.input + second.tokens.input,
            output: first.tokens.output + second.tokens.output,
          }
        : (second.tokens ?? first.tokens);
    return withAttempts({ ...second, tokens }, 2);
  }

  /** One metered model call and what its reply means. A failed retry is final: no third call. */
  private async attempt(
    evidence: DomainEvidenceInput,
    config: RroDomainConfigV1,
    usage: UsageContext,
    options: AssessOptions,
    correction?: string,
  ): Promise<Attempt> {
    const body = JSON.stringify(buildDomainRequestBody(evidence, config, options, correction));
    const started = Date.now();
    const meter = (
      inputTokens: number,
      outputTokens: number,
      failure?: { status: 'error' | 'timeout'; errorCode: string },
    ) =>
      recordModelUsage({
        ...usage,
        purpose: 'rro_domain_assessment',
        modelId: this.modelId,
        promptVersion: PROMPT_VERSION,
        inputTokens,
        outputTokens,
        status: failure?.status ?? 'ok',
        errorCode: failure?.errorCode ?? null,
        durationMs: Date.now() - started,
      });

    let reply: DomainModelReply;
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
      logger.error({ error, modelId: this.modelId }, 'Bedrock domain assessment failed');
      return {
        verdict: {
          refused: true,
          reason: 'model_unreachable',
          detail: `model call failed: ${failure.errorCode}`,
        },
        tokens: null,
      };
    }

    // The call succeeded and was billed, whatever the answer turns out to be.
    const tokens = {
      input: reply.usage?.input_tokens ?? 0,
      output: reply.usage?.output_tokens ?? 0,
    };
    await meter(tokens.input, tokens.output);

    return { verdict: interpretDomainReply(reply, evidence, config), tokens };
  }
}

/** What one call produced: its interpreted reply and the tokens it billed (null when the call failed). */
interface Attempt {
  verdict: Omit<DomainAssessed, 'tokens'> | DomainAssessmentRefusal;
  tokens: { input: number; output: number } | null;
}

function withAttempts(a: Attempt, attempts: number): DomainAssessmentResult {
  return a.verdict.refused
    ? { ...a.verdict, attempts }
    : { ...a.verdict, tokens: a.tokens, attempts };
}
