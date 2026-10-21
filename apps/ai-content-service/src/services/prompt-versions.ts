import { EXTRACTION_PROMPT_VERSION } from './biomarkers/extraction-prompt.js';
import { DRAFT_PROMPT_VERSION } from './care-plan-draft/prompt.js';
import { RULES_PROMPT_VERSION } from './care-plan-draft/rules-generator.js';
/**
 * The ONE list of every prompt version in use (P-W12-1).
 *
 * Each version constant stays next to the prompt text it labels (so a person editing the prompt
 * sees it); this module imports them all so there is one place to read what runs. Providers and
 * stored rows (`ai_usage.prompt_version`, `*.prompt_version`) use the owner constants, and
 * test/prompt-versions.test.ts asserts the providers report exactly these values and that no
 * prompt text changes without a version bump (hash snapshot test/fixtures/prompt-hashes.json).
 *
 * Kinds: `model` = a text sent to a model (hashed in the snapshot); `rules` = the deterministic
 * baseline's label, which has no prompt (not hashed); `agent` = wording this repo owns that the Python
 * agent (Aria, bravelabs-agent) must also carry or that replaces its output (hashed like `model`; the
 * agent's own prompt file is outside this repo and is not hashed here, G228).
 */
import { ARIA_EMERGENCY_VERSION } from './onboarding-emergency.js';
import { NARRATIVE_PROMPT_VERSION } from './outcome-narrative/prompt.js';
import { RULES_NARRATIVE_PROMPT_VERSION } from './outcome-narrative/rules-generator.js';
import { REPORT_SECTIONS_PROMPT_VERSION } from './report-sections/prompt.js';
import { RULES_SECTIONS_PROMPT_VERSION } from './report-sections/rules-writer.js';
import { PROMPT_VERSION as DOMAIN_ASSESS_PROMPT_VERSION } from './rro/domain-engine/providers/domain-assessment-prompt.js';
import { RULES_VERSION_V2 } from './rro/domain-engine/rules/rro-evidence-rules.v2.js';
import { RRO_PROMPT_VERSION } from './rro/prompts.js';

export type PromptKind = 'model' | 'rules' | 'agent';

export interface PromptRegistration {
  /** Stable key: the prompt family. */
  readonly key: string;
  readonly kind: PromptKind;
  readonly version: string;
  /** Where the text (or label) lives. */
  readonly owner: string;
}

export const PROMPT_REGISTRY: readonly PromptRegistration[] = [
  {
    key: 'domain-assess',
    kind: 'model',
    version: DOMAIN_ASSESS_PROMPT_VERSION,
    owner:
      'rro/domain-engine/providers/domain-assessment-prompt.ts (+ domain-assessment-retry.ts follow-up)',
  },
  {
    key: 'extract',
    kind: 'model',
    version: EXTRACTION_PROMPT_VERSION,
    owner: 'biomarkers/extraction-prompt.ts',
  },
  {
    key: 'sections',
    kind: 'model',
    version: REPORT_SECTIONS_PROMPT_VERSION,
    owner: 'report-sections/prompt.ts',
  },
  {
    key: 'care-plan-draft',
    kind: 'model',
    version: DRAFT_PROMPT_VERSION,
    owner: 'care-plan-draft/prompt.ts',
  },
  {
    key: 'outcome-narrative',
    kind: 'model',
    version: NARRATIVE_PROMPT_VERSION,
    owner: 'outcome-narrative/prompt.ts',
  },
  {
    key: 'rro-classifier-summary',
    kind: 'model',
    version: RRO_PROMPT_VERSION,
    owner: 'rro/prompts.ts (classifier + pre-consult summary, with the guardrail wording)',
  },
  {
    key: 'aria-emergency',
    kind: 'agent',
    version: ARIA_EMERGENCY_VERSION,
    owner:
      'onboarding-emergency.ts (cue list, fixed replies, the instruction Aria carries); runs in code before the agent',
  },
  {
    key: 'sections-rules',
    kind: 'rules',
    version: RULES_SECTIONS_PROMPT_VERSION,
    owner: 'report-sections/rules-writer.ts',
  },
  {
    key: 'care-plan-rules',
    kind: 'rules',
    version: RULES_PROMPT_VERSION,
    owner: 'care-plan-draft/rules-generator.ts',
  },
  {
    key: 'outcome-narrative-rules',
    kind: 'rules',
    version: RULES_NARRATIVE_PROMPT_VERSION,
    owner: 'outcome-narrative/rules-generator.ts',
  },
  {
    key: 'domain-rules',
    kind: 'rules',
    version: RULES_VERSION_V2,
    owner: 'rro/domain-engine/rules/rro-evidence-rules.v2.ts',
  },
];

/** Version of a registered prompt family; throws on an unknown key so a typo cannot pass. */
export function promptVersionOf(key: string): string {
  const found = PROMPT_REGISTRY.find((p) => p.key === key);
  if (!found) throw new Error(`unknown prompt key: ${key}`);
  return found.version;
}
