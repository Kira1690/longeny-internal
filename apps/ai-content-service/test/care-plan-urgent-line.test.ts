/**
 * G230: the patient-facing care plan carries ONE clinician-owned "when to seek urgent care" line.
 * The AI never writes it. It is a required clinician item modelled exactly like the prescription
 * placeholder (stable key, no text, clinician_to_complete). Pure: real validator, parser, model-reply
 * interpreter and rules drafter over hand-written model replies (a recorded reply is test data).
 */
import { describe, expect, test } from 'bun:test';
import { interpretDraftReply } from '../src/services/care-plan-draft/bedrock-generator.js';
import { parseDraftReply } from '../src/services/care-plan-draft/parser.js';
import { DRAFT_SYSTEM_PROMPT } from '../src/services/care-plan-draft/prompt.js';
import { buildRulesDraft } from '../src/services/care-plan-draft/rules-generator.js';
import type { DraftInput, DraftItem } from '../src/services/care-plan-draft/types.js';
import {
  PRESCRIPTION_PLACEHOLDER,
  URGENT_CARE_PLACEHOLDER,
  containsUrgentCareWording,
  validateDraftItems,
  withClinicianPlaceholders,
} from '../src/services/care-plan-draft/validator.js';

const item = (over: Partial<DraftItem> = {}): DraftItem => ({
  item_key: 'metabolic_limit_refined_sugar',
  label: 'Limit refined sugar',
  category: 'nutrition',
  frequency: 'daily',
  target_count: 1,
  instructions: 'Choose whole foods.',
  ...over,
});
const reply = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    title: 'Care plan draft',
    summary: 'A draft for the lead clinician to review.',
    items: [item()],
    ...over,
  });
const model = (text: string) => ({
  content: [{ type: 'text', text }],
  stop_reason: 'end_turn' as const,
});

describe('the urgent-care placeholder', () => {
  test('stable key, no text, flagged for the clinician, category safety', () => {
    expect(URGENT_CARE_PLACEHOLDER).toEqual({
      item_key: 'general_urgent_care_clinician_line',
      label: 'When to seek urgent care — to be written by the lead clinician',
      category: 'safety',
      frequency: 'custom',
      target_count: 1,
      clinician_to_complete: true,
    });
    expect(URGENT_CARE_PLACEHOLDER.instructions).toBeUndefined();
  });

  test('the final list carries exactly one of each placeholder', () => {
    const final = withClinicianPlaceholders([item()]);
    expect(validateDraftItems(final, { allowPlaceholder: true }).ok).toBe(true);
    expect(final.filter((i) => i.item_key === 'general_urgent_care_clinician_line')).toHaveLength(
      1,
    );
    expect(final.filter((i) => i.item_key === PRESCRIPTION_PLACEHOLDER.item_key)).toHaveLength(1);
    expect(final.filter((i) => i.clinician_to_complete === true)).toHaveLength(2);
  });

  test('a final list missing either placeholder, or holding a second, is refused', () => {
    const opts = { allowPlaceholder: true };
    expect(validateDraftItems([item(), PRESCRIPTION_PLACEHOLDER], opts).ok).toBe(false);
    expect(validateDraftItems([item(), URGENT_CARE_PLACEHOLDER], opts).ok).toBe(false);
    const final = withClinicianPlaceholders([item()]);
    expect(
      validateDraftItems(
        [...final, { ...URGENT_CARE_PLACEHOLDER, item_key: 'general_urgent_care_two' }],
        opts,
      ).ok,
    ).toBe(false);
  });

  test('the placeholder must be byte for byte: any text on it is refused', () => {
    const opts = { allowPlaceholder: true };
    const base = [item(), PRESCRIPTION_PLACEHOLDER];
    for (const bad of [
      { ...URGENT_CARE_PLACEHOLDER, instructions: 'Call an ambulance.' },
      { ...URGENT_CARE_PLACEHOLDER, instructions: 'see your clinician' },
      { ...URGENT_CARE_PLACEHOLDER, label: 'Go to hospital if you feel worse' },
      { ...URGENT_CARE_PLACEHOLDER, clinician_to_complete: undefined },
    ]) {
      expect(validateDraftItems([...base, bad], opts).ok).toBe(false);
    }
  });

  test('a generator may not emit it at all (no allowPlaceholder)', () => {
    expect(validateDraftItems([item(), URGENT_CARE_PLACEHOLDER]).ok).toBe(false);
  });
});

describe('the model cannot supply the text (its answer is discarded)', () => {
  const cases: [string, Record<string, unknown>][] = [
    [
      'the reserved key with text',
      {
        items: [
          item(),
          item({
            item_key: 'general_urgent_care_clinician_line',
            label: 'Seek urgent care',
            category: 'lifestyle',
            instructions: 'Call emergency services if you have chest pain.',
          }),
        ],
      },
    ],
    [
      'the reserved key with innocent text',
      { items: [item(), item({ item_key: 'general_urgent_care_clinician_line' })] },
    ],
    [
      'the safety category under another key',
      {
        items: [item(), { ...item({ item_key: 'general_when_to_worry' }), category: 'safety' }],
      },
    ],
    [
      'a clinician_to_complete item the model made up',
      { items: [item(), { ...item({ item_key: 'general_note' }), clinician_to_complete: true }] },
    ],
    [
      'urgent-care wording in an ordinary item',
      { items: [item({ instructions: 'If it hurts, seek urgent care.' })] },
    ],
    ['emergency wording in a label', { items: [item({ label: 'Call an ambulance when unwell' })] }],
    ['urgent-care wording in the summary', { summary: 'Go to the hospital if you feel unwell.' }],
    ['emergency wording in the title', { title: 'Plan. In an emergency call 112' }],
  ];
  for (const [name, over] of cases) {
    test(`${name}: parser and interpreter refuse, so the service uses the rules drafter`, () => {
      expect(parseDraftReply(reply(over)).ok).toBe(false);
      const r = interpretDraftReply(model(reply(over)));
      expect(r).toMatchObject({ refused: true, reason: 'invalid_output' });
    });
  }

  test('a clean model reply still passes (the guard is not a blanket refusal)', () => {
    expect(parseDraftReply(reply()).ok).toBe(true);
    const r = interpretDraftReply(model(reply()));
    expect(r.refused).toBe(false);
  });

  test('the one safety sentence the prompt allows is not urgent-care wording', () => {
    expect(containsUrgentCareWording('Stop and tell your care team if you feel unwell.')).toBe(
      false,
    );
    expect(
      parseDraftReply(
        reply({
          items: [
            item({
              item_key: 'muscle_function_walk',
              label: 'Evening walk',
              category: 'training',
              instructions: 'Walk gently. Stop and tell your care team if you feel unwell.',
            }),
          ],
        }),
      ).ok,
    ).toBe(true);
  });

  test.each([
    'seek urgent care',
    'Urgent medical attention',
    'call an ambulance',
    'go to the hospital',
    'Go to A&E',
    'call 999',
    'dial 911',
    'in an emergency',
  ])('wording is recognised: %s', (t) => expect(containsUrgentCareWording(t)).toBe(true));
});

describe('the rules drafter and the prompt', () => {
  const input: DraftInput = {
    rroStage: 'reverse',
    domains: [
      { domain: 'metabolic', status: 'reverse', score: 3 },
      { domain: 'sleep_recovery', status: 'restore', score: 2 },
      { domain: 'muscle_function', status: 'restore', score: 2 },
    ],
    sections: [],
    intake: { symptoms: [], goals: [], conditions: [], medicationCount: 0 },
  };
  test('rules output has no urgent-care wording and no reserved key; the final list is valid', () => {
    const d = buildRulesDraft(input);
    expect(
      d.items.some((i) => containsUrgentCareWording(`${i.label} ${i.instructions ?? ''}`)),
    ).toBe(false);
    expect(containsUrgentCareWording(`${d.title} ${d.summary}`)).toBe(false);
    expect(validateDraftItems(d.items).ok).toBe(true);
    expect(
      validateDraftItems(withClinicianPlaceholders(d.items), { allowPlaceholder: true }).ok,
    ).toBe(true);
  });
  test('the prompt tells the model it never writes the line, and names the reserved key', () => {
    expect(DRAFT_SYSTEM_PROMPT).toContain('Only the lead clinician writes it');
    expect(DRAFT_SYSTEM_PROMPT).toContain('general_urgent_care_clinician_line');
    expect(DRAFT_SYSTEM_PROMPT).toContain('discarded');
  });
});
