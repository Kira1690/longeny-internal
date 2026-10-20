import { config } from '../../config/index.js';
import { BedrockNarrativeGenerator } from './bedrock-generator.js';
import { RulesNarrativeGenerator } from './rules-generator.js';
import type { NarrativeGenerator, NarrativeProviderName } from './types.js';

export { BedrockNarrativeGenerator } from './bedrock-generator.js';
export { RulesNarrativeGenerator } from './rules-generator.js';
export { NARRATIVE_PROMPT_VERSION } from './prompt.js';
export * from './types.js';

/** The one place that maps `RRO_AI_PROVIDER` to a narrative writer, like the other RRO providers. */
export function selectNarrativeGenerator(
  name: NarrativeProviderName = config.RRO_AI_PROVIDER,
): NarrativeGenerator {
  return name === 'bedrock' ? new BedrockNarrativeGenerator() : new RulesNarrativeGenerator();
}
