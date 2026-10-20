import { config } from '../../config/index.js';
import { BedrockDraftGenerator } from './bedrock-generator.js';
import { RulesDraftGenerator } from './rules-generator.js';
import type { DraftGenerator, DraftProviderName } from './types.js';

export { BedrockDraftGenerator } from './bedrock-generator.js';
export { RulesDraftGenerator } from './rules-generator.js';
export { DRAFT_PROMPT_VERSION } from './prompt.js';
export * from './types.js';

/** The one place that maps `RRO_AI_PROVIDER` to a drafter, like the other RRO providers. */
export function selectDraftGenerator(
  name: DraftProviderName = config.RRO_AI_PROVIDER,
): DraftGenerator {
  return name === 'bedrock' ? new BedrockDraftGenerator() : new RulesDraftGenerator();
}
