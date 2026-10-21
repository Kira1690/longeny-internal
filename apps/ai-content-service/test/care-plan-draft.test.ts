/**
 * Care plan draft (P-W11-2): the rules drafter, the prescription/medication validator, and
 * the model drafter's prompt, parser and reply interpretation. Pure functions over hand-written
 * reply text: no database, no network, no AWS, no client object, no stub.
 *
 * What only a model that answers can show (a valid draft is metered, tokens from a response,
 * provenance of a model draft) is not faked here: see plan/rro/real-pipeline.md. A model that
 * cannot be reached is care-plan-draft-fallback.e2e.ts (real SDK client, dead local port).
 *
 *   set -a; source .env; set +a; bun test test/care-plan-draft.test.ts
 */
import { describe, expect, test } from 'bun:test';
import { RRO_DOMAINS } from '@longeny/types';
import {
  BedrockDraftGenerator,
  type DraftModelReply,
  interpretDraftReply,
} from '../src/services/care-plan-draft/bedrock-generator.js';
import { parseDraftReply } from '../src/services/care-plan-draft/parser.js';
import {
  DRAFT_PROMPT_VERSION,
  DRAFT_SYSTEM_PROMPT,
  buildDraftUserPrompt,
} from '../src/services/care-plan-draft/prompt.js';
import {
  MAX_RULES_ITEMS,
  RULES_PROMPT_VERSION,
  RulesDraftGenerator,
  buildRulesDraft,
} from '../src/services/care-plan-draft/rules-generator.js';
import {
  DRAFT_TEMPLATES,
  MAINTENANCE_TEMPLATES,
} from '../src/services/care-plan-draft/templates.js';
import type { DraftInput, DraftItem } from '../src/services/care-plan-draft/types.js';
import {
  PRESCRIPTION_PLACEHOLDER,
  containsClinicalClaim,
  containsMedicationContent,
  itemKeyProblem,
  validateDraftItems,
  withPrescriptionPlaceholder,
} from '../src/services/care-plan-draft/validator.js';

const input = (over: Partial<DraftInput> = {}): DraftInput => ({
  rroStage: 'reverse',
  domains: [{ domain: 'metabolic', status: 'reverse', score: 3 }],
  sections: [],
  intake: { symptoms: ['bloating'], goals: ['more energy'], conditions: [], medicationCount: 1 },
  ...over,
});

const domainOfKey = (key: string) => RRO_DOMAINS.find((d) => key.startsWith(`${d}_`)) ?? null;

const item = (over: Partial<DraftItem> = {}): DraftItem => ({
  item_key: 'metabolic_limit_refined_sugar',
  label: 'Limit refined sugar',
  category: 'nutrition',
  frequency: 'daily',
  target_count: 1,
  instructions: 'Choose whole foods.',
  ...over,
});

describe('templates', () => {
  const all = [...DRAFT_TEMPLATES.map((t) => t.item), ...MAINTENANCE_TEMPLATES.map((t) => t.item)];

  test('every template passes the validator that guards model output', () => {
    const verdict = validateDraftItems(all.slice(0, 24));
    expect(verdict.ok).toBe(true);
    for (const t of all) {
      const v = validateDraftItems([t]);
      expect(v.ok).toBe(true);
    }
  });
  test('item keys are unique and no template is a prescription', () => {
    const keys = all.map((t) => t.item_key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(all.every((t) => t.category !== 'prescription')).toBe(true);
  });
  test('every domain has at least one restore line and one reverse-only or shared line', () => {
    for (const d of RRO_DOMAINS) {
      const mine = DRAFT_TEMPLATES.filter((t) => t.domain === d);
      expect(mine.length).toBeGreaterThan(0);
      expect(mine.some((t) => t.restore)).toBe(true);
    }
  });
});

describe('rules drafter', () => {
  test('metabolic reverse gets nutrition, training and a weekly fasting glucose monitoring line', () => {
    const d = buildRulesDraft(input());
    const keys = d.items.map((i) => i.item_key);
    expect(keys).toContain('metabolic_limit_refined_sugar');
    const mon = d.items.find((i) => i.category === 'monitoring');
    expect(mon?.item_key).toBe('metabolic_fasting_glucose_check');
    expect(mon?.frequency).toBe('weekly');
    expect(d.items.some((i) => i.category === 'training')).toBe(true);
    expect(d.title).toContain('Reverse');
  });
  test('restore yields fewer lines than reverse for the same domain', () => {
    const rev = buildRulesDraft(input());
    const res = buildRulesDraft(
      input({ domains: [{ domain: 'metabolic', status: 'restore', score: 2 }] }),
    );
    expect(res.items.length).toBeLessThan(rev.items.length);
    expect(res.items.every((i) => i.category !== 'monitoring')).toBe(true);
  });
  test('muscle restore gives a strength training line', () => {
    const d = buildRulesDraft(
      input({
        rroStage: 'restore',
        domains: [{ domain: 'muscle_function', status: 'restore', score: 2 }],
      }),
    );
    expect(d.items.map((i) => i.item_key)).toContain('muscle_function_strength_session');
    expect(d.items.every((i) => i.category === 'training' || i.category === 'nutrition')).toBe(
      true,
    );
  });
  test('highest score first, and the list is capped', () => {
    const domains = RRO_DOMAINS.map((domain, i) => ({
      domain,
      status: 'reverse' as const,
      score: i === 5 ? 4 : 3,
    }));
    const d = buildRulesDraft(input({ domains }));
    expect(d.items.length).toBeLessThanOrEqual(MAX_RULES_ITEMS);
    expect(d.items[0]?.item_key.startsWith('brain_mental')).toBe(true);
  });
  test('all-optimise gives the maintenance set, no corrective line', () => {
    const d = buildRulesDraft(
      input({
        rroStage: 'optimise',
        domains: [{ domain: 'metabolic', status: 'optimise', score: 0 }],
      }),
    );
    expect(d.items.length).toBeGreaterThan(0);
    expect(d.items.every((i) => i.item_key.includes('_maintain_'))).toBe(true);
    expect(d.items.every((i) => domainOfKey(i.item_key) !== null)).toBe(true);
  });
  test('a flagged marker section adds the repeat-tests line; an info one does not', () => {
    const section = (severity: 'info' | 'attention') => ({
      id: '00000000-0000-4000-8000-000000000001',
      type: 'flag' as const,
      markerCode: 'hba1c',
      severity,
      title: 't',
      body: 'b',
    });
    expect(
      buildRulesDraft(input({ sections: [section('attention')] })).items.map((i) => i.item_key),
    ).toContain('general_repeat_flagged_tests');
    expect(
      buildRulesDraft(input({ sections: [section('info')] })).items.map((i) => i.item_key),
    ).not.toContain('general_repeat_flagged_tests');
    const mapped = buildRulesDraft(
      input({ sections: [{ ...section('attention'), markerDomain: 'metabolic' }] }),
    );
    expect(mapped.items.map((i) => i.item_key)).toContain('metabolic_repeat_flagged_tests');
  });
  test('the flagged-tests line takes the highest-ranked flagged domain', () => {
    const d = buildRulesDraft(
      input({
        domains: [
          { domain: 'metabolic', status: 'reverse', score: 2 },
          { domain: 'liver', status: 'reverse', score: 4 },
        ],
        sections: ['metabolic', 'liver'].map((markerDomain, n) => ({
          id: `00000000-0000-4000-8000-00000000001${n}`,
          type: 'flag' as const,
          markerCode: `m${n}`,
          severity: 'attention' as const,
          title: 't',
          body: 'b',
          markerDomain: markerDomain as 'metabolic' | 'liver',
        })),
      }),
    );
    expect(d.items.map((i) => i.item_key)).toContain('liver_repeat_flagged_tests');
    expect(d.items.map((i) => i.item_key)).not.toContain('metabolic_repeat_flagged_tests');
  });
  test.each(RRO_DOMAINS.map((d) => [d]))(
    'domain evidence %s: every emitted key is prefixed with that domain',
    (domain) => {
      for (const status of ['reverse', 'restore'] as const) {
        const d = buildRulesDraft(input({ domains: [{ domain, status, score: 3 }] }));
        expect(d.items.length).toBeGreaterThan(0);
        expect(d.items.every((i) => i.item_key.startsWith(`${domain}_`))).toBe(true);
        expect(validateDraftItems(d.items).ok).toBe(true);
      }
    },
  );
  test('deterministic, valid, never a prescription, summary says nothing is approved', async () => {
    const g = new RulesDraftGenerator();
    const a = await g.generate(input());
    const b = await g.generate(input());
    expect(a).toEqual(b);
    expect(g.promptVersion).toBe(RULES_PROMPT_VERSION);
    if (a.refused) throw new Error('refused');
    expect(validateDraftItems(a.items).ok).toBe(true);
    expect(a.items.some((i) => i.category === 'prescription')).toBe(false);
    expect(a.summary).toContain('nothing in it has been approved');
    expect(containsMedicationContent(`${a.title} ${a.summary}`)).toBe(false);
    expect(containsClinicalClaim(`${a.title} ${a.summary}`)).toBe(false);
  });
  test('the intake text never appears in the draft', () => {
    const d = buildRulesDraft(
      input({
        intake: {
          symptoms: ['zxqv-symptom'],
          goals: ['zxqv-goal'],
          conditions: ['zxqv-cond'],
          medicationCount: 2,
        },
      }),
    );
    expect(JSON.stringify(d)).not.toContain('zxqv');
  });
});

describe('validator: prescription and medication', () => {
  test('rejects a prescription item with a drug and dose', () => {
    const v = validateDraftItems([
      item({
        item_key: 'rx_metformin',
        label: 'metformin 500 mg',
        category: 'prescription',
        frequency: 'daily',
      }),
    ]);
    expect(v.ok).toBe(false);
  });
  test('rejects any prescription-category item that is not the exact placeholder', () => {
    const near = { ...PRESCRIPTION_PLACEHOLDER, instructions: 'see the clinician' };
    expect(validateDraftItems([item(), near], { allowPlaceholder: true }).ok).toBe(false);
    const noFlag = { ...PRESCRIPTION_PLACEHOLDER, clinician_to_complete: undefined };
    expect(validateDraftItems([item(), noFlag], { allowPlaceholder: true }).ok).toBe(false);
    // and without allowPlaceholder, even the real placeholder is refused (a generator may not emit it)
    expect(validateDraftItems([item(), PRESCRIPTION_PLACEHOLDER]).ok).toBe(false);
  });
  test('accepts the placeholder when assembling the final list, exactly once', () => {
    const final = withPrescriptionPlaceholder([item()]);
    expect(validateDraftItems(final, { allowPlaceholder: true }).ok).toBe(true);
    expect(validateDraftItems([item()], { allowPlaceholder: true }).ok).toBe(false);
    expect(
      validateDraftItems(
        [...final, { ...PRESCRIPTION_PLACEHOLDER, item_key: 'prescription_two' }],
        {
          allowPlaceholder: true,
        },
      ).ok,
    ).toBe(false);
    expect(PRESCRIPTION_PLACEHOLDER.label).toBe(
      'Prescription — to be written by the lead clinician',
    );
    expect(containsMedicationContent(PRESCRIPTION_PLACEHOLDER.label)).toBe(false);
  });
  test.each([
    'metformin 500 mg',
    'Take 2 tablets daily',
    'vitamin D 2000 IU',
    'insulin before meals',
    'Atorvastatin at night',
    '10 mcg once a day',
    'use the inhaler',
  ])('medication content detected: %s', (text) => {
    expect(containsMedicationContent(text)).toBe(true);
    expect(validateDraftItems([item({ instructions: text })]).ok).toBe(false);
  });
  test.each([
    'Walk for 10 minutes after a main meal',
    'Limit refined sugar',
    'Fasting glucose check',
    'Sleep for 8 hours',
  ])('habit wording passes: %s', (text) => {
    expect(containsMedicationContent(text)).toBe(false);
  });
  test.each([
    'You have diabetes',
    'This will cure your fatty liver',
    'Stop taking your medicines',
    'a diagnosis of prediabetes',
    'instead of your tablets',
  ])('clinical claim detected: %s', (text) => {
    expect(containsClinicalClaim(text)).toBe(true);
    expect(validateDraftItems([item({ label: text })]).ok).toBe(false);
  });
  test('benign "you have" sentence passes (P-W11-11)', () => {
    const instructions =
      'Book a review appointment with your clinician promptly to discuss your recent results and this care plan. Bring your blood sugar records and any questions you have. Your clinician will guide next steps based on your full picture.';
    expect(validateDraftItems([item({ instructions })]).ok).toBe(true);
  });
  test.each(['Tell us any concerns you have.', 'If you have questions, ask your clinician.'])(
    'benign wording passes: %s',
    (text) => {
      expect(containsClinicalClaim(text)).toBe(false);
      expect(validateDraftItems([item({ instructions: text })]).ok).toBe(true);
    },
  );
  test.each([
    'You have diabetes.',
    'You have prediabetes and need to act.',
    'You have a metabolic condition.',
    'Your results show you have fatty liver.',
    'you were diagnosed with hypertension',
    'You have a thyroid disorder.',
    'you are suffering from X',
    'You suffer from headaches.',
  ])('diagnosis claim still rejected: %s', (text) => {
    expect(containsClinicalClaim(text)).toBe(true);
    expect(validateDraftItems([item({ instructions: text })]).ok).toBe(false);
  });
  test('item_key shape: domain prefix passes, general_ passes, others refused with a reason', () => {
    for (const domain of RRO_DOMAINS) {
      expect(validateDraftItems([item({ item_key: `${domain}_some_habit` })]).ok).toBe(true);
    }
    expect(validateDraftItems([item({ item_key: 'general_safety_check_in' })]).ok).toBe(true);
    for (const bad of [
      'limit_refined_sugar',
      'hormones_morning_walk',
      'metabolic',
      'general',
      'metabolic_',
      'Metabolic_walk',
      'metabolic_Walk',
      'metabolic walk',
      'metabolic__walk',
      'maintain_strength_session',
      'prescription_clinician_placeholder_x',
    ]) {
      const v = validateDraftItems([item({ item_key: bad })]);
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.detail).toContain('item_key');
    }
    // a model may not smuggle in the reserved placeholder key on an ordinary line
    expect(validateDraftItems([item({ item_key: PRESCRIPTION_PLACEHOLDER.item_key })]).ok).toBe(
      false,
    );
    expect(itemKeyProblem('hormones_walk')).toContain('domain');
  });
  test('model reply: prefixed keys pass the parser, an unknown prefix refuses the draft', () => {
    const reply = (key: string) =>
      JSON.stringify({ title: 'T', summary: 'S', items: [item({ item_key: key })] });
    expect(parseDraftReply(reply('sleep_recovery_regular_bedtime')).ok).toBe(true);
    expect(parseDraftReply(reply('general_safety_check_in')).ok).toBe(true);
    expect(parseDraftReply(reply('hormones_regular_bedtime')).ok).toBe(false);
    expect(parseDraftReply(reply('SLEEP_RECOVERY_regular_bedtime')).ok).toBe(false);
  });
  test('shape rules: key format, duplicates, empty, category, frequency, count', () => {
    expect(validateDraftItems([]).ok).toBe(false);
    expect(validateDraftItems([item({ item_key: 'Not Snake' })]).ok).toBe(false);
    expect(validateDraftItems([item(), item()]).ok).toBe(false);
    expect(validateDraftItems([item({ category: 'surgery' as never })]).ok).toBe(false);
    expect(validateDraftItems([item({ frequency: 'hourly' as never })]).ok).toBe(false);
    expect(validateDraftItems([item({ target_count: 0 })]).ok).toBe(false);
    expect(validateDraftItems([{ ...item(), extra: 1 } as never]).ok).toBe(false);
  });
});

describe('model prompt', () => {
  test('system prompt forbids prescriptions, doses and diagnoses and fixes the categories', () => {
    expect(DRAFT_SYSTEM_PROMPT).toContain('NEVER write a prescription item');
    expect(DRAFT_SYSTEM_PROMPT).toContain('Do not name any medicine or supplement');
    expect(DRAFT_SYSTEM_PROMPT).toContain('Do not diagnose');
    expect(DRAFT_SYSTEM_PROMPT).toContain('"nutrition" | "training" | "lifestyle" | "monitoring"');
    expect(DRAFT_PROMPT_VERSION).toBe('care-plan-draft-4');
    for (const d of RRO_DOMAINS) expect(DRAFT_SYSTEM_PROMPT).toContain(d);
    expect(DRAFT_SYSTEM_PROMPT).toContain('"<domain>_<short_slug>"');
    expect(DRAFT_SYSTEM_PROMPT).toContain('general_');
  });
  test('user prompt carries stage, domains, sections and intake, but only a medication COUNT', () => {
    const p = buildDraftUserPrompt(
      input({
        sections: [
          {
            id: '00000000-0000-4000-8000-000000000002',
            type: 'next_step',
            markerCode: null,
            severity: 'info',
            title: 'Next step',
            body: 'Repeat the test in three months.',
          },
        ],
      }),
    );
    expect(p).toContain('Confirmed care stage: reverse');
    expect(p).toContain('metabolic: reverse (score 3/4)');
    expect(p).toContain('Repeat the test in three months.');
    expect(p).toContain('Number of regular medicines: 1');
    expect(p).toContain('<patient_data>');
  });
});

const goodReply = {
  title: 'Care plan draft — Reverse stage',
  summary: 'A draft for the lead clinician to review.',
  items: [
    item(),
    item({
      item_key: 'nutrition_lifestyle_evening_walk',
      label: 'Evening walk',
      category: 'training',
    }),
  ],
};
const wrap = (obj: unknown, fence = false) =>
  fence ? `Here you go:\n\`\`\`json\n${JSON.stringify(obj)}\n\`\`\`` : JSON.stringify(obj);

describe('model parser', () => {
  test('accepts a valid reply, also inside a code fence', () => {
    for (const fence of [false, true]) {
      const r = parseDraftReply(wrap(goodReply, fence));
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.items).toHaveLength(2);
    }
  });
  test('provenance fields are assembled from the reply: title, summary and the validated items, exactly', () => {
    const r = parseDraftReply(wrap(goodReply));
    expect(r).toEqual({
      ok: true,
      title: goodReply.title,
      summary: goodReply.summary,
      items: goodReply.items,
    });
  });
  test('the prescription placeholder rule: any prescription item, flagged or not, is rejected', () => {
    for (const rx of [
      { ...PRESCRIPTION_PLACEHOLDER },
      { ...PRESCRIPTION_PLACEHOLDER, clinician_to_complete: undefined },
      item({ item_key: 'rx', category: 'prescription' }),
      item({ clinician_to_complete: true }),
    ]) {
      expect(parseDraftReply(wrap({ ...goodReply, items: [item(), rx] }))).toMatchObject({
        ok: false,
        reason: 'invalid_output',
      });
    }
  });
  test.each(['Take 500 mg', 'metformin', 'vitamin D 2000 IU', '2 tablets'])(
    'medication or dose "%s" in instructions is rejected',
    (text) => {
      expect(
        parseDraftReply(wrap({ ...goodReply, items: [item({ instructions: text })] })),
      ).toMatchObject({ ok: false, reason: 'invalid_output' });
    },
  );
  test('malformed: no JSON object', () => {
    const r = parseDraftReply('I cannot help with that.');
    expect(r).toMatchObject({ ok: false, reason: 'malformed_output' });
  });
  test('invalid: shape, prescription line, medication, diagnosis wording in prose', () => {
    expect(parseDraftReply(wrap({ title: 'x' }))).toMatchObject({
      ok: false,
      reason: 'invalid_output',
    });
    const rx = { ...goodReply, items: [...goodReply.items, { ...PRESCRIPTION_PLACEHOLDER }] };
    expect(parseDraftReply(wrap(rx))).toMatchObject({ ok: false, reason: 'invalid_output' });
    const dose = { ...goodReply, items: [item({ label: 'Take metformin 500 mg' })] };
    expect(parseDraftReply(wrap(dose))).toMatchObject({ ok: false, reason: 'invalid_output' });
    const prose = { ...goodReply, summary: 'You have diabetes and need this plan.' };
    expect(parseDraftReply(wrap(prose))).toMatchObject({ ok: false, reason: 'invalid_output' });
  });
});

describe('bedrock drafter', () => {
  test('constructing it creates no AWS client', () => {
    const g = new BedrockDraftGenerator();
    expect((g as unknown as { client: unknown }).client).toBeNull();
    expect(g.name).toBe('bedrock');
    expect(g.promptVersion).toBe(DRAFT_PROMPT_VERSION);
  });
});

describe('model reply interpretation (pure, over decoded reply text)', () => {
  const text = (t: string, over: Partial<DraftModelReply> = {}): DraftModelReply => ({
    content: [{ type: 'text', text: t }],
    stop_reason: 'end_turn',
    ...over,
  });

  test('a valid reply becomes a draft: title, summary and the validated items, exactly', () => {
    for (const fence of [false, true]) {
      const r = interpretDraftReply(text(wrap(goodReply, fence)));
      expect(r).toEqual({
        refused: false,
        title: goodReply.title,
        summary: goodReply.summary,
        items: goodReply.items,
      });
    }
  });

  test('a text part is found among other content parts', () => {
    const r = interpretDraftReply({
      content: [{ type: 'thinking' }, { type: 'text', text: wrap(goodReply) }],
    });
    expect(r.refused).toBe(false);
  });

  test.each([
    ['model refusal', { content: [], stop_reason: 'refusal' }, 'model_refused'],
    [
      'cut off',
      { content: [{ type: 'text', text: '{' }], stop_reason: 'max_tokens' },
      'malformed_output',
    ],
    ['no text', { content: [] }, 'malformed_output'],
    ['no content at all', {}, 'malformed_output'],
    ['not json', text('sorry'), 'malformed_output'],
    [
      'prescription line',
      text(wrap({ ...goodReply, items: [{ ...PRESCRIPTION_PLACEHOLDER }] })),
      'invalid_output',
    ],
    [
      'dose',
      text(wrap({ ...goodReply, items: [item({ instructions: 'Take 500 mg' })] })),
      'invalid_output',
    ],
  ] as [string, DraftModelReply, string][])(
    '%s -> refusal %s (the service falls back to rules)',
    (_n, reply, reason) => {
      const r = interpretDraftReply(reply);
      expect(r).toMatchObject({ refused: true, reason });
      if (r.refused) expect(r.detail.length).toBeLessThanOrEqual(200);
    },
  );
});
