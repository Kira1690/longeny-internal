import { ALT, HBA1C, STRONG_FUNCTION, at, input, intake, merge } from './build.js';
import type { DomainFixture } from './types.js';

const pair = (
  id: string,
  direction: 'forward' | 'backward',
  before: Omit<DomainFixture, 'section' | 'pair'>,
  after: Omit<DomainFixture, 'section' | 'pair'>,
): DomainFixture[] => [
  { ...before, section: 'transitions', pair: { id, role: 'before', direction } },
  { ...after, section: 'transitions', pair: { id, role: 'after', direction } },
];

const OPTIMISE_BASE = merge(HBA1C('optimal'), ALT('optimal'), at('cardiovascular', 'optimal'));

export const TRANSITION_FIXTURES: DomainFixture[] = [
  ...pair(
    's9-reverse-to-restore',
    'forward',
    {
      id: 's9-before-reverse',
      source:
        '§9 "begins in Reverse because of high HbA1c, insulin resistance, fatty liver and obesity"',
      description: 'Before intervention',
      input: input({
        bm: merge(HBA1C('high'), ALT('high')),
        intake: intake({ conditions: ['insulin resistance', 'fatty liver', 'obesity'] }),
      }),
      expect: {
        overall: 'reverse',
        domains: { metabolic: 'reverse', liver: 'reverse' },
        redFlags: [],
      },
    },
    {
      id: 's9-after-restore',
      source:
        '§9 "relevant markers materially improve, the condition is clinically stable, symptoms improve and no major red flags remain" ... "Restore goals then shift toward rebuilding muscle, fitness ... sleep"',
      description:
        'After intervention: markers optimal, no active condition text, function and sleep still to rebuild',
      input: input({
        bm: merge(HBA1C('optimal'), ALT('optimal')),
        intake: intake({ symptoms: ['poor balance', 'poor sleep'] }),
      }),
      expect: { overall: 'restore', redFlags: [], reviewRequired: false },
    },
  ),
  ...pair(
    's10-restore-to-optimise',
    'forward',
    {
      id: 's10-before-restore',
      source: '§10 Restore: function and sleep not yet rebuilt',
      description: 'Biomarkers controlled, grip and sleep weak',
      input: input({
        bm: OPTIMISE_BASE,
        intake: intake({
          symptoms: ['poor sleep'],
          functional: { gripStrengthKg: 24, method: 'clinician_measured' },
        }),
        demographics: { sex: 'male' },
      }),
      expect: {
        overall: 'restore',
        domains: { sleep_recovery: 'restore', muscle_function: 'restore' },
      },
    },
    {
      id: 's10-after-optimise',
      source:
        '§10 "stronger evidence across four areas: Clinical stability ... Functional recovery ... Symptom stability ... Behavioural sustainability"',
      description: 'All four areas satisfied',
      input: input({
        bm: OPTIMISE_BASE,
        intake: intake({ functional: STRONG_FUNCTION }),
        demographics: { sex: 'male' },
        behaviour: {
          signals: [
            { domain: 'nutrition_lifestyle', score: 0, text: '90 days of sustained habits' },
          ],
        },
      }),
      expect: { overall: 'optimise', redFlags: [], reviewRequired: false },
    },
  ),
  {
    id: 's10-missing-clinical-stability',
    section: 'transitions',
    source:
      '§10 "Clinical stability: important biomarkers and major risks are controlled" (three of four areas met)',
    description: 'Function, symptoms and behaviour fine; HbA1c still high -> not Optimise',
    input: input({
      bm: HBA1C('high'),
      intake: intake({ functional: STRONG_FUNCTION }),
      demographics: { sex: 'male' },
    }),
    expect: { overall: 'reverse', domains: { metabolic: 'reverse' } },
  },
  {
    id: 's10-missing-functional-recovery',
    section: 'transitions',
    source:
      '§10 "Functional recovery: strength, mobility, energy, sleep ... sufficiently restored" (three of four areas met)',
    description: 'Biomarkers controlled, symptoms quiet, weak grip -> not Optimise',
    input: input({
      bm: OPTIMISE_BASE,
      intake: intake({ functional: { gripStrengthKg: 24, method: 'clinician_measured' } }),
      demographics: { sex: 'male' },
    }),
    expect: { overall: 'restore', domains: { muscle_function: 'restore' } },
  },
  {
    id: 's10-missing-symptom-stability',
    section: 'transitions',
    source:
      '§10 "Symptom stability: no major persistent symptoms remain" (three of four areas met)',
    description:
      'Persistent bloating remains -> not Optimise (§2 lists persistent bloating as Reverse)',
    input: input({
      bm: OPTIMISE_BASE,
      intake: intake({ symptoms: ['persistent bloating'], functional: STRONG_FUNCTION }),
      demographics: { sex: 'male' },
    }),
    expect: { overall: 'reverse', domains: { gut: 'reverse' } },
  },
  {
    id: 's10-missing-behaviour',
    section: 'transitions',
    source:
      '§10 "Behavioural sustainability: the person can maintain the required behaviours" (three of four areas met)',
    description: 'Inconsistent behaviour signal (2) -> not Optimise',
    input: input({
      bm: OPTIMISE_BASE,
      intake: intake({ functional: STRONG_FUNCTION }),
      demographics: { sex: 'male' },
      behaviour: {
        signals: [
          { domain: 'nutrition_lifestyle', score: 2, text: 'habits lapse after two weeks' },
        ],
      },
    }),
    expect: { overall: 'restore', domains: { nutrition_lifestyle: 'restore' } },
  },
  ...pair(
    's11-optimise-to-reverse',
    'backward',
    {
      id: 's11-before-optimise',
      source: '§11 "Optimise → Reverse if HbA1c deteriorates" (starting point)',
      description: 'Stable Optimise profile',
      input: input({
        bm: OPTIMISE_BASE,
        intake: intake({ functional: STRONG_FUNCTION }),
        demographics: { sex: 'male' },
      }),
      expect: { overall: 'optimise', domains: { metabolic: 'optimise' } },
    },
    {
      id: 's11-after-hba1c-deteriorates',
      source: '§11 "Optimise → Reverse if HbA1c deteriorates or disease develops"',
      description: 'Same person, HbA1c now high',
      input: input({
        bm: merge(HBA1C('high'), ALT('optimal'), at('cardiovascular', 'optimal')),
        intake: intake({ functional: STRONG_FUNCTION }),
        demographics: { sex: 'male' },
      }),
      expect: { overall: 'reverse', domains: { metabolic: 'reverse' } },
    },
  ),
  ...pair(
    's11-optimise-to-reverse-disease',
    'backward',
    {
      id: 's11-disease-before',
      source: '§11 "Optimise → Reverse if ... disease develops" (starting point)',
      description: 'Stable Optimise profile',
      input: input({ bm: OPTIMISE_BASE }),
      expect: { overall: 'optimise' },
    },
    {
      id: 's11-disease-after',
      source: '§11 "Optimise → Reverse if HbA1c deteriorates or disease develops"',
      description: 'A new diabetes diagnosis',
      input: input({ bm: OPTIMISE_BASE, intake: intake({ conditions: ['type 2 diabetes'] }) }),
      expect: { overall: 'reverse', domains: { metabolic: 'reverse' } },
    },
  ),
  ...pair(
    's11-optimise-to-restore-muscle',
    'backward',
    {
      id: 's11-muscle-before',
      source: '§11 "Optimise → Restore if muscle, mobility or sleep declines" (starting point)',
      description: 'Stable Optimise profile',
      input: input({
        bm: OPTIMISE_BASE,
        intake: intake({ functional: STRONG_FUNCTION }),
        demographics: { sex: 'male' },
      }),
      expect: { overall: 'optimise' },
    },
    {
      id: 's11-muscle-after',
      source:
        '§11 "Optimise → Restore if muscle, mobility or sleep declines after illness or deconditioning"',
      description: 'Grip and walking speed decline after illness',
      input: input({
        bm: OPTIMISE_BASE,
        intake: intake({
          functional: { gripStrengthKg: 24, walkingSpeedMps: 0.7, method: 'clinician_measured' },
        }),
        demographics: { sex: 'male' },
      }),
      expect: { overall: 'restore', domains: { muscle_function: 'restore' } },
    },
  ),
  ...pair(
    's11-optimise-to-restore-sleep',
    'backward',
    {
      id: 's11-sleep-before',
      source: '§11 "Optimise → Restore if muscle, mobility or sleep declines" (starting point)',
      description: 'Stable Optimise profile',
      input: input({ bm: OPTIMISE_BASE }),
      expect: { overall: 'optimise' },
    },
    {
      id: 's11-sleep-after',
      source: '§11 "Optimise → Restore if muscle, mobility or sleep declines"',
      description: 'Sleep declines',
      input: input({ bm: OPTIMISE_BASE, intake: intake({ symptoms: ['disturbed sleep'] }) }),
      expect: { overall: 'restore', domains: { sleep_recovery: 'restore' } },
    },
  ),
];
