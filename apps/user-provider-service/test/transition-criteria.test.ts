/**
 * The transition criteria (V-W12-6), pure: hand-written evidence in, review out. Framework
 * sections 9 (Reverse to Restore), 10 (Restore to Optimise), 11 (step back), 7 and 8 (levels, red
 * flags). The end-to-end proof through the routes and the database is test/transition-review.e2e.ts.
 *
 *   bun test apps/user-provider-service/test/transition-criteria.test.ts
 */
import { describe, expect, test } from 'bun:test';
import {
  RRO_DOMAINS,
  type ReviewClassification,
  type ReviewDomainResult,
  type ReviewEvidence,
  type RroDomain,
  type RroState,
  TRANSITION_CRITERIA_V1,
  type TransitionReviewInput,
  isRedFlagStepBackFrom,
  isValidRroTransition,
  reviewSupportsTarget,
} from '@longeny/types';
import { evaluateTransitionReview } from '../src/services/transition-criteria.js';

const NOW = '2026-11-10T12:00:00.000Z';
const daysAgo = (n: number) => new Date(Date.parse(NOW) - n * 86_400_000).toISOString();

/** One domain with a score and its evidence (default: one input-A item at the same score). */
const dom = (score: number | null, evidence?: ReviewEvidence[]): ReviewDomainResult => ({
  score,
  status:
    score === null
      ? 'insufficient_data'
      : score >= 4
        ? 'acute'
        : score === 3
          ? 'reverse'
          : score === 2
            ? 'restore'
            : 'optimise',
  evidence: evidence ?? (score === null ? [] : [{ input: 'A', score }]),
});

let n = 0;
const cls = (
  ageDays: number,
  domains: Partial<Record<RroDomain, ReviewDomainResult>>,
): ReviewClassification => ({
  id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
  createdAt: daysAgo(ageDays),
  configVersion: 'v1',
  suggestedState: null,
  domains,
});

const review = (over: Partial<TransitionReviewInput> & { currentState: RroState }) =>
  evaluateTransitionReview({
    now: NOW,
    confirmedDomains: [],
    classifications: [],
    openRedFlags: [],
    config: { version: 'v1', observationPeriodDays: 90, criticalDomains: [...RRO_DOMAINS] },
    criteria: TRANSITION_CRITERIA_V1,
    ...over,
  });

const flag = (key = 'severe_hypertension') => ({
  id: '11111111-1111-4111-8111-111111111111',
  flag_key: key,
  source: 'clinician' as const,
  raised_at: daysAgo(1),
});

const met = (r: ReturnType<typeof review>) =>
  Object.fromEntries((r.forward?.criteria ?? []).map((c) => [c.key, c.met]));

// Reverse-confirmed baseline: metabolic and liver drove Reverse at score 3.
const driversConfirmed = [
  { domain: 'metabolic' as const, score: 3, status: 'reverse' as const },
  { domain: 'liver' as const, score: 3, status: 'reverse' as const },
];
const improved = cls(2, { metabolic: dom(2), liver: dom(1), muscle_function: dom(2) });

describe('Reverse to Restore (section 9: exit criteria, not elapsed time)', () => {
  test('met: drivers improved, nothing at Reverse level, no flag; no time requirement', () => {
    const r = review({
      currentState: 'reverse',
      confirmedDomains: driversConfirmed,
      classifications: [improved],
    });
    expect(r.outcome).toBe('meets_suggested_criteria');
    expect(r.forward?.target).toBe('restore');
    expect(r.forward?.meets_suggested_criteria).toBe(true);
    expect(r.step_back).toBeNull();
    expect(met(r)).toEqual({
      no_open_red_flag: true,
      classification_available: true,
      no_reverse_level_domain: true,
      clinical_markers_controlled: true,
      symptoms_improved: true,
      driving_domains_improved: true,
      stable_across_classifications: true,
    });
    // A classification created one minute ago is enough: section 9 says not elapsed time.
    const fresh = review({
      currentState: 'reverse',
      confirmedDomains: driversConfirmed,
      classifications: [{ ...improved, createdAt: daysAgo(0.0007) }],
    });
    expect(fresh.forward?.meets_suggested_criteria).toBe(true);
  });

  test('a driver that has not improved fails driving_domains_improved only', () => {
    const r = review({
      currentState: 'reverse',
      confirmedDomains: driversConfirmed,
      classifications: [cls(2, { metabolic: dom(2), liver: dom(3) })],
    });
    expect(r.outcome).toBe('criteria_not_met');
    const m = met(r);
    expect(m.driving_domains_improved).toBe(false);
    expect(m.no_reverse_level_domain).toBe(false); // liver is still 3
    expect(r.forward?.criteria.find((c) => c.key === 'driving_domains_improved')?.detail).toContain(
      'liver',
    );
  });

  test('a driver with no score now is not "improved"', () => {
    const r = review({
      currentState: 'reverse',
      confirmedDomains: driversConfirmed,
      classifications: [cls(2, { metabolic: dom(1), liver: dom(null) })],
    });
    expect(met(r).driving_domains_improved).toBe(false);
  });

  test('a new Reverse-level domain fails no_reverse_level_domain even when drivers improved', () => {
    const r = review({
      currentState: 'reverse',
      confirmedDomains: driversConfirmed,
      classifications: [cls(2, { metabolic: dom(1), liver: dom(1), gut: dom(3) })],
    });
    const m = met(r);
    expect(m.driving_domains_improved).toBe(true);
    expect(m.no_reverse_level_domain).toBe(false);
    expect(r.forward?.meets_suggested_criteria).toBe(false);
  });

  test('clinical-risk (A) and symptom (B) evidence at 3 each fail their own criterion', () => {
    const r = review({
      currentState: 'reverse',
      confirmedDomains: driversConfirmed,
      classifications: [
        cls(2, {
          metabolic: dom(2, [
            { input: 'A', score: 3 },
            { input: 'B', score: 2 },
          ]),
          liver: dom(2, [{ input: 'B', score: 3 }]),
        }),
      ],
    });
    const m = met(r);
    expect(m.clinical_markers_controlled).toBe(false);
    expect(m.symptoms_improved).toBe(false);
  });

  test('an open red flag blocks, is listed, and fails no_open_red_flag', () => {
    const r = review({
      currentState: 'reverse',
      confirmedDomains: driversConfirmed,
      classifications: [improved],
      openRedFlags: [flag('gi_bleeding')],
    });
    expect(r.forward?.meets_suggested_criteria).toBe(false);
    expect(met(r).no_open_red_flag).toBe(false);
    expect(r.blocked_by.map((f) => f.flag_key)).toEqual(['gi_bleeding']);
    expect(r.outcome).toBe('criteria_not_met');
  });

  test('no domain was ever confirmed at Reverse level: nothing to compare, not met', () => {
    const r = review({
      currentState: 'reverse',
      confirmedDomains: [],
      classifications: [improved],
    });
    expect(met(r).driving_domains_improved).toBe(false);
    expect(r.forward?.meets_suggested_criteria).toBe(false);
  });

  test('insufficient data: no classification at all', () => {
    const r = review({ currentState: 'reverse', confirmedDomains: driversConfirmed });
    expect(r.outcome).toBe('insufficient_data');
    expect(r.forward?.meets_suggested_criteria).toBe(false);
    expect(r.forward?.criteria.find((c) => c.key === 'classification_available')?.met).toBe(false);
    expect(r.basis.classification_id).toBeNull();
    expect(r.basis.classifications_considered).toBe(0);
  });

  test('stable_across_classifications uses the configured count', () => {
    const two = {
      ...TRANSITION_CRITERIA_V1,
      reverseToRestore: { minStableClassifications: 2 },
    };
    const onlyOne = review({
      currentState: 'reverse',
      confirmedDomains: driversConfirmed,
      classifications: [improved],
      criteria: two,
    });
    expect(met(onlyOne).stable_across_classifications).toBe(false);
    const bothGood = review({
      currentState: 'reverse',
      confirmedDomains: driversConfirmed,
      classifications: [improved, cls(10, { metabolic: dom(2), liver: dom(2) })],
      criteria: two,
    });
    expect(met(bothGood).stable_across_classifications).toBe(true);
    const olderBad = review({
      currentState: 'reverse',
      confirmedDomains: driversConfirmed,
      classifications: [improved, cls(10, { metabolic: dom(3), liver: dom(2) })],
      criteria: two,
    });
    expect(met(olderBad).stable_across_classifications).toBe(false);
  });

  test('a non-critical domain at 3 is Restore level, not Reverse level', () => {
    const r = review({
      currentState: 'reverse',
      confirmedDomains: [{ domain: 'metabolic', score: 3, status: 'reverse' }],
      classifications: [cls(2, { metabolic: dom(1), gut: dom(3) })],
      config: { version: 'v1', observationPeriodDays: 90, criticalDomains: ['metabolic'] },
    });
    expect(met(r).no_reverse_level_domain).toBe(true);
  });
});

/** A profile in Restore whose last N classifications all sit at Optimise level. */
const optimiseRun = (agesDays: number[]) =>
  agesDays.map((a) =>
    cls(a, {
      muscle_function: dom(1, [
        { input: 'C', score: 1 },
        { input: 'B', score: 0 },
      ]),
      cardiovascular: dom(1, [
        { input: 'C', score: 1 },
        { input: 'A', score: 0 },
      ]),
    }),
  );

describe('Restore to Optimise (section 10: four areas + observation period)', () => {
  test('met: all four areas, a stable run, the observation period elapsed, no flag', () => {
    const r = review({ currentState: 'restore', classifications: optimiseRun([1, 40, 95]) });
    expect(r.outcome).toBe('meets_suggested_criteria');
    expect(r.forward?.target).toBe('optimise');
    expect(met(r)).toEqual({
      no_open_red_flag: true,
      classification_available: true,
      all_domains_optimise_level: true,
      sufficient_evidence: true,
      clinical_stability: true,
      functional_recovery: true,
      symptom_stability: true,
      stable_across_classifications: true,
      observation_period_elapsed: true,
    });
    expect(r.step_back).toBeNull();
  });

  test('observation period not elapsed: everything else met, only that criterion fails', () => {
    const r = review({ currentState: 'restore', classifications: optimiseRun([1, 30, 60]) });
    const m = met(r);
    expect(m.observation_period_elapsed).toBe(false);
    expect(
      Object.entries(m)
        .filter(([, v]) => !v)
        .map(([k]) => k),
    ).toEqual(['observation_period_elapsed']);
    expect(r.outcome).toBe('criteria_not_met');
    expect(
      r.forward?.criteria.find((c) => c.key === 'observation_period_elapsed')?.detail,
    ).toContain('of 90 days');
  });

  test('the observation period counts back only over the consecutive qualifying run', () => {
    const broken = [
      ...optimiseRun([1, 20]),
      cls(50, { muscle_function: dom(2, [{ input: 'C', score: 2 }]), cardiovascular: dom(1) }),
      ...optimiseRun([120]),
    ];
    const r = review({ currentState: 'restore', classifications: broken });
    expect(met(r).observation_period_elapsed).toBe(false); // the run is 20 days, not 120
    expect(met(r).stable_across_classifications).toBe(true); // two qualify
  });

  test('observation period comes from the config, not a constant', () => {
    const r = review({
      currentState: 'restore',
      classifications: optimiseRun([1, 40]),
      config: { version: 'v1', observationPeriodDays: 30, criticalDomains: [...RRO_DOMAINS] },
    });
    expect(r.forward?.meets_suggested_criteria).toBe(true);
  });

  test('a domain at 2 fails all_domains_optimise_level and clinical stability when the evidence is input A', () => {
    const r = review({
      currentState: 'restore',
      classifications: [
        cls(1, {
          muscle_function: dom(1, [{ input: 'C', score: 1 }]),
          metabolic: dom(2, [{ input: 'A', score: 2 }]),
        }),
        ...optimiseRun([40, 95]),
      ],
    });
    const m = met(r);
    expect(m.all_domains_optimise_level).toBe(false);
    expect(m.clinical_stability).toBe(false);
    expect(m.stable_across_classifications).toBe(false);
    expect(m.observation_period_elapsed).toBe(false); // no qualifying run starts at the latest
  });

  test('functional recovery needs measured function (input C) and it must be adequate', () => {
    const noC = review({
      currentState: 'restore',
      classifications: [1, 40, 95].map((a) =>
        cls(a, { metabolic: dom(1, [{ input: 'A', score: 1 }]), liver: dom(0) }),
      ),
    });
    expect(met(noC).functional_recovery).toBe(false);
    expect(noC.forward?.criteria.find((c) => c.key === 'functional_recovery')?.detail).toContain(
      'No function evidence',
    );
    const weakC = review({
      currentState: 'restore',
      classifications: [1, 40, 95].map((a) =>
        cls(a, { muscle_function: dom(2, [{ input: 'C', score: 2 }]), liver: dom(0) }),
      ),
    });
    expect(met(weakC).functional_recovery).toBe(false);
  });

  test('symptom stability: symptom evidence above Optimise level fails', () => {
    const r = review({
      currentState: 'restore',
      classifications: [
        cls(1, {
          gut: dom(2, [{ input: 'B', score: 2 }]),
          muscle_function: dom(1, [{ input: 'C', score: 1 }]),
        }),
        ...optimiseRun([40, 95]),
      ],
    });
    expect(met(r).symptom_stability).toBe(false);
  });

  test('too few scored domains is not evidence of health', () => {
    const r = review({
      currentState: 'restore',
      classifications: [1, 40, 95].map((a) =>
        cls(a, { muscle_function: dom(1, [{ input: 'C', score: 1 }]) }),
      ),
    });
    expect(met(r).sufficient_evidence).toBe(false);
  });

  test('one classification is not a stable run', () => {
    const r = review({ currentState: 'restore', classifications: optimiseRun([95]) });
    expect(met(r).stable_across_classifications).toBe(false);
    expect(met(r).observation_period_elapsed).toBe(true);
    expect(r.forward?.meets_suggested_criteria).toBe(false);
  });

  test('an open red flag blocks Optimise and also suggests a step back to Reverse', () => {
    const r = review({
      currentState: 'restore',
      classifications: optimiseRun([1, 40, 95]),
      openRedFlags: [flag()],
    });
    expect(met(r).no_open_red_flag).toBe(false);
    expect(r.forward?.meets_suggested_criteria).toBe(false);
    expect(r.outcome).toBe('step_back_suggested');
    expect(r.step_back?.target).toBe('reverse');
  });

  test('insufficient data: no classification', () => {
    const r = review({ currentState: 'restore' });
    expect(r.outcome).toBe('insufficient_data');
    expect(r.forward?.target).toBe('optimise');
    expect(r.forward?.meets_suggested_criteria).toBe(false);
  });
});

describe('step back (section 11)', () => {
  test('Restore: a critical domain newly at 3 steps back to Reverse', () => {
    const r = review({
      currentState: 'restore',
      classifications: [cls(1, { metabolic: dom(3), muscle_function: dom(2) })],
    });
    expect(r.outcome).toBe('step_back_suggested');
    expect(r.step_back?.target).toBe('reverse');
    expect(r.step_back?.supported_stage).toBe('reverse');
    expect(r.step_back?.reasons.map((x) => x.key)).toEqual(['reverse_level_domain']);
  });

  test('Restore: an acute domain (4) steps back to Reverse with the acute reason', () => {
    const r = review({
      currentState: 'restore',
      classifications: [cls(1, { brain_mental: dom(4) })],
    });
    expect(r.step_back?.target).toBe('reverse');
    expect(r.step_back?.reasons.map((x) => x.key)).toContain('acute_domain');
  });

  test('Restore: an open red flag steps back to Reverse even with a good classification', () => {
    const r = review({
      currentState: 'restore',
      classifications: optimiseRun([1]),
      openRedFlags: [flag('unexplained_weight_loss')],
    });
    expect(r.step_back?.target).toBe('reverse');
    expect(r.step_back?.reasons[0]?.key).toBe('open_red_flag');
    expect(r.step_back?.reasons[0]?.detail).toContain('unexplained_weight_loss');
    expect(r.blocked_by).toHaveLength(1);
  });

  test('Restore: a domain at 2 is where the profile already is, not a step back', () => {
    const r = review({
      currentState: 'restore',
      classifications: [cls(1, { muscle_function: dom(2), sleep_recovery: dom(2) })],
    });
    expect(r.step_back).toBeNull();
    expect(r.outcome).toBe('criteria_not_met');
  });

  test('Optimise: a domain declining to 2 steps back to Restore (muscle, mobility, sleep after illness)', () => {
    const r = review({
      currentState: 'optimise',
      classifications: [cls(1, { sleep_recovery: dom(2), muscle_function: dom(1) })],
    });
    expect(r.outcome).toBe('step_back_suggested');
    expect(r.step_back?.target).toBe('restore');
    expect(r.step_back?.reasons.map((x) => x.key)).toEqual(['restore_level_domain']);
    expect(r.forward).toBeNull();
  });

  test('Optimise: a domain at 3 with no open flag: the data supports Reverse, the target is Restore', () => {
    const r = review({
      currentState: 'optimise',
      classifications: [cls(1, { metabolic: dom(3) })],
    });
    expect(r.step_back?.supported_stage).toBe('reverse');
    expect(r.step_back?.target).toBe('restore');
    expect(r.step_back?.reasons.map((x) => x.key)).toContain('reverse_not_directly_reachable');
  });

  test('Optimise: an open red flag makes Reverse the direct target (D19)', () => {
    const r = review({
      currentState: 'optimise',
      classifications: [cls(1, { metabolic: dom(3) })],
      openRedFlags: [flag('major_deterioration')],
    });
    expect(r.step_back?.target).toBe('reverse');
    expect(r.step_back?.supported_stage).toBe('reverse');
    expect(r.step_back?.reasons.map((x) => x.key)).not.toContain('reverse_not_directly_reachable');
  });

  test('Optimise with nothing wrong: no change, no forward, no step back', () => {
    const r = review({ currentState: 'optimise', classifications: optimiseRun([1, 40]) });
    expect(r.outcome).toBe('no_change');
    expect(r.forward).toBeNull();
    expect(r.step_back).toBeNull();
  });

  test('Optimise with no classification: insufficient data', () => {
    const r = review({ currentState: 'optimise' });
    expect(r.outcome).toBe('insufficient_data');
    expect(r.step_back).toBeNull();
  });

  test('only the latest classification decides a step back, not older ones', () => {
    const r = review({
      currentState: 'restore',
      classifications: [cls(1, { metabolic: dom(2) }), cls(30, { metabolic: dom(3) })],
    });
    expect(r.step_back).toBeNull();
  });
});

describe('other states and the basis', () => {
  test('Reverse never steps back; intake is not reviewed', () => {
    const rev = review({
      currentState: 'reverse',
      classifications: [cls(1, { metabolic: dom(4) })],
      openRedFlags: [flag()],
    });
    expect(rev.step_back).toBeNull();
    const intake = review({
      currentState: 'intake',
      classifications: [cls(1, { metabolic: dom(2) })],
    });
    expect(intake.outcome).toBe('not_applicable');
    expect(intake.forward).toBeNull();
    expect(intake.step_back).toBeNull();
  });

  test('the basis names the latest classification, the config and the criteria version', () => {
    const c = cls(3, { metabolic: dom(1) });
    const older = cls(9, { metabolic: dom(2) });
    const r = review({ currentState: 'restore', classifications: [c, older] });
    expect(r.basis).toEqual({
      classification_id: c.id,
      classification_created_at: c.createdAt,
      classifications_considered: 2,
      config_version: 'v1',
      criteria_version: TRANSITION_CRITERIA_V1.version,
    });
  });

  test('deterministic: the same input gives a deep-equal review', () => {
    const input: TransitionReviewInput = {
      currentState: 'reverse',
      now: NOW,
      confirmedDomains: driversConfirmed,
      classifications: [improved],
      openRedFlags: [],
      config: { version: 'v1', observationPeriodDays: 90, criticalDomains: [...RRO_DOMAINS] },
      criteria: TRANSITION_CRITERIA_V1,
    };
    expect(evaluateTransitionReview(input)).toEqual(evaluateTransitionReview(input));
  });

  test('reviewSupportsTarget: only a met forward target or the step-back target is supported', () => {
    const good = review({
      currentState: 'reverse',
      confirmedDomains: driversConfirmed,
      classifications: [improved],
    });
    expect(reviewSupportsTarget(good, 'restore')).toBe(true);
    expect(reviewSupportsTarget(good, 'optimise')).toBe(false);
    expect(reviewSupportsTarget(good, 'reverse')).toBe(false);
    const notMet = review({ currentState: 'reverse', confirmedDomains: driversConfirmed });
    expect(reviewSupportsTarget(notMet, 'restore')).toBe(false);
    const back = review({
      currentState: 'optimise',
      classifications: [cls(1, { sleep_recovery: dom(2) })],
    });
    expect(reviewSupportsTarget(back, 'restore')).toBe(true);
    expect(reviewSupportsTarget(back, 'reverse')).toBe(false);
  });
});

describe('the transition table (carry-forward D19)', () => {
  const states: RroState[] = ['intake', 'reverse', 'restore', 'optimise'];
  const today: Record<string, boolean> = {
    'intake>reverse': true,
    'reverse>restore': true,
    'reverse>intake': true,
    'restore>optimise': true,
    'restore>reverse': true,
    'optimise>restore': true,
  };

  test('without an open flag the table is exactly what it was', () => {
    for (const from of states) {
      for (const to of states) {
        if (from === to) continue;
        const expected = today[`${from}>${to}`] === true;
        expect(isValidRroTransition(from, to)).toBe(expected);
        expect(isValidRroTransition(from, to, {})).toBe(expected);
        expect(isValidRroTransition(from, to, { openRedFlag: false })).toBe(expected);
      }
    }
    expect(isValidRroTransition('optimise', 'reverse')).toBe(false);
  });

  test('with an open flag the only new edge is optimise to reverse (restore to reverse already existed)', () => {
    for (const from of states) {
      for (const to of states) {
        if (from === to) continue;
        const expected =
          today[`${from}>${to}`] === true || (from === 'optimise' && to === 'reverse');
        expect(isValidRroTransition(from, to, { openRedFlag: true })).toBe(expected);
      }
    }
  });

  test('the red-flag step back to Reverse, from each stage, with and without an open flag', () => {
    const expectations: Array<[RroState, boolean, boolean]> = [
      // [from, valid without flag, valid with flag]
      ['intake', true, true], // the first classification; not a step back
      ['reverse', false, false], // already there
      ['restore', true, true], // always an allowed edge; the flag exception also lets the lead bypass the gate
      ['optimise', false, true], // the one edge the flag opens
    ];
    for (const [from, without, withFlag] of expectations) {
      expect(isValidRroTransition(from, 'reverse')).toBe(without);
      expect(isValidRroTransition(from, 'reverse', { openRedFlag: true })).toBe(withFlag);
    }
    // Forward moves and every other edge are never opened by a flag.
    expect(isValidRroTransition('restore', 'optimise', { openRedFlag: true })).toBe(true); // taxonomy edge, still gated in the service
    expect(isValidRroTransition('intake', 'restore', { openRedFlag: true })).toBe(false);
    expect(isValidRroTransition('intake', 'optimise', { openRedFlag: true })).toBe(false);
    expect(isValidRroTransition('reverse', 'optimise', { openRedFlag: true })).toBe(false);
    expect(isValidRroTransition('optimise', 'intake', { openRedFlag: true })).toBe(false);
  });

  test('isRedFlagStepBackFrom: only restore and optimise are step-back stages', () => {
    expect(states.map((st) => [st, isRedFlagStepBackFrom(st)])).toEqual([
      ['intake', false],
      ['reverse', false],
      ['restore', true],
      ['optimise', true],
    ]);
  });
});
