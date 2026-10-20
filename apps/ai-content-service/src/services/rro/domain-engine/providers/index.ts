import { config } from '../../../../config/index.js';
import { BedrockDomainProvider } from './bedrock-provider.js';
import { RulesDomainProvider } from './rules-provider.js';
import type { DomainAssessmentProvider, DomainProviderName } from './types.js';

export { BedrockDomainProvider } from './bedrock-provider.js';
export { RulesDomainProvider } from './rules-provider.js';
export { PROMPT_VERSION } from './domain-assessment-prompt.js';
export * from './types.js';

/**
 * The provider for a setting. The one place that maps `RRO_AI_PROVIDER` to an
 * implementation, mirroring the legacy classifier: `bedrock` only when it is configured.
 */
export function selectDomainProvider(
  name: DomainProviderName = config.RRO_AI_PROVIDER,
): DomainAssessmentProvider {
  return name === 'bedrock' ? new BedrockDomainProvider() : new RulesDomainProvider();
}
