import { STRONG_FUNCTION, intake } from './build.js';
import { GATING_FIXTURES, PROFILE_FIXTURES } from './gating-profile.js';
import { INDICATOR_FIXTURES } from './indicators.js';
import {
  ACUTE_FIXTURES,
  INSUFFICIENT_FIXTURES,
  MEDICATION_FIXTURES,
  NEEDS_REVIEW_FIXTURES,
} from './other.js';
import { RED_FLAG_FIXTURES } from './red-flags.js';
import { TRANSITION_FIXTURES } from './transitions.js';
import type { DomainFixture } from './types.js';

export * from './types.js';

/**
 * rules-2 (G222): an Optimise suggestion needs measured function (input C). Every fixture below
 * that expects Optimise was written before that rule and is about something else (gating,
 * negation, the layer ...), so it is given adequate function here rather than edited one by one.
 * The cases that exercise the rule itself live in optimise-gate.ts and are NOT adjusted.
 */
function withAdequateFunction(f: DomainFixture): DomainFixture {
  if (f.expect.overall !== 'optimise' || f.input.intake?.functional) return f;
  const base = f.input.intake ?? intake();
  return {
    ...f,
    input: { ...f.input, intake: { ...base, functional: STRONG_FUNCTION } },
  };
}

const LEGACY_FIXTURES: DomainFixture[] = [
  ...GATING_FIXTURES,
  ...PROFILE_FIXTURES,
  ...INDICATOR_FIXTURES,
  ...RED_FLAG_FIXTURES,
  ...TRANSITION_FIXTURES,
  ...ACUTE_FIXTURES,
  ...INSUFFICIENT_FIXTURES,
  ...NEEDS_REVIEW_FIXTURES,
  ...MEDICATION_FIXTURES,
].map(withAdequateFunction);

/**
 * The 92 document-derived fixtures. The paid model eval (and its cost estimate) runs exactly
 * these, so the rules-2 cases are kept out of this list on purpose; see RULES2_FIXTURES.
 */
export const DOMAIN_FIXTURES: DomainFixture[] = LEGACY_FIXTURES;

/** The cases that exercise the two rules-2 changes (G222 Optimise gate, G221 hyphen). Free engine eval only. */
export { GATE_FIXTURES as RULES2_FIXTURES } from './optimise-gate.js';
