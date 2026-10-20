import { ALT, HBA1C, STRONG_FUNCTION, at, input, intake, md, merge, rd } from './build.js';
import type { DomainFixture } from './types.js';

export const GATING_FIXTURES: DomainFixture[] = [
  {
    id: 'gating-critical-3-reverse',
    section: 'gating',
    source: '§7 "Overall Reverse: any critical domain scores 3"',
    description: 'One domain at 3, the rest at 0',
    input: input({
      bm: merge(at('liver', 'high'), at('metabolic', 'optimal'), at('gut', 'optimal')),
    }),
    expect: {
      overall: 'reverse',
      domains: { liver: 'reverse', metabolic: 'optimise', gut: 'optimise' },
    },
  },
  {
    id: 'gating-not-average',
    section: 'gating',
    source: '§7 "This should be a gating model, not an average-score model."',
    description: 'Seven domains at 0 and one at 3 must still be Reverse',
    input: input({
      bm: merge(
        at('metabolic', 'optimal'),
        at('cardiovascular', 'optimal'),
        at('liver', 'optimal'),
        at('gut', 'optimal'),
        at('muscle_function', 'optimal'),
        at('brain_mental', 'optimal'),
        at('sleep_recovery', 'optimal'),
        at('nutrition_lifestyle', 'high'),
      ),
    }),
    expect: {
      overall: 'reverse',
      domains: { nutrition_lifestyle: 'reverse', metabolic: 'optimise' },
    },
  },
  {
    id: 'gating-three-beats-twos',
    section: 'gating',
    source: '§7 "Overall Reverse: any critical domain scores 3" (a 3 outranks any number of 2s)',
    description: 'Several domains at 2 and one at 3',
    input: input({
      bm: at('cardiovascular', 'high'),
      intake: intake({ symptoms: ['poor sleep', 'poor balance', 'brain fog'] }),
    }),
    expect: {
      overall: 'reverse',
      domains: { cardiovascular: 'reverse', sleep_recovery: 'restore' },
    },
  },
  {
    id: 'gating-clinician-red-flag-only',
    section: 'gating',
    source: '§7 "Overall Reverse: ... or a clinician-defined red flag is triggered."',
    description: 'Every scored domain is optimal, a clinician raises a red flag',
    input: input({
      bm: merge(at('metabolic', 'optimal'), at('liver', 'optimal')),
      clinicianRedFlags: [
        {
          code: 'suspected_serious_disease',
          raisedBy: 'dr-lead',
          note: 'suspicious finding on exam',
        },
      ],
    }),
    expect: {
      overall: 'reverse',
      reviewRequired: true,
      redFlags: ['suspected_serious_disease'],
      domains: { metabolic: 'optimise', liver: 'optimise' },
    },
  },
  {
    id: 'gating-one-domain-2-restore',
    section: 'gating',
    source:
      '§7 "Overall Restore: no uncontrolled Reverse condition remains, but one or more domains score 2."',
    description: 'One domain at 2, others optimal',
    input: input({
      bm: merge(at('liver', 'optimal'), at('metabolic', 'optimal')),
      intake: intake({ symptoms: ['poor sleep'] }),
    }),
    expect: { overall: 'restore', domains: { sleep_recovery: 'restore', liver: 'optimise' } },
  },
  {
    id: 'gating-two-domains-2-restore',
    section: 'gating',
    source: '§7 "... one or more domains score 2."',
    description: 'Two domains at 2',
    input: input({ intake: intake({ symptoms: ['poor sleep', 'poor balance'] }) }),
    expect: {
      overall: 'restore',
      domains: { sleep_recovery: 'restore', muscle_function: 'restore' },
    },
  },
  {
    id: 'gating-all-clear-optimise',
    section: 'gating',
    source: '§7 "Overall Optimise: no domain scores 3, no significant domain scores 2"',
    description: 'Domains at 0 and 1 only',
    input: input({
      bm: merge(at('metabolic', 'optimal'), at('liver', 'sub_optimal'), at('gut', 'above_optimal')),
    }),
    expect: { overall: 'optimise', reviewRequired: false, domains: { liver: 'optimise' } },
  },
  {
    id: 'gating-mild-opportunity-is-not-restore',
    section: 'gating',
    source: '§7 score 1 "Mild opportunity: No active dysfunction, but improvement possible"',
    description: 'A lone sub-optimal marker (score 1) does not leave Optimise',
    input: input({ bm: at('metabolic', 'sub_optimal') }),
    expect: { overall: 'optimise', domains: { metabolic: 'optimise' } },
  },
  {
    id: 'gating-nothing-scored',
    section: 'gating',
    source:
      '§7 (no evidence cannot be Optimise); test plan 2.6 "A domain with no evidence → insufficient_data"',
    description: 'No evidence at all: cannot be classified',
    input: input(),
    expect: { overall: null, reviewRequired: false },
  },
  {
    id: 'gating-insufficient-excluded',
    section: 'gating',
    source: '§7; test plan 2.6 "excluded from gating" (§7 gates on scored domains)',
    description:
      'Only one domain has evidence (optimal); the other seven are excluded, not counted as 3',
    input: input({ bm: at('metabolic', 'optimal') }),
    expect: { overall: 'optimise', domains: { metabolic: 'optimise', liver: 'insufficient_data' } },
  },
];

export const PROFILE_FIXTURES: DomainFixture[] = [
  {
    id: 'profile-s1-table',
    section: 'profile',
    source:
      '§1 example domain profile "Metabolic Reverse, Muscle Restore, Gut Restore, Brain Optimise, Sleep Restore"; overall Reverse',
    description: 'The five-row table from section 1 reproduced exactly',
    input: input({
      bm: merge(HBA1C('high'), at('brain_mental', 'optimal')),
      intake: intake({ symptoms: ['poor balance', 'bloating', 'poor sleep'] }),
    }),
    expect: {
      overall: 'reverse',
      domains: {
        metabolic: 'reverse',
        muscle_function: 'restore',
        gut: 'restore',
        brain_mental: 'optimise',
        sleep_recovery: 'restore',
      },
    },
  },
  {
    id: 'profile-s1-table-from-text',
    section: 'profile',
    source: '§1 example domain profile (same table, evidence given as diagnoses and symptoms)',
    description: 'Section 1 table built from a diagnosis, symptoms and a brain marker',
    input: input({
      bm: at('brain_mental', 'optimal'),
      intake: intake({
        conditions: ['type 2 diabetes'],
        symptoms: ['reduced mobility', 'indigestion', 'trouble sleeping'],
      }),
    }),
    expect: {
      overall: 'reverse',
      domains: {
        metabolic: 'reverse',
        muscle_function: 'restore',
        gut: 'restore',
        brain_mental: 'optimise',
        sleep_recovery: 'restore',
      },
    },
  },
  {
    id: 'profile-s1-fitness-vs-diabetes',
    section: 'profile',
    source:
      '§1 "A person with excellent fitness but uncontrolled diabetes remains primarily in Reverse."',
    description: 'Excellent function and cardio fitness, uncontrolled diabetes',
    input: input({
      bm: HBA1C('high'),
      intake: intake({ conditions: ['uncontrolled diabetes'], functional: STRONG_FUNCTION }),
      demographics: { sex: 'male' },
    }),
    expect: {
      overall: 'reverse',
      domains: { metabolic: 'reverse', muscle_function: 'optimise', cardiovascular: 'optimise' },
    },
  },
  {
    id: 'profile-s1-fitness-alone',
    section: 'profile',
    source: '§1 / §4 control for the diabetes case: excellent fitness with nothing else wrong',
    description: 'Same strong function, no diabetes: not Reverse',
    input: input({
      bm: HBA1C('optimal'),
      intake: intake({ functional: STRONG_FUNCTION }),
      demographics: { sex: 'male' },
    }),
    expect: {
      overall: 'optimise',
      domains: { metabolic: 'optimise', muscle_function: 'optimise', cardiovascular: 'optimise' },
    },
  },
];
