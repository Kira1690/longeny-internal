/**
 * Cases for the two rules-2 changes (never wrapped by `withAdequateFunction`; see index.ts).
 *
 *  - G222 (rows 6 and 19): Optimise needs measured function (input C). No function -> null
 *    ("insufficient data", the current stage stands); adequate function -> Optimise.
 *  - G221 row 4: a hyphen matches a space ("sleep-apnoea" = "sleep apnoea").
 */
import { STRONG_FUNCTION, at, input, intake, merge } from './build.js';
import type { DomainFixture } from './types.js';

const NOTHING_ABOVE_ONE = merge(at('metabolic', 'optimal'), at('liver', 'sub_optimal'));

export const GATE_FIXTURES: DomainFixture[] = [
  {
    id: 'gate-no-function-is-not-optimise',
    section: 'gating',
    source:
      '§4 Optimise "functional capacity is adequate"; §7 Overall Optimise "minimum functional criteria achieved"',
    description: 'Nothing scores above 1 but there is no measured function: no Optimise suggestion',
    input: input({ bm: NOTHING_ABOVE_ONE }),
    expect: { overall: null, reviewRequired: false, domains: { metabolic: 'optimise' } },
  },
  {
    id: 'gate-adequate-function-is-optimise',
    section: 'gating',
    source:
      '§4 Optimise "functional capacity is adequate"; §7 Overall Optimise "minimum functional criteria achieved"',
    description: 'The same profile with adequate measured function: Optimise',
    input: input({ bm: NOTHING_ABOVE_ONE, intake: intake({ functional: STRONG_FUNCTION }) }),
    expect: {
      overall: 'optimise',
      reviewRequired: false,
      domains: { muscle_function: 'optimise' },
    },
  },
  {
    id: 'gate-function-below-cutoff-is-restore-not-optimise',
    section: 'gating',
    source: '§3 Restore "function not rebuilt"',
    description: 'Measured function below the Restore cut-off: Restore, never Optimise',
    input: input({
      bm: NOTHING_ABOVE_ONE,
      intake: intake({ functional: { gripStrengthKg: 12, method: 'clinician_measured' } }),
    }),
    expect: { overall: 'restore', domains: { muscle_function: 'restore' } },
  },
  {
    id: 'gate-behaviour-is-not-function',
    section: 'gating',
    source: '§4 Optimise "functional capacity is adequate" (input C, not behaviour input D)',
    description: 'A behaviour signal (input D) is not measured function: no Optimise suggestion',
    input: {
      ...input({ bm: NOTHING_ABOVE_ONE }),
      behaviour: { signals: [{ domain: 'nutrition_lifestyle', score: 1, text: 'regular meals' }] },
    },
    expect: { overall: null },
  },
  {
    id: 'gate-restore-needs-no-function',
    section: 'gating',
    source: '§7 "Overall Restore: no domain scores 3, but ... score 2"',
    description: 'Restore is reachable without function: the new rule only withholds Optimise',
    input: input({ bm: NOTHING_ABOVE_ONE, intake: intake({ symptoms: ['poor sleep'] }) }),
    expect: { overall: 'restore', domains: { sleep_recovery: 'restore' } },
  },
  {
    id: 'gate-reverse-needs-no-function',
    section: 'gating',
    source: '§7 "Overall Reverse: any critical domain scores 3"',
    description: 'Reverse is unaffected by the missing function',
    input: input({ bm: merge(NOTHING_ABOVE_ONE, at('gut', 'high')) }),
    expect: { overall: 'reverse', domains: { gut: 'reverse' } },
  },
  {
    id: 'hyphen-sleep-apnoea-reverse',
    section: 'indicators',
    source: '§5 Sleep Reverse "sleep-apnoea risk"',
    description: 'The document spelling with a hyphen matches the "sleep apnoea" rule',
    input: input({ intake: intake({ symptoms: ['sleep-apnoea risk'] }) }),
    expect: { overall: 'reverse', domains: { sleep_recovery: 'reverse' } },
  },
  {
    id: 'hyphen-sleep-apnea-us-spelling',
    section: 'indicators',
    source: '§5 Sleep Reverse "sleep-apnoea risk" (US spelling)',
    description: '"Sleep-Apnea" (hyphen, capitals) matches the "sleep apnea" rule',
    input: input({ intake: intake({ conditions: ['Sleep-Apnea'] }) }),
    expect: { overall: 'reverse', domains: { sleep_recovery: 'reverse' } },
  },
  {
    id: 'hyphen-space-variant-still-matches',
    section: 'indicators',
    source: '§5 Sleep Reverse "sleep-apnoea risk"',
    description: 'The plain-space spelling keeps working',
    input: input({ intake: intake({ conditions: ['obstructive sleep apnoea'] }) }),
    expect: { overall: 'reverse', domains: { sleep_recovery: 'reverse' } },
  },
  {
    id: 'hyphen-negation-still-applies',
    section: 'indicators',
    source: '§8 (negation): the hyphen change must not weaken negation',
    description: '"no sleep-apnoea" is not evidence of sleep apnoea',
    input: input({ intake: intake({ symptoms: ['no sleep-apnoea'] }) }),
    expect: { overall: null, domains: { sleep_recovery: 'insufficient_data' } },
  },
  {
    id: 'hyphen-family-history-still-applies',
    section: 'indicators',
    source: '§8 (relatives): the hyphen change must not weaken the family-history rule',
    description: '"father has sleep-apnoea" is about a relative',
    input: input({ intake: intake({ conditions: ['father has sleep-apnoea'] }) }),
    expect: { overall: null, domains: { sleep_recovery: 'insufficient_data' } },
  },
];
