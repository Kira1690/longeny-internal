/**
 * Deterministic RRO domain engine (V-W11-6), pure unit tests. Test plan week-11 sections 2 and 3.
 *
 *   bun test apps/ai-content-service/test/domain-engine.test.ts
 *
 * No database, no clock: the engine is a pure function of (evidence, config, rules).
 */
import { describe, expect, test } from 'bun:test';
import {
  type BenchmarkTier,
  type DomainEvidenceInput,
  RRO_DOMAINS,
  RRO_RED_FLAG_CODES,
  type RroDomain,
  type RroDomainConfigV1,
} from '@longeny/types';
import { RRO_DOMAIN_CONFIG_V1 } from '../src/db/reference-data/rro-domain-config.v1.js';
import {
  PROPOSED_RULES,
  RRO_EVIDENCE_RULES_V1,
  RULES_VERSION,
} from '../src/services/rro/domain-engine/rules/rro-evidence-rules.v1.js';
import { scoreDomains } from '../src/services/rro/domain-engine/score-domains.js';
import { findTerm } from '../src/services/rro/domain-engine/text-match.js';

const config = RRO_DOMAIN_CONFIG_V1;
const rules = RRO_EVIDENCE_RULES_V1;

const md = (markerCode: string, domain: RroDomain, isPrimary = true, needsReview = false) => ({
  markerCode,
  domain,
  isPrimary,
  needsReview,
});
const rd = (
  markerCode: string,
  tier: BenchmarkTier | null,
  measuredAt: string | null = '2026-01-01T00:00:00.000Z',
) => ({
  id: `r-${markerCode}-${measuredAt}`,
  markerCode,
  tier,
  confirmed: true as const,
  measuredAt,
  value: 1,
  unit: 'u',
});
const intake = (p: Partial<NonNullable<DomainEvidenceInput['intake']>> = {}) => ({
  symptoms: [],
  conditions: [],
  medications: [],
  ...p,
});
const run = (e: Partial<DomainEvidenceInput> = {}, c: RroDomainConfigV1 = config) =>
  scoreDomains({ intake: null, readings: [], markerDomains: [], ...e }, c, rules);

const scores = (r: ReturnType<typeof run>) =>
  Object.fromEntries(RRO_DOMAINS.map((d) => [d, r.domains[d].score]));

/** A domain at exactly `score`, built from a biomarker on a made-up primary marker. */
function domainAt(domain: RroDomain, tier: BenchmarkTier) {
  const code = `m_${domain}`;
  return { markerDomains: [md(code, domain)], readings: [rd(code, tier)] };
}
const merge = (...parts: Partial<DomainEvidenceInput>[]): Partial<DomainEvidenceInput> => ({
  markerDomains: parts.flatMap((p) => p.markerDomains ?? []),
  readings: parts.flatMap((p) => p.readings ?? []),
});

describe('2.1 the framework section 1 worked example', () => {
  const r = run({
    ...merge(domainAt('metabolic', 'high'), domainAt('brain_mental', 'optimal')),
    intake: intake({ symptoms: ['poor balance', 'bloating', 'poor sleep'] }),
  });
  test('per-domain statuses', () => {
    expect(r.domains.metabolic.status).toBe('reverse');
    expect(r.domains.muscle_function.status).toBe('restore');
    expect(r.domains.gut.status).toBe('restore');
    expect(r.domains.brain_mental.status).toBe('optimise');
    expect(r.domains.sleep_recovery.status).toBe('restore');
  });
  test('overall is Reverse, naming the domain', () => {
    expect(r.overall.state).toBe('reverse');
    expect(r.overall.reasons.join(' ')).toContain('metabolic 3');
  });
  test('domains without evidence are insufficient and listed as excluded', () => {
    expect(r.domains.liver.status).toBe('insufficient_data');
    expect(r.overall.reasons.join(' ')).toContain('Excluded from gating');
  });
  test('every scored domain carries a basis naming inputs and rules', () => {
    const basis = r.domains.gut.basis[0];
    expect(basis?.input).toBe('B');
    expect(basis?.ruleId).toBe('kw.gut.2.ab');
    expect(r.domains.metabolic.basis[0]?.input).toBe('A');
  });
});

describe('2.2 gating', () => {
  test('all domains 0 or 1 -> Optimise', () => {
    const r = run(
      merge(
        domainAt('metabolic', 'optimal'),
        domainAt('liver', 'sub_optimal'),
        domainAt('gut', 'above_optimal'),
      ),
    );
    expect(r.overall.state).toBe('optimise');
    expect(r.reviewRequired).toBe(false);
  });
  test('one domain at 2 -> Restore', () => {
    const r = run({
      ...domainAt('liver', 'optimal'),
      intake: intake({ symptoms: ['poor sleep'] }),
    });
    expect(r.domains.sleep_recovery.score).toBe(2);
    expect(r.overall.state).toBe('restore');
  });
  test('one critical domain at 3 -> Reverse', () => {
    expect(run(domainAt('liver', 'high')).overall.state).toBe('reverse');
  });
  test('the score is the highest evidence, never an average', () => {
    const r = run({
      ...merge(domainAt('metabolic', 'optimal')),
      intake: intake({ conditions: ['type 2 diabetes'] }),
    });
    expect(r.domains.metabolic.score).toBe(3);
  });
});

describe('2.3 fitness never offsets disease', () => {
  test('excellent function, uncontrolled HbA1c -> Reverse', () => {
    const r = run({
      ...domainAt('metabolic', 'high'),
      intake: intake({
        symptoms: ['none'],
        functional: {
          gripStrengthKg: 55,
          walkingSpeedMps: 1.6,
          chairStand30sCount: 30,
          vo2MaxMlKgMin: 55,
          method: 'clinician_measured',
          activitiesOfDailyLiving: { katzIndex: 6, instrumentalAdlIndependent: true },
        },
      }),
      demographics: { sex: 'male' },
    });
    expect(r.domains.muscle_function.score).toBe(1);
    expect(r.domains.cardiovascular.score).toBe(1);
    expect(r.domains.metabolic.score).toBe(3);
    expect(r.overall.state).toBe('reverse');
  });
});

describe('2.4 acute score and red flags force review', () => {
  test('a domain at 4 -> Reverse and review', () => {
    const r = run({
      behaviour: { signals: [{ domain: 'metabolic', score: 4, text: 'outside lifestyle state' }] },
    });
    expect(r.domains.metabolic.status).toBe('acute');
    expect(r.overall.state).toBe('reverse');
    expect(r.reviewRequired).toBe(true);
    expect(r.reviewReason).toContain('metabolic');
    expect(r.riskFlags).toContain('acute_score');
  });
  test('the review flag follows config.gating.acute_score_forces_review', () => {
    const c = structuredClone(config);
    (c.gating as { acute_score_forces_review: boolean }).acute_score_forces_review = false;
    const r = run({ behaviour: { signals: [{ domain: 'gut', score: 4, text: 'x' }] } }, c);
    expect(r.overall.state).toBe('reverse');
    expect(r.reviewRequired).toBe(false);
  });
  test('an invalid behaviour score is refused, not clamped', () => {
    expect(() => run({ behaviour: { signals: [{ domain: 'gut', score: 5, text: 'x' }] } })).toThrow(
      RangeError,
    );
  });
  test('a clinician-raised red flag -> Reverse and review, even with nothing else scored', () => {
    const r = run({
      clinicianRedFlags: [
        { code: 'major_deterioration', raisedBy: 'dr-x', note: 'seen in clinic' },
      ],
    });
    expect(r.redFlags).toEqual([
      { code: 'major_deterioration', source: 'clinician', matched: 'seen in clinic' },
    ]);
    expect(r.overall.state).toBe('reverse');
    expect(r.reviewRequired).toBe(true);
    expect(r.reviewReason).toContain('major deterioration');
  });
});

describe('2.6 insufficient data', () => {
  test('a domain with no evidence is insufficient and excluded from gating', () => {
    const r = run(domainAt('liver', 'optimal'));
    expect(r.domains.metabolic.score).toBeNull();
    expect(r.domains.metabolic.status).toBe('insufficient_data');
    expect(r.domains.metabolic.insufficientReasons.length).toBeGreaterThan(0);
    expect(r.overall.state).toBe('optimise');
  });
  test('everything insufficient -> no overall state', () => {
    const r = run();
    expect(r.overall.state).toBeNull();
    expect(Object.values(scores(r)).every((s) => s === null)).toBe(true);
    expect(r.reviewRequired).toBe(false);
  });
  test('text that matches nothing is not evidence of health', () => {
    const r = run({ intake: intake({ symptoms: ['itchy elbow'], conditions: ['none'] }) });
    expect(r.overall.state).toBeNull();
  });
  test('a red flag with nothing else scored is still Reverse', () => {
    const r = run({ intake: intake({ symptoms: ['black tarry stool'] }) });
    expect(r.overall.state).toBe('reverse');
    expect(r.reviewRequired).toBe(true);
  });
});

describe('2.7 critical and non-critical domains', () => {
  const lenient = structuredClone(config);
  lenient.domains.sleep_recovery.critical = false;
  test('a non-critical domain at 3 -> Restore', () => {
    const r = run({ intake: intake({ symptoms: ['insomnia'] }) }, lenient);
    expect(r.domains.sleep_recovery.score).toBe(3);
    expect(r.overall.state).toBe('restore');
    expect(r.overall.reasons.join(' ')).toContain('non-critical domain at 3');
  });
  test('the same evidence with the domain critical -> Reverse', () => {
    expect(run({ intake: intake({ symptoms: ['insomnia'] }) }).overall.state).toBe('reverse');
  });
  test('a non-critical domain at 4 still forces Reverse', () => {
    const r = run(
      { behaviour: { signals: [{ domain: 'sleep_recovery', score: 4, text: 'x' }] } },
      lenient,
    );
    expect(r.overall.state).toBe('reverse');
    expect(r.reviewRequired).toBe(true);
  });
  test('gating is data: changing the config changes the answer', () => {
    const c = structuredClone(config);
    c.gating.overall_reverse_if = [{ rule: 'red_flag' }];
    c.gating.overall_restore_if = [{ rule: 'any_domain_score_eq', value: 3 }];
    const r = run(domainAt('liver', 'high'), c);
    expect(r.overall.state).toBe('restore');
  });
});

describe('2.5 versions are recorded on the result', () => {
  test('config and rules versions', () => {
    const r = run(domainAt('liver', 'optimal'));
    expect(r.configVersion).toBe(config.version);
    expect(r.rulesVersion).toBe(RULES_VERSION);
    expect(RULES_VERSION).toBe('rules-1');
  });
  test('every proposed rule is listed with a value', () => {
    expect(PROPOSED_RULES.length).toBeGreaterThan(10);
    for (const p of PROPOSED_RULES) {
      expect(p.key).toBeTruthy();
      expect(p.value).toBeTruthy();
    }
  });
});

describe('biomarker evidence', () => {
  test('tier mapping on a primary domain', () => {
    const at = (tier: BenchmarkTier) => run(domainAt('liver', tier)).domains.liver.score;
    expect([at('high'), at('low'), at('sub_optimal'), at('optimal'), at('above_optimal')]).toEqual([
      3, 3, 1, 0, 0,
    ]);
  });
  test('a secondary domain is capped at 2', () => {
    const r = run({
      markerDomains: [md('apob', 'cardiovascular'), md('apob', 'metabolic', false)],
      readings: [rd('apob', 'high')],
    });
    expect(r.domains.cardiovascular.score).toBe(3);
    expect(r.domains.metabolic.score).toBe(2);
    expect(r.domains.metabolic.basis[0]?.ruleId).toBe('bm.tier.high.secondary');
  });
  test('needs_review mapping: not scored, recorded in the basis, domain insufficient', () => {
    const r = run({
      markerDomains: [md('anti_ccp', 'muscle_function', true, true)],
      readings: [rd('anti_ccp', 'high')],
    });
    const d = r.domains.muscle_function;
    expect(d.score).toBeNull();
    expect(d.status).toBe('insufficient_data');
    expect(d.basis).toEqual([
      expect.objectContaining({
        kind: 'excluded_marker',
        markerCode: 'anti_ccp',
        reason: 'marker mapping awaiting clinical review',
        score: null,
      }),
    ]);
    expect(d.insufficientReasons.join(' ')).toContain('awaiting clinical review');
    expect(r.overall.state).toBeNull();
    expect(r.excludedReadings).toEqual([
      { markerCode: 'anti_ccp', reason: 'marker mapping awaiting clinical review' },
    ]);
  });
  test('a needs_review mapping does not feed the score even when the domain has other evidence', () => {
    const r = run({
      markerDomains: [
        md('anti_ccp', 'muscle_function', true, true),
        md('other', 'muscle_function', true, false),
      ],
      readings: [rd('anti_ccp', 'high'), rd('other', 'sub_optimal')],
    });
    expect(r.domains.muscle_function.score).toBe(1);
    expect(r.overall.state).toBe('optimise');
  });
  test('a marker with one reviewed and one pending mapping scores only the reviewed one', () => {
    const r = run({
      markerDomains: [
        md('homocysteine', 'cardiovascular', true, false),
        md('homocysteine', 'nutrition_lifestyle', false, true),
      ],
      readings: [rd('homocysteine', 'high')],
    });
    expect(r.domains.cardiovascular.score).toBe(3);
    expect(r.domains.nutrition_lifestyle.score).toBeNull();
    expect(r.excludedReadings).toEqual([]);
  });
  test('a reading with no tier contributes nothing and is listed with the reason', () => {
    const r = run({ markerDomains: [md('x', 'liver')], readings: [rd('x', null)] });
    expect(r.domains.liver.score).toBeNull();
    expect(r.domains.liver.basis[0]?.kind).toBe('excluded_reading');
    expect(r.excludedReadings).toEqual([{ markerCode: 'x', reason: 'no usable benchmark tier' }]);
  });
  test('an unmapped marker is excluded with a reason', () => {
    const r = run({ readings: [rd('mystery', 'high')] });
    expect(r.excludedReadings).toEqual([
      { markerCode: 'mystery', reason: 'marker is not mapped to any domain' },
    ]);
    expect(r.overall.state).toBeNull();
  });
  test('the latest reading wins', () => {
    const r = run({
      markerDomains: [md('x', 'liver')],
      readings: [
        rd('x', 'high', '2026-01-01T00:00:00.000Z'),
        rd('x', 'optimal', '2026-03-01T00:00:00.000Z'),
        rd('x', 'high', '2025-06-01T00:00:00.000Z'),
      ],
    });
    expect(r.domains.liver.score).toBe(0);
  });
  test('a newer reading with no tier is not replaced by an older one', () => {
    const r = run({
      markerDomains: [md('x', 'liver')],
      readings: [
        rd('x', 'high', '2026-01-01T00:00:00.000Z'),
        rd('x', null, '2026-03-01T00:00:00.000Z'),
      ],
    });
    expect(r.domains.liver.score).toBeNull();
  });
});

describe('3.1 each section 8 red flag term is detected', () => {
  test('config carries all nine', () => {
    expect(config.red_flags.map((f) => f.code).sort()).toEqual([...RRO_RED_FLAG_CODES].sort());
  });
  for (const flag of RRO_DOMAIN_CONFIG_V1.red_flags) {
    test(`${flag.code}: every keyword in symptoms`, () => {
      for (const kw of flag.keywords) {
        const r = run({ intake: intake({ symptoms: [`I have ${kw} since monday`] }) });
        expect(r.redFlags.map((f) => f.code)).toContain(flag.code);
        expect(r.reviewRequired).toBe(true);
        expect(r.reviewReason).toContain(flag.label);
        expect(r.overall.state).toBe('reverse');
      }
    });
    test(`${flag.code}: detected in conditions, medications and notes too`, () => {
      const kw = flag.keywords[0] as string;
      for (const place of [{ conditions: [kw] }, { medications: [kw] }, { notes: kw }]) {
        const r = run({ intake: intake(place) });
        expect(r.redFlags).toEqual([{ code: flag.code, source: 'detected', matched: kw }]);
      }
    });
  }
});

describe('negation and family history', () => {
  const flagged = (text: string) =>
    run({ intake: intake({ symptoms: [text] }) }).redFlags.length > 0;
  for (const text of [
    'no gi bleeding',
    'No GI bleeding',
    'denies suicidal thoughts',
    'denies any suicidal ideation',
    'no history of stroke',
    'no evidence of seizure',
    'without rectal bleeding',
    'gi bleeding: none',
    'suicidal ideation - no',
    'stroke ruled out',
    'family history of stroke',
    'father had a stroke',
    'never had a seizure',
  ]) {
    test(`not flagged: "${text}"`, () => expect(flagged(text)).toBe(false));
  }
  for (const text of [
    'no fever and vomiting blood',
    'headache, black stool',
    'not well controlled but stroke last week',
    'suicidal thoughts',
    'fits and seizure',
  ]) {
    test(`still flagged: "${text}"`, () => expect(flagged(text)).toBe(true));
  }
  test('"non-smoker" and "ex-smoker" do not count as harmful habits', () => {
    const r = run({ intake: intake({ conditions: ['non-smoker', 'ex-smoker'] }) });
    expect(r.domains.nutrition_lifestyle.score).toBeNull();
  });
  test('"smoker" does', () => {
    expect(
      run({ intake: intake({ conditions: ['smoker'] }) }).domains.nutrition_lifestyle.score,
    ).toBe(3);
  });
  test('a term must start a word', () => {
    expect(findTerm('broken ribs', ['ibs'], rules.text)).toBeNull();
    expect(findTerm('distress', ['stress'], rules.text)).toBeNull();
    expect(findTerm('ibs-type symptoms', ['ibs'], rules.text)).toBe('ibs');
  });
  test('negated text does not score a domain either', () => {
    const r = run({
      intake: intake({ conditions: ['no diabetes', 'family history of hypertension'] }),
    });
    expect(r.domains.metabolic.score).toBeNull();
    expect(r.domains.cardiovascular.score).toBeNull();
  });
});

describe('keyword evidence from document section 5', () => {
  const at = (domain: RroDomain, e: Partial<NonNullable<DomainEvidenceInput['intake']>>) =>
    run({ intake: intake(e) }).domains[domain].score;
  test('Reverse indicators score 3', () => {
    expect(at('metabolic', { conditions: ['insulin resistance'] })).toBe(3);
    expect(at('metabolic', { conditions: ['prediabetes'] })).toBe(3);
    expect(at('cardiovascular', { conditions: ['hypertension'] })).toBe(3);
    expect(at('liver', { conditions: ['fatty liver'] })).toBe(3);
    expect(at('gut', { symptoms: ['persistent bloating'] })).toBe(3);
    expect(at('gut', { conditions: ['IBS'] })).toBe(3);
    expect(at('muscle_function', { conditions: ['sarcopenia'] })).toBe(3);
    expect(at('brain_mental', { symptoms: ['memory loss'] })).toBe(3);
    expect(at('sleep_recovery', { conditions: ['sleep apnoea'] })).toBe(3);
    expect(at('nutrition_lifestyle', { conditions: ['vitamin D deficiency'] })).toBe(3);
  });
  test('Restore indicators score 2', () => {
    expect(at('brain_mental', { symptoms: ['brain fog'] })).toBe(2);
    expect(at('sleep_recovery', { symptoms: ['poor sleep'] })).toBe(2);
    expect(at('nutrition_lifestyle', { symptoms: ['sedentary'] })).toBe(2);
    expect(at('gut', { symptoms: ['bloating'] })).toBe(2);
  });
  test('highest wins when several rules match', () => {
    expect(at('gut', { symptoms: ['bloating', 'constipation'] })).toBe(3);
  });
  test('a drug name is evidence of the treated condition', () => {
    expect(at('metabolic', { medications: ['Metformin 500 mg'] })).toBe(3);
  });
  test('symptoms are input B, conditions and medications input A', () => {
    const r = run({
      intake: intake({
        symptoms: ['brain fog'],
        conditions: ['depression'],
        medications: ['sertraline'],
      }),
    });
    expect(r.domains.brain_mental.basis.map((b) => b.input).sort()).toEqual(['A', 'A', 'B']);
  });
});

describe('input C: function', () => {
  const fn = (
    functional: NonNullable<DomainEvidenceInput['functional' & keyof DomainEvidenceInput]> | object,
    sex?: 'male' | 'female',
  ) =>
    run({
      intake: intake({ functional: { method: 'clinician_measured', ...functional } }),
      demographics: sex ? { sex } : undefined,
    });
  test('grip strength by sex', () => {
    expect(fn({ gripStrengthKg: 25 }, 'male').domains.muscle_function.score).toBe(2);
    expect(fn({ gripStrengthKg: 25 }, 'female').domains.muscle_function.score).toBe(1);
    expect(fn({ gripStrengthKg: 15 }, 'male').domains.muscle_function.score).toBe(3);
    expect(fn({ gripStrengthKg: 14 }, 'female').domains.muscle_function.score).toBe(2);
  });
  test('sex unknown uses the lower cut-off and says so', () => {
    const r = fn({ gripStrengthKg: 20 });
    expect(r.domains.muscle_function.score).toBe(1);
    expect(r.domains.muscle_function.basis[0]?.text).toContain('sex unknown');
    expect(fn({ gripStrengthKg: 15 }).domains.muscle_function.score).toBe(2);
  });
  test('walking, chair stand, TUG, balance', () => {
    expect(fn({ walkingSpeedMps: 0.7 }).domains.muscle_function.score).toBe(2);
    expect(fn({ walkingSpeedMps: 0.4 }).domains.muscle_function.score).toBe(3);
    expect(fn({ chairStand30sCount: 6 }).domains.muscle_function.score).toBe(2);
    expect(fn({ timedUpAndGoSeconds: 13 }).domains.muscle_function.score).toBe(2);
    expect(fn({ singleLegStandSeconds: 4 }).domains.muscle_function.score).toBe(2);
  });
  test('Katz below 6 -> 3; 6 with IADL false -> 2', () => {
    expect(fn({ activitiesOfDailyLiving: { katzIndex: 5 } }).domains.muscle_function.score).toBe(3);
    expect(
      fn({ activitiesOfDailyLiving: { katzIndex: 6, instrumentalAdlIndependent: false } }).domains
        .muscle_function.score,
    ).toBe(2);
    expect(
      fn({ activitiesOfDailyLiving: { katzIndex: 6, instrumentalAdlIndependent: true } }).domains
        .muscle_function.score,
    ).toBe(1);
  });
  test('VO2 feeds cardiovascular only, and never above Restore', () => {
    const r = fn({ vo2MaxMlKgMin: 20 }, 'male');
    expect(r.domains.cardiovascular.score).toBe(2);
    expect(r.domains.muscle_function.score).toBeNull();
    expect(r.domains.sleep_recovery.score).toBeNull();
  });
  test('function never exceeds 3', () => {
    const r = fn(
      { gripStrengthKg: 0, walkingSpeedMps: 0, activitiesOfDailyLiving: { katzIndex: 0 } },
      'male',
    );
    expect(r.domains.muscle_function.score).toBe(3);
    expect(r.reviewRequired).toBe(false);
  });
  test('self-reported values are labelled', () => {
    const r = run({
      intake: intake({ functional: { method: 'self_reported', gripStrengthKg: 30 } }),
    });
    expect(r.domains.muscle_function.basis[0]?.text).toContain('self-reported');
  });
});

describe('the medication / comorbidity layer', () => {
  const meds = (n: number) => Array.from({ length: n }, (_, i) => `drug-${i}`);
  test('5 regular medications lift a domain at 1 to 2', () => {
    const r = run({
      ...domainAt('liver', 'sub_optimal'),
      intake: intake({ medications: meds(5) }),
    });
    expect(r.domains.liver.score).toBe(2);
    expect(r.layer).toEqual({
      medicationCount: 5,
      comorbidityCount: 0,
      applied: true,
      raisedDomains: ['liver'],
    });
    expect(r.riskFlags).toContain('layer_raised');
    expect(r.domains.liver.basis.at(-1)?.kind).toBe('layer');
    expect(r.overall.state).toBe('restore');
  });
  test('2 conditions also trigger it', () => {
    const r = run({
      ...domainAt('liver', 'sub_optimal'),
      intake: intake({ conditions: ['gout', 'asthma'] }),
    });
    expect(r.domains.liver.score).toBe(2);
  });
  test('4 medications and 1 condition do not', () => {
    const r = run({
      ...domainAt('liver', 'sub_optimal'),
      intake: intake({ medications: meds(4), conditions: ['asthma'] }),
    });
    expect(r.domains.liver.score).toBe(1);
    expect(r.layer.applied).toBe(false);
    expect(r.riskFlags).not.toContain('layer_raised');
  });
  test('it does not touch domains at 0, 2, 3 or insufficient, and creates none', () => {
    const r = run({
      ...merge(domainAt('liver', 'optimal'), domainAt('gut', 'high')),
      intake: intake({ medications: meds(6), symptoms: ['poor sleep'] }),
    });
    expect(r.domains.liver.score).toBe(0);
    expect(r.domains.gut.score).toBe(3);
    expect(r.domains.sleep_recovery.score).toBe(2);
    expect(r.domains.metabolic.score).toBeNull();
    expect(Object.keys(r.domains)).toHaveLength(8);
    expect(r.layer.raisedDomains).toEqual([]);
    expect(r.riskFlags).not.toContain('layer_raised');
  });
  test('duplicate and empty entries are not counted', () => {
    const r = run({
      intake: intake({ medications: ['A', 'a', ' A ', 'none', '', 'b', 'c', 'd'] }),
    });
    expect(r.layer.medicationCount).toBe(4);
  });
  test('the thresholds come from the config', () => {
    const c = structuredClone(config);
    c.medication_layer.rule.polypharmacy_min_regular_medications = 2;
    const r = run(
      { ...domainAt('liver', 'sub_optimal'), intake: intake({ medications: meds(2) }) },
      c,
    );
    expect(r.domains.liver.score).toBe(2);
  });
});

describe('determinism', () => {
  const evidence: DomainEvidenceInput = {
    intake: intake({
      symptoms: ['bloating', 'brain fog', 'poor sleep'],
      conditions: ['type 2 diabetes', 'hypertension'],
      medications: ['metformin', 'amlodipine'],
      functional: { method: 'clinician_measured', gripStrengthKg: 20, vo2MaxMlKgMin: 22 },
    }),
    readings: [
      rd('hba1c', 'high'),
      rd('apob', 'sub_optimal'),
      rd('x', null),
      rd('anti_ccp', 'high'),
    ],
    markerDomains: [
      md('hba1c', 'metabolic'),
      md('apob', 'cardiovascular'),
      md('apob', 'metabolic', false),
      md('x', 'liver'),
      md('anti_ccp', 'muscle_function', true, true),
    ],
    demographics: { sex: 'female', ageYears: 50 },
  };
  test('same input twice gives deep-equal output', () => {
    expect(scoreDomains(evidence, config, rules)).toEqual(scoreDomains(evidence, config, rules));
  });
  test('the input is not modified and the output shares nothing with it', () => {
    const before = structuredClone(evidence);
    const out = scoreDomains(evidence, config, rules);
    expect(evidence).toEqual(before);
    out.domains.metabolic.basis.length = 0;
    expect(scoreDomains(evidence, config, rules).domains.metabolic.basis.length).toBeGreaterThan(0);
  });
  test('reading order does not change the result', () => {
    const shuffled = { ...evidence, readings: [...evidence.readings].reverse() };
    expect(scoreDomains(shuffled, config, rules).domains).toEqual(
      scoreDomains(evidence, config, rules).domains,
    );
  });
  test('the result is plain JSON', () => {
    const out = scoreDomains(evidence, config, rules);
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
  });
});
