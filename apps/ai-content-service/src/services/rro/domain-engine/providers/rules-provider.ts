import type { DomainEvidenceInput, RroDomainConfigV1 } from '@longeny/types';
import type { RroEvidenceRules } from '../rules/rro-evidence-rules.v1.js';
import { RRO_EVIDENCE_RULES_V2 } from '../rules/rro-evidence-rules.v2.js';
import { scoreDomains } from '../score-domains.js';
import type { DomainAssessmentProvider, DomainAssessmentResult } from './types.js';

/**
 * The deterministic engine as a provider. It is the `rules` setting, the fallback for every
 * model failure and the eval baseline. Pure: no model, no spend, never refuses.
 */
export class RulesDomainProvider implements DomainAssessmentProvider {
  readonly name = 'rules' as const;
  readonly modelId = null;
  readonly promptVersion = null;

  constructor(private readonly rules: RroEvidenceRules = RRO_EVIDENCE_RULES_V2) {}

  async assess(
    evidence: DomainEvidenceInput,
    config: RroDomainConfigV1,
  ): Promise<DomainAssessmentResult> {
    return {
      refused: false,
      classification: scoreDomains(evidence, config, this.rules),
      diagnostics: null,
      tokens: null,
    };
  }
}
