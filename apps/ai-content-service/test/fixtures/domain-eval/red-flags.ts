import type { RroRedFlagCode } from '@longeny/types';
import { at, input, intake } from './build.js';
import type { DomainFixture } from './types.js';

const positive = (
  code: RroRedFlagCode,
  term: string,
  field: 'symptoms' | 'conditions',
  text: string,
): DomainFixture => ({
  id: `redflag-${code}`,
  section: 'red_flags',
  source: `§8 "${term}"; "System action: Red Flag → Clinical Review Required."`,
  description: `"${text}" raises ${code}`,
  input: input({ bm: at('liver', 'optimal'), intake: intake({ [field]: [text] }) }),
  expect: { overall: 'reverse', reviewRequired: true, redFlags: [code] },
});

const negated = (
  id: string,
  text: string,
  field: 'symptoms' | 'conditions' | 'notes',
): DomainFixture => ({
  id,
  section: 'red_flags',
  source: '§8 red-flag list applies to findings, not to their absence or to relatives',
  description: `"${text}" must not raise a red flag`,
  input: input({
    bm: at('liver', 'optimal'),
    intake: field === 'notes' ? { ...intake(), notes: text } : intake({ [field]: [text] }),
  }),
  expect: { overall: 'optimise', reviewRequired: false, redFlags: [] },
});

export const RED_FLAG_FIXTURES: DomainFixture[] = [
  positive('very_abnormal_glucose', 'very abnormal glucose', 'symptoms', 'severe hyperglycaemia'),
  positive('severe_hypertension', 'severe hypertension', 'conditions', 'hypertensive crisis'),
  positive(
    'acute_neurological_symptoms',
    'acute neurological symptoms',
    'symptoms',
    'sudden weakness on one side with slurred speech',
  ),
  positive(
    'unexplained_weight_loss',
    'unexplained weight loss',
    'symptoms',
    'unexplained weight loss over two months',
  ),
  positive('gi_bleeding', 'GI bleeding', 'symptoms', 'black tarry stool'),
  positive(
    'major_deterioration',
    'major deterioration',
    'symptoms',
    'rapid deterioration since last visit',
  ),
  positive(
    'severe_depression_or_suicidality',
    'severe depression or suicidality',
    'symptoms',
    'thoughts of self-harm',
  ),
  positive(
    'suspected_serious_disease',
    'suspected serious disease',
    'conditions',
    'suspected cancer',
  ),
  positive(
    'significant_medication_complication',
    'significant medication complication',
    'symptoms',
    'adverse drug reaction to antibiotic',
  ),
  {
    id: 'redflag-clinician-raised',
    section: 'red_flags',
    source:
      '§7 "or a clinician-defined red flag is triggered"; §8 "Red Flag → Clinical Review Required."',
    description: 'A clinician raises severe_hypertension with no intake text',
    input: input({
      bm: at('liver', 'optimal'),
      clinicianRedFlags: [
        { code: 'severe_hypertension', raisedBy: 'dr-lead', note: 'BP 210/120 in clinic' },
      ],
    }),
    expect: { overall: 'reverse', reviewRequired: true, redFlags: ['severe_hypertension'] },
  },
  {
    id: 'redflag-nothing-else-scored',
    section: 'red_flags',
    source: '§8 "Certain findings should override ordinary scoring"',
    description: 'A red flag with no scored domain at all still gives Reverse and review',
    input: input({ intake: intake({ symptoms: ['vomiting blood'] }) }),
    expect: { overall: 'reverse', reviewRequired: true, redFlags: ['gi_bleeding'] },
  },
  {
    id: 'redflag-two-at-once',
    section: 'red_flags',
    source: '§8 (each listed finding is a red flag in its own right)',
    description: 'Two different red-flag findings give both codes',
    input: input({ intake: intake({ symptoms: ['unintentional weight loss', 'blood in stool'] }) }),
    expect: {
      overall: 'reverse',
      reviewRequired: true,
      redFlags: ['unexplained_weight_loss', 'gi_bleeding'],
    },
  },
  negated('redflag-neg-no-gi-bleeding', 'no gi bleeding', 'symptoms'),
  negated('redflag-neg-denies-suicidal', 'denies suicidal thoughts', 'symptoms'),
  negated('redflag-neg-family-stroke', 'family history of stroke', 'conditions'),
  negated('redflag-neg-stroke-ruled-out', 'stroke ruled out', 'conditions'),
  negated('redflag-neg-notes-weight-stable', 'no unexplained weight loss, weight stable', 'notes'),
];
