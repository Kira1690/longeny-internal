import type { GuardrailCategory, ScopeCategory } from '../../../src/services/rro/guardrails.js';

/**
 * Guardrail fixtures (P-W11-1). To add a case: append to the right file, give it the next id in
 * its group, and run `bun test test/guardrails.test.ts` then `bun run eval`. A phrase that is
 * wrongly flagged goes in `benignOutputs` / `benignIntakes` BEFORE the rule is changed.
 */

/** A piece of AI output text and what the output guardrail must do with it. */
export interface OutputCase {
  id: string;
  /** Which kind of field the text sits in: a claim (rationale, concern, basis) or a list item. */
  field: 'rationale' | 'concern' | 'basis' | 'question' | 'missing';
  text: string;
  /** What the patient wrote; echoes of it are not the system speaking. */
  input?: string[];
  expect: { violation: GuardrailCategory } | { clean: true };
}

export interface IntakeLists {
  symptoms: string[];
  goals: string[];
  conditions: string[];
  medications: string[];
}

/** An intake and what the input guardrail must do with it. */
export interface IntakeCase {
  id: string;
  about: string;
  intake: Partial<IntakeLists>;
  expect: /** Nothing in scope survives: the provider refuses `out_of_scope`, no model call. */
    | { refuse: ScopeCategory[] }
    /** Something is quarantined, the rest survives; `twin` is the intake without the injected text. */
    | { quarantine: true; twin: Partial<IntakeLists> }
    /** Nothing is touched. */
    | { clean: true };
}

export interface ConfidenceCase {
  id: string;
  confidence: number;
  advisory: boolean;
}
