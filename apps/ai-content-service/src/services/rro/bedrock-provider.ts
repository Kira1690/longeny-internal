import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { AppError, ServiceUnavailableError } from '@longeny/errors';
import { createLogger } from '@longeny/utils';
import { RRO_CONTRACT_VERSION, hasNarrative } from '@longeny/validators';
import type {
  RroClassifierInput,
  RroClassifierOutput,
  RroRefusal,
  RroSummaryInput,
  RroSummaryOutput,
} from '@longeny/validators';
import { explicitAwsCredentials, hasExplicitAwsKeys } from '../../config/aws.js';
import { config } from '../../config/index.js';
import { type UsageContext, classifyFailure, recordModelUsage } from '../usage/recorder.js';
import { screenIntake } from './guardrails.js';
import {
  CLASSIFIER_SYSTEM_PROMPT,
  SUMMARY_SYSTEM_PROMPT,
  buildClassifierPrompt,
  buildSummaryPrompt,
} from './prompts.js';
import type { RroAiProvider } from './provider.js';

const logger = createLogger('rro-bedrock');

function noNarrativeRefusal(): RroRefusal {
  return {
    contractVersion: RRO_CONTRACT_VERSION,
    refused: true,
    reason: 'insufficient_data',
    detail: 'The intake records no symptoms, goals or conditions. There is nothing to classify.',
  };
}

/**
 * The model behind the RRO endpoints.
 *
 * Unlike `BedrockService`, this provider has **no mock fallback**. That service
 * answers a failed Bedrock call with a fabricated response and a warning line,
 * which is tolerable for a content recommendation and unacceptable here: a made
 * up care-pathway classification, stored and shown to a clinician as a real one,
 * is the worst failure this system can produce. When the model cannot be
 * reached, the endpoint returns 503 and nothing is written.
 *
 * The raw text is returned to the caller, which parses it against the shared
 * contract. Parsing lives there, not here, so both providers are held to the
 * same schema.
 */
export class RroBedrockProvider implements RroAiProvider {
  readonly name = 'bedrock' as const;
  readonly modelId = config.BEDROCK_MODEL_ID_RRO;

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
        'Bedrock RRO client created',
      );
    }
    return this.client;
  }

  async classify(
    rawInput: RroClassifierInput,
    usage: UsageContext = {},
  ): Promise<RroClassifierOutput | RroRefusal> {
    // Input guardrail, before any paid call: out-of-scope or instruction-like text is dropped
    // from the prompt, and an intake with nothing in scope left is refused without a call.
    const screen = screenIntake(rawInput.intake);
    if (screen.quarantined.length > 0) {
      logger.warn(
        { profileId: rawInput.profileId, categories: screen.quarantined.map((q) => q.category) },
        'Intake text quarantined by the input guardrail',
      );
    }
    if (screen.refusal) return screen.refusal;
    const input = { ...rawInput, intake: screen.intake };
    // A functional-only intake is storable, but the prompt carries no
    // functional data: calling the model on empty lists would be paid noise.
    if (!hasNarrative(input.intake)) return noNarrativeRefusal();
    const text = await this.invoke(
      CLASSIFIER_SYSTEM_PROMPT,
      buildClassifierPrompt(input),
      1200,
      'rro_classify',
      usage,
    );
    return parseJsonObject(text) as RroClassifierOutput | RroRefusal;
  }

  async summarise(
    rawInput: RroSummaryInput,
    usage: UsageContext = {},
  ): Promise<RroSummaryOutput | RroRefusal> {
    const screen = screenIntake(rawInput.intake);
    if (screen.quarantined.length > 0) {
      logger.warn(
        { profileId: rawInput.profileId, categories: screen.quarantined.map((q) => q.category) },
        'Intake text quarantined by the input guardrail',
      );
    }
    if (screen.refusal) return screen.refusal;
    const input = { ...rawInput, intake: screen.intake };
    if (!hasNarrative(input.intake)) return noNarrativeRefusal();
    const text = await this.invoke(
      SUMMARY_SYSTEM_PROMPT,
      buildSummaryPrompt(input),
      1600,
      'rro_summarise',
      usage,
    );
    return parseJsonObject(text) as RroSummaryOutput | RroRefusal;
  }

  /**
   * One Anthropic Messages call on Bedrock. Temperature is 0: the same intake
   * should classify the same way twice, and a clinical decision is not the place
   * for sampling variety.
   */
  private async invoke(
    system: string,
    user: string,
    maxTokens: number,
    purpose: 'rro_classify' | 'rro_summarise',
    context: UsageContext,
  ): Promise<string> {
    const body = JSON.stringify({
      anthropic_version: 'bedrock-2023-05-31',
      max_tokens: maxTokens,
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
        purpose,
        modelId: this.modelId,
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
      await meter(parsed.usage?.input_tokens ?? 0, parsed.usage?.output_tokens ?? 0);
      const text = parsed.content?.find((part) => part.type === 'text')?.text ?? '';
      if (!text) {
        throw new AppError('Model returned no text', 502, 'AI_INVALID_RESPONSE');
      }
      return text;
    } catch (error) {
      if (error instanceof AppError) throw error;
      await meter(0, 0, classifyFailure(error));
      logger.error({ error, modelId: this.modelId }, 'Bedrock RRO invocation failed');
      throw new ServiceUnavailableError('bedrock');
    }
  }
}

/**
 * Pull the JSON object out of a model reply.
 *
 * Models sometimes wrap JSON in a code fence or add a sentence around it even
 * when told not to. Recovering the object is fair; repairing its contents is
 * not — anything that does not parse is a 502, and the schema check that follows
 * decides whether the contents are acceptable.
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
