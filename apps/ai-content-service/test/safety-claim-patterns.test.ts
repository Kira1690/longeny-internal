/**
 * P-W12-3: SafetyService (Week 6 generators) uses the SAME anchored diagnosis rule as the
 * care-plan draft validator. Real SafetyService and real validator, no stubs.
 *
 *   set -a; source .env; set +a
 *   bun test apps/ai-content-service/test/safety-claim-patterns.test.ts
 */
import { describe, expect, test } from 'bun:test';
import { containsClinicalClaim } from '../src/services/care-plan-draft/validator.js';
import { DIAGNOSIS_CLAIM_PATTERNS } from '../src/services/diagnosis-claim-patterns.js';
import { SafetyService } from '../src/services/safety.service.js';

const safety = new SafetyService();

const BENIGN = [
  'Please share any questions you have.',
  'Tell us any concerns you have.',
  'If you have questions, ask your clinician.',
  'Bring any records you have to the visit.',
];

// The care-plan list (care-plan-draft.test.ts), plus the older wordings SafetyService caught.
const CLAIMS = [
  'You have diabetes.',
  'You have prediabetes and need to act.',
  'You have a metabolic condition.',
  'Your results show you have fatty liver.',
  'you were diagnosed with hypertension',
  'You have a thyroid disorder.',
  'you are suffering from X',
  'You suffer from headaches.',
  'You are diagnosed with anaemia.',
  'Your results confirm that you have high blood pressure.',
];

describe('SafetyService.validateOutput uses the anchored diagnosis rule', () => {
  test.each(BENIGN)('benign wording is not flagged: %s', (text) => {
    expect(safety.validateOutput(text)).toEqual({ flagged: false, reasons: [] });
  });

  test.each(CLAIMS)('diagnosis claim is flagged: %s', (text) => {
    const v = safety.validateOutput(text);
    expect(v.flagged).toBe(true);
    expect(v.reasons[0]).toContain('Medical diagnosis claim detected');
  });

  test('the other SafetyService patterns still fire', () => {
    expect(safety.validateOutput('Diagnosis: Diabetes').flagged).toBe(true);
    expect(safety.validateOutput('a confirmed diagnosis of anaemia').flagged).toBe(true);
    expect(safety.validateOutput('This is definitely a case of flu').flagged).toBe(true);
  });

  test('processOutput reports the same verdict and still appends the disclaimer', async () => {
    const ok = await safety.processOutput('Tell us any concerns you have.');
    expect(ok.flagged).toBe(false);
    expect(ok.processed).toContain('DISCLAIMER');
    const bad = await safety.processOutput('You have diabetes.');
    expect(bad.flagged).toBe(true);
  });
});

describe('one shared source of diagnosis claim patterns', () => {
  test('both guardrails agree on every sentence in both lists', () => {
    for (const text of [...BENIGN, ...CLAIMS]) {
      expect(safety.validateOutput(text).flagged).toBe(containsClinicalClaim(text));
    }
  });

  test('every shared pattern is used by both (a pattern added there reaches both)', () => {
    const reasons = safety.validateOutput(CLAIMS.join(' ')).reasons.join('\n');
    for (const p of DIAGNOSIS_CLAIM_PATTERNS) expect(reasons).toContain(p.source);
  });
});
