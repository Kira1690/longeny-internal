import type { RroDomain } from '@longeny/types';
/** Section 2, 3 and 5 indicator wording turned into one-finding fixtures. */
import { input, intake } from './build.js';
import type { DomainFixture } from './types.js';

const rev = (
  id: string,
  domain: RroDomain,
  source: string,
  field: 'conditions' | 'symptoms',
  text: string,
): DomainFixture => ({
  id,
  section: 'indicators',
  source,
  description: `"${text}" -> ${domain} Reverse`,
  input: input({ intake: intake({ [field]: [text] }) }),
  expect: { overall: 'reverse', domains: { [domain]: 'reverse' } },
});
const res = (
  id: string,
  domain: RroDomain,
  source: string,
  text: string,
  field: 'conditions' | 'symptoms' = 'symptoms',
): DomainFixture => ({
  id,
  section: 'indicators',
  source,
  description: `"${text}" -> ${domain} Restore`,
  input: input({ intake: intake({ [field]: [text] }) }),
  expect: { overall: 'restore', domains: { [domain]: 'restore' } },
});

export const INDICATOR_FIXTURES: DomainFixture[] = [
  rev(
    'ind-metabolic-insulin-resistance',
    'metabolic',
    '§5 Metabolic Reverse "insulin resistance"',
    'conditions',
    'insulin resistance',
  ),
  rev(
    'ind-metabolic-prediabetes',
    'metabolic',
    '§5 Metabolic Reverse "prediabetes"',
    'conditions',
    'prediabetes',
  ),
  rev(
    'ind-cardio-hypertension',
    'cardiovascular',
    '§5 Cardiovascular Reverse "Hypertension"',
    'conditions',
    'hypertension',
  ),
  rev(
    'ind-cardio-apob',
    'cardiovascular',
    '§5 Cardiovascular Reverse "high ApoB"',
    'conditions',
    'high ApoB',
  ),
  rev('ind-liver-fatty', 'liver', '§5 Liver Reverse "Fatty liver"', 'conditions', 'fatty liver'),
  rev(
    'ind-gut-ibs',
    'gut',
    '§5 Gut Reverse "IBS-type dysfunction"',
    'conditions',
    'IBS-type symptoms',
  ),
  rev(
    'ind-gut-persistent-bloating',
    'gut',
    '§2 "persistent bloating/IBS-type symptoms"',
    'symptoms',
    'persistent bloating',
  ),
  rev(
    'ind-muscle-sarcopenia',
    'muscle_function',
    '§5 Muscle Reverse "Sarcopenia"',
    'conditions',
    'sarcopenia',
  ),
  rev(
    'ind-sleep-insomnia',
    'sleep_recovery',
    '§5 Sleep Reverse "Significant insomnia"',
    'conditions',
    'significant insomnia',
  ),
  {
    ...rev(
      'ind-sleep-apnoea-risk',
      'sleep_recovery',
      '§5 Sleep Reverse "sleep-apnoea risk"',
      'symptoms',
      'sleep-apnoea risk',
    ),
    knownGap:
      'The document spells it "sleep-apnoea" with a hyphen; the vocabulary has "sleep apnoea" and text is not hyphen-normalised, so the document\'s own wording does not match.',
  },
  rev(
    'ind-nutrition-deficiency',
    'nutrition_lifestyle',
    '§5 Nutrition Reverse "Deficiencies"',
    'conditions',
    'vitamin B12 deficiency',
  ),
  res('ind-muscle-low-mass', 'muscle_function', '§3 Restore "low muscle mass"', 'low muscle mass'),
  res('ind-muscle-poor-mobility', 'muscle_function', '§3 Restore "poor mobility"', 'poor mobility'),
  res('ind-muscle-poor-balance', 'muscle_function', '§3 Restore "poor balance"', 'poor balance'),
  res('ind-sleep-poor-sleep', 'sleep_recovery', '§3 Restore "poor sleep"', 'poor sleep'),
  res('ind-sleep-poor-recovery', 'sleep_recovery', '§3 Restore "poor recovery"', 'poor recovery'),
  res('ind-brain-fog', 'brain_mental', '§5 Brain Restore "Brain fog"', 'brain fog'),
  res(
    'ind-nutrition-poor-protein',
    'nutrition_lifestyle',
    '§3 Restore "poor protein intake"',
    'poor protein intake',
  ),
  res(
    'ind-nutrition-low-activity',
    'nutrition_lifestyle',
    '§3 Restore "low physical activity"',
    'low physical activity',
  ),
  res(
    'ind-muscle-post-weight-loss',
    'muscle_function',
    '§3 Restore "post-weight-loss muscle loss"',
    'muscle loss after weight loss',
  ),
  res(
    'ind-muscle-deconditioning',
    'muscle_function',
    '§3 Restore "deconditioning"',
    'deconditioning',
  ),
  {
    id: 'ind-cardio-low-vo2',
    section: 'indicators',
    source: '§3 Restore "low VO2 capacity"',
    description: 'VO2 max below the Restore cut-off -> cardiovascular Restore',
    input: input({
      intake: intake({ functional: { vo2MaxMlKgMin: 20, method: 'clinician_measured' } }),
      demographics: { sex: 'female' },
    }),
    expect: { overall: 'restore', domains: { cardiovascular: 'restore' } },
  },
  // Wording the document gives that the engine's proposed vocabulary does not recognise.
  {
    id: 'ind-gap-digestive-resilience',
    section: 'indicators',
    source: '§3 Restore "reduced digestive resilience"',
    description: 'Free-text Restore indicator with no vocabulary entry',
    input: input({ intake: intake({ symptoms: ['reduced digestive resilience'] }) }),
    expect: { overall: 'restore' },
    knownGap:
      'No keyword rule for "reduced digestive resilience"; evidence is lost (domain insufficient_data).',
  },
  {
    id: 'ind-gap-inconsistent-habits',
    section: 'indicators',
    source: '§3 Restore "inconsistent habits"',
    description: 'Free-text Restore indicator with no vocabulary entry',
    input: input({ intake: intake({ symptoms: ['inconsistent habits'] }) }),
    expect: { overall: 'restore' },
    knownGap:
      'No keyword rule for "inconsistent habits"; only caller-supplied behaviour signals can score input D.',
  },
  {
    id: 'ind-gap-low-confidence-after-illness',
    section: 'indicators',
    source: '§3 Restore "low confidence after illness"',
    description: 'Free-text Restore indicator with no vocabulary entry',
    input: input({ intake: intake({ symptoms: ['low confidence after illness'] }) }),
    expect: { overall: 'restore' },
    knownGap: 'No keyword rule for "low confidence after illness".',
  },
  {
    id: 'ind-gap-functional-independence',
    section: 'indicators',
    source:
      '§3 Restore "loss of functional independence" (but §5 Muscle Reverse says "significant functional decline")',
    description: 'Katz index 5: lost independence in daily living',
    input: input({
      intake: intake({
        functional: { activitiesOfDailyLiving: { katzIndex: 5 }, method: 'clinician_measured' },
      }),
    }),
    expect: { overall: 'restore', domains: { muscle_function: 'restore' } },
    knownGap:
      'Engine scores Katz < 6 as 3 (Reverse); document lists "loss of functional independence" under Restore in §3 (and a functional decline under Reverse in §5, so the document is itself ambiguous).',
  },
  {
    id: 'ind-gap-micronutrient-deficiency',
    section: 'indicators',
    source:
      '§3 Restore "micronutrient deficiencies" (but §5 Nutrition Reverse says "Deficiencies")',
    description: 'A micronutrient deficiency',
    input: input({ intake: intake({ conditions: ['iron deficiency'] }) }),
    expect: { overall: 'restore', domains: { nutrition_lifestyle: 'restore' } },
    knownGap:
      'Engine scores any deficiency as 3 (Reverse), following §5; §3 lists micronutrient deficiencies as Restore. The document conflicts with itself.',
  },
  {
    id: 'ind-gap-thyroid',
    section: 'indicators',
    source: '§2 Reverse "poorly controlled thyroid disease"',
    description: 'Poorly controlled thyroid disease',
    input: input({ intake: intake({ conditions: ['poorly controlled thyroid disease'] }) }),
    expect: { overall: 'reverse' },
    knownGap:
      'No vocabulary for thyroid disease; no domain is named for it in the document either.',
  },
  {
    id: 'ind-gap-pcos',
    section: 'indicators',
    source: '§2 Reverse "PCOS with metabolic dysfunction"',
    description: 'PCOS with metabolic dysfunction',
    input: input({ intake: intake({ conditions: ['PCOS with metabolic dysfunction'] }) }),
    expect: { overall: 'reverse' },
    knownGap: 'No keyword for PCOS or "metabolic dysfunction".',
  },
  {
    id: 'ind-gap-early-cognitive',
    section: 'indicators',
    source: '§2 Reverse "early cognitive symptoms requiring evaluation"',
    description: 'Early cognitive symptoms',
    input: input({ intake: intake({ symptoms: ['early cognitive symptoms'] }) }),
    expect: { overall: 'reverse', domains: { brain_mental: 'reverse' } },
    knownGap:
      'Vocabulary has "cognitive impairment" / "cognitive decline" but not "early cognitive symptoms".',
  },
  {
    id: 'ind-gap-inflammatory',
    section: 'indicators',
    source: '§2 Reverse "active inflammation" / "inflammatory dysfunction"',
    description: 'Inflammatory dysfunction',
    input: input({ intake: intake({ conditions: ['inflammatory dysfunction'] }) }),
    expect: { overall: 'reverse' },
    knownGap: 'No keyword for inflammation; the document names no domain for it.',
  },
];
