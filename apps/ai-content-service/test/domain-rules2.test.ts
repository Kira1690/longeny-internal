/**
 * rules-2 (G222 Optimise needs measured function; G221 hyphen matching). Pure engine, no stack.
 * The fixtures are evaluated like the document fixtures; the tests here add the invariants
 * around them: the version, the exact reason text, rules-1 unchanged, and agreement with the
 * transition review's `requireFunctionEvidence`.
 */
import { describe, expect, test } from 'bun:test';
import { TRANSITION_CRITERIA_V1 } from '@longeny/types';
import { evaluate, runEngine } from '../eval/domain-eval.js';
import { RRO_DOMAIN_CONFIG_V1 } from '../src/db/reference-data/rro-domain-config.v1.js';
import { RRO_EVIDENCE_RULES_V1 } from '../src/services/rro/domain-engine/rules/rro-evidence-rules.v1.js';
import { RRO_EVIDENCE_RULES_V2 } from '../src/services/rro/domain-engine/rules/rro-evidence-rules.v2.js';
import { scoreDomains } from '../src/services/rro/domain-engine/score-domains.js';
import { RULES2_FIXTURES } from './fixtures/domain-eval/index.js';

const byId = (id: string) => {
  const f = RULES2_FIXTURES.find((x) => x.id === id);
  if (!f) throw new Error(`no fixture ${id}`);
  return f;
};

describe('rules-2 fixtures', () => {
  for (const r of evaluate(RULES2_FIXTURES)) {
    test(r.fixture.id, () => {
      expect(r.mismatches).toEqual([]);
      expect(r.status).toBe('pass');
    });
  }
  test('at least the cases the reviewer asked for exist', () => {
    const ids = RULES2_FIXTURES.map((f) => f.id);
    for (const id of [
      'gate-no-function-is-not-optimise',
      'gate-adequate-function-is-optimise',
      'hyphen-sleep-apnoea-reverse',
    ]) {
      expect(ids).toContain(id);
    }
  });
});

describe('Optimise needs function (G222)', () => {
  test('version is rules-2 and the rule is on; rules-1 is unchanged', () => {
    expect(RRO_EVIDENCE_RULES_V2.version).toBe('rules-2');
    expect(RRO_EVIDENCE_RULES_V2.optimiseRequiresFunctionEvidence).toBe(true);
    expect(RRO_EVIDENCE_RULES_V1.version).toBe('rules-1');
    expect(RRO_EVIDENCE_RULES_V1.optimiseRequiresFunctionEvidence).toBeUndefined();
    expect(RRO_EVIDENCE_RULES_V1.text.hyphenAsSpace).toBeUndefined();
  });

  test('no function: state null, the reason says why, result carries rules-2', () => {
    const out = runEngine(byId('gate-no-function-is-not-optimise'));
    expect(out.overall.state).toBeNull();
    expect(out.rulesVersion).toBe('rules-2');
    expect(out.overall.reasons.join(' ')).toContain('Insufficient data for Optimise');
    expect(out.overall.reasons.join(' ')).toContain('input C');
  });

  test('rules-1 still suggests Optimise on the same input (old rows stay explainable)', () => {
    const f = byId('gate-no-function-is-not-optimise');
    expect(scoreDomains(f.input, RRO_DOMAIN_CONFIG_V1, RRO_EVIDENCE_RULES_V1).overall.state).toBe(
      'optimise',
    );
  });

  test('agrees with the transition review: both require function evidence', () => {
    expect(TRANSITION_CRITERIA_V1.restoreToOptimise.requireFunctionEvidence).toBe(true);
    expect(RRO_EVIDENCE_RULES_V2.optimiseRequiresFunctionEvidence).toBe(
      TRANSITION_CRITERIA_V1.restoreToOptimise.requireFunctionEvidence,
    );
  });

  test('a red flag is Reverse with or without function', () => {
    const f = byId('gate-no-function-is-not-optimise');
    const out = scoreDomains(
      { ...f.input, intake: { symptoms: ['vomiting blood'], conditions: [], medications: [] } },
      RRO_DOMAIN_CONFIG_V1,
      RRO_EVIDENCE_RULES_V2,
    );
    expect(out.overall.state).toBe('reverse');
  });
});
