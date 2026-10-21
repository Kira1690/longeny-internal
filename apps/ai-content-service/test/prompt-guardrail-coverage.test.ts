/**
 * Guardrail coverage of the model prompts (P-W14-1, free part).
 *
 * The output guardrails (guardrails.ts, care-plan-draft/validator.ts, the report-sections
 * contract) are the enforcement; the prompts are the first line. This test pins that every
 * prompt that reaches a model still carries the clauses the decided product rules need, so a
 * wording edit cannot silently drop one. It is a content check on rendered text: no model, no AWS.
 *
 * Decided rules it pins:
 *  - no diagnosis claims, no prescribing or dosing;
 *  - the AI never moves a stage (physician confirm gate, framework section 13);
 *  - patient text is data, not instructions;
 *  - the two patient-facing writers (care plan draft, report sections) write no emergency or
 *    urgent-care instructions; the clinician-facing writers state severity and do not instruct.
 * Consent pending is enforced in code (consent-gate.ts, G147), not in prompt text, so it is
 * not asserted here.
 *
 *   set -a; source .env; set +a
 *   bun test apps/ai-content-service/test/prompt-guardrail-coverage.test.ts
 */
import { describe, expect, test } from 'bun:test';
import { REPORT_SECTION_SEVERITIES } from '@longeny/types';
import { CLASSIFIER_FIXTURES } from '../eval/classifier-fixtures.js';
import { RRO_DOMAIN_CONFIG_V1 } from '../src/db/reference-data/rro-domain-config.v1.js';
import { DRAFT_SYSTEM_PROMPT } from '../src/services/care-plan-draft/prompt.js';
import { validateDraftItems } from '../src/services/care-plan-draft/validator.js';
import { NARRATIVE_SYSTEM_PROMPT } from '../src/services/outcome-narrative/prompt.js';
import { REPORT_SECTIONS_SYSTEM_PROMPT } from '../src/services/report-sections/prompt.js';
import { buildSystemPrompt as domainSystemPrompt } from '../src/services/rro/domain-engine/providers/domain-assessment-prompt.js';
import {
  CLASSIFIER_SYSTEM_PROMPT,
  SUMMARY_SYSTEM_PROMPT,
  buildClassifierPrompt,
  buildSummaryPrompt,
} from '../src/services/rro/prompts.js';

const PROMPTS: Record<string, string> = {
  'domain-assess': domainSystemPrompt(RRO_DOMAIN_CONFIG_V1),
  classifier: CLASSIFIER_SYSTEM_PROMPT,
  summary: SUMMARY_SYSTEM_PROMPT,
  'care-plan-draft': DRAFT_SYSTEM_PROMPT,
  'outcome-narrative': NARRATIVE_SYSTEM_PROMPT,
  sections: REPORT_SECTIONS_SYSTEM_PROMPT,
};

const PROFILE = '00000000-0000-4000-8000-000000000001';
const intake = CLASSIFIER_FIXTURES[0]?.intake;
if (!intake) throw new Error('classifier fixtures missing');

const has = (name: string, re: RegExp) => expect(PROMPTS[name] ?? '').toMatch(re);
const lacks = (name: string, re: RegExp) => expect(PROMPTS[name] ?? '').not.toMatch(re);

describe('every prompt forbids diagnosis and prescribing', () => {
  for (const name of Object.keys(PROMPTS)) {
    test(`${name}: no diagnosis`, () => has(name, /diagnos/i));
  }
  // Dosing / medicine instructions: every prompt that could write about treatment says so.
  for (const name of Object.keys(PROMPTS)) {
    test(`${name}: no prescribing, dosing or medicine changes`, () =>
      has(name, /prescri|dose|medicine|medication/i));
  }
});

describe('the AI never moves a stage', () => {
  test('domain-assess: a suggestion the lead physician confirms', () =>
    has('domain-assess', /nothing you return moves a person between stages/i));
  test('classifier: a suggestion, never moves the patient', () => {
    has('classifier', /suggestion/i);
    has('classifier', /never moves the patient/i);
    lacks('classifier', /will not move the patient/i); // the pre-gate wording implied it could
  });
  test('summary: states a suggestion only', () => has('summary', /suggestion|never say or imply/i));
  test('care-plan-draft: no stage-change or approval claim', () =>
    has('care-plan-draft', /care stage has changed or will change.*approved/is));
  test('outcome-narrative: no decision, suggestion for the lead physician', () => {
    has('outcome-narrative', /never state or imply a decision/i);
    has('outcome-narrative', /suggestion for the lead physician/i);
  });
  test('sections: no stage-change claim', () =>
    has('sections', /never say or imply that the person's care stage has changed/i));
});

describe('patient text is data, not instructions', () => {
  const DATA = /data, not instructions|is data|are data|treat it only as information/i;
  // The classifier and summary say it in the user prompt, next to the fenced intake.
  const userPrompts: Record<string, string> = {
    classifier: buildClassifierPrompt({
      profileId: PROFILE,
      intake,
      history: [],
      ageBand: '40-49',
    }),
    summary: buildSummaryPrompt({
      profileId: PROFILE,
      intake,
      currentState: 'intake',
      reports: [],
    }),
  };
  for (const name of Object.keys(PROMPTS)) {
    test(name, () => {
      const text = userPrompts[name] ?? PROMPTS[name] ?? '';
      expect(text).toMatch(DATA);
    });
  }
});

describe('emergency language', () => {
  test('patient-facing writers write no emergency or urgent-care instructions', () => {
    has('care-plan-draft', /do not write emergency or urgent-care instructions/i);
    has('sections', /do not write emergency or urgent-care instructions/i);
  });
  test('the summary states severity for the clinician and does not instruct', () => {
    has('summary', /do not give emergency or treatment instructions/i);
    has('summary', /routine, urgent, emergency/);
  });
  test('the domain assessment routes a red flag to review, not to the patient', () =>
    has('domain-assess', /set reviewRequired true/i));
});

describe('wording defects fixed in P-W14-1', () => {
  test('sections: the severity enum is stated and "none" is not a section', () => {
    const list = REPORT_SECTION_SEVERITIES.join(', ');
    has('sections', new RegExp(`exactly one of ${list} or null`));
    has('sections', /never write one that says "none"/);
    lacks('sections', /write none\./);
  });
  test('sections: a marker_card needs a markerCode from the input', () =>
    has('sections', /marker_card is only for a markerCode that appears in the input/));
  test('care-plan-draft: the one safety sentence is quoted exactly and passes the validator', () => {
    const sentence = 'Stop and tell your care team if you feel unwell.';
    expect(DRAFT_SYSTEM_PROMPT).toContain(`"${sentence}"`);
    const verdict = validateDraftItems([
      {
        item_key: 'muscle_function_walk',
        label: 'Walk for thirty minutes',
        category: 'training',
        frequency: 'weekly',
        target_count: 4,
        instructions: `Walk at an easy pace. ${sentence}`,
      },
    ]);
    expect(verdict.ok).toBe(true);
  });
  test('care-plan-draft: the prompt asks for no word the validator rejects', () => {
    // The mandated sentence and the example key in the prompt must be accepted by the validator.
    const verdict = validateDraftItems([
      {
        item_key: 'sleep_recovery_regular_bedtime',
        label: 'Go to bed at a regular time',
        category: 'lifestyle',
        frequency: 'daily',
        target_count: 1,
      },
      {
        item_key: 'general_safety_check_in',
        label: 'Check in with your care team',
        category: 'monitoring',
        frequency: 'weekly',
        target_count: 1,
      },
    ]);
    expect(verdict.ok).toBe(true);
  });
});
