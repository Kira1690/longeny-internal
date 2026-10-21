import { at, input, intake, md, rd } from './build.js';
import type { DomainFixture } from './types.js';

export const ACUTE_FIXTURES: DomainFixture[] = [
  {
    id: 'acute-single-domain',
    section: 'acute',
    source:
      '§7 score "4 Accute case"; test plan 2.4 "Any domain 4 ... → overall Reverse and review_required"',
    description: 'A caller-assessed acute score in one domain, all others optimal',
    input: input({
      bm: at('metabolic', 'optimal'),
      behaviour: {
        signals: [
          { domain: 'sleep_recovery', score: 4, text: 'acute episode assessed by clinician' },
        ],
      },
    }),
    expect: {
      overall: 'reverse',
      reviewRequired: true,
      domains: { sleep_recovery: 'acute', metabolic: 'optimise' },
      riskFlags: ['acute_score'],
    },
  },
  {
    id: 'acute-with-nothing-else',
    section: 'acute',
    source: '§7 score "4 Accute case"; test plan 2.4',
    description: 'Acute score is the only evidence',
    input: input({
      behaviour: { signals: [{ domain: 'metabolic', score: 4, text: 'outside lifestyle state' }] },
    }),
    expect: { overall: 'reverse', reviewRequired: true, domains: { metabolic: 'acute' } },
  },
];

export const INSUFFICIENT_FIXTURES: DomainFixture[] = [
  {
    id: 'insufficient-no-evidence-domain',
    section: 'insufficient_data',
    source:
      '§7 (gating reads scored domains only); test plan 2.6 "A domain with no evidence → insufficient_data, excluded from gating"',
    description: 'Metabolic scored; every other domain has no evidence',
    input: input({ bm: at('metabolic', 'sub_optimal') }),
    expect: {
      overall: 'optimise',
      domains: {
        liver: 'insufficient_data',
        gut: 'insufficient_data',
        brain_mental: 'insufficient_data',
        sleep_recovery: 'insufficient_data',
      },
    },
  },
  {
    id: 'insufficient-no-tier',
    section: 'insufficient_data',
    source: '§7; test plan 2.6 (a reading with no usable benchmark tier is no evidence)',
    description: 'A reading with a null tier scores nothing',
    input: input({
      bm: { readings: [rd('hba1c', null)], markerDomains: [md('hba1c', 'metabolic')] },
    }),
    expect: { overall: null, domains: { metabolic: 'insufficient_data' } },
  },
  {
    id: 'insufficient-unmapped-marker',
    section: 'insufficient_data',
    source: '§7; test plan 2.6 (a marker mapped to no domain feeds no domain)',
    description: 'Tiered reading with no marker-to-domain row',
    input: input({ bm: { readings: [rd('mystery', 'high')], markerDomains: [] } }),
    expect: { overall: null },
  },
  {
    id: 'insufficient-empty-intake-entries',
    section: 'insufficient_data',
    source: '§7; test plan 2.6 ("none" / "nil" are not evidence)',
    description: 'Intake lists that say nothing',
    input: input({
      intake: intake({ symptoms: ['none'], conditions: ['nil'], medications: ['n/a'] }),
    }),
    expect: { overall: null },
  },
];

export const NEEDS_REVIEW_FIXTURES: DomainFixture[] = [
  {
    id: 'needs-review-primary-feeds-nothing',
    section: 'needs_review',
    source:
      '§5/§6 (a marker mapping awaiting clinical review is not clinical evidence yet); reviewer requirement',
    description:
      'High HbA1c whose metabolic mapping is needs_review: domain stays insufficient and the basis says why',
    input: input({
      bm: {
        readings: [rd('hba1c', 'high')],
        markerDomains: [md('hba1c', 'metabolic', true, true)],
      },
    }),
    expect: {
      overall: null,
      domains: { metabolic: 'insufficient_data' },
      excludedMarkers: { metabolic: ['hba1c'] },
    },
  },
  {
    id: 'needs-review-does-not-lift-overall',
    section: 'needs_review',
    source:
      '§6 input A; reviewer requirement: needs_review markers feed nothing; §7 gating reads scores only',
    description:
      'A high needs_review marker beside an optimal domain must not make the person Reverse',
    input: input({
      bm: {
        readings: [rd('hba1c', 'high'), rd('alt', 'optimal')],
        markerDomains: [md('hba1c', 'metabolic', true, true), md('alt', 'liver')],
      },
    }),
    expect: {
      overall: 'optimise',
      domains: { metabolic: 'insufficient_data', liver: 'optimise' },
      excludedMarkers: { metabolic: ['hba1c'] },
    },
  },
  {
    id: 'needs-review-secondary-only',
    section: 'needs_review',
    source:
      '§6 input A; reviewer requirement: only the flagged mapping is excluded; the clean mapping still counts',
    description:
      'ApoB high: cardiovascular (clean) scores 3, metabolic (needs_review) feeds nothing',
    input: input({
      bm: {
        readings: [rd('apob', 'high')],
        markerDomains: [md('apob', 'cardiovascular'), md('apob', 'metabolic', false, true)],
      },
    }),
    expect: {
      overall: 'reverse',
      domains: { cardiovascular: 'reverse', metabolic: 'insufficient_data' },
      excludedMarkers: { metabolic: ['apob'] },
    },
  },
];

const FIVE_MEDS = ['paracetamol', 'omeprazole', 'cetirizine', 'ibuprofen', 'vitamin d3'];

export const MEDICATION_FIXTURES: DomainFixture[] = [
  {
    id: 'layer-polypharmacy-raises-1-to-2',
    section: 'medication_layer',
    source:
      '§5 "Medication burden and comorbidity risk should be treated as a cross-cutting clinical layer" (thresholds PROPOSED, config medication_layer)',
    description: 'Five regular medications lift a domain at 1 to 2 and record layer_raised',
    input: input({ bm: at('liver', 'sub_optimal'), intake: intake({ medications: FIVE_MEDS }) }),
    expect: { overall: 'restore', domains: { liver: 'restore' }, riskFlags: ['layer_raised'] },
  },
  {
    id: 'layer-comorbidities-raise-1-to-2',
    section: 'medication_layer',
    source: '§5 cross-cutting layer (two chronic comorbidities, PROPOSED threshold)',
    description: 'Two conditions lift a domain at 1 to 2',
    input: input({
      bm: at('liver', 'sub_optimal'),
      intake: intake({ conditions: ['asthma', 'hypothyroidism'] }),
    }),
    expect: { overall: 'restore', domains: { liver: 'restore' }, riskFlags: ['layer_raised'] },
  },
  {
    id: 'layer-below-threshold',
    section: 'medication_layer',
    source: '§5 cross-cutting layer (below the PROPOSED threshold nothing is raised)',
    description: 'Four medications and one condition do not trigger the layer',
    input: input({
      bm: at('liver', 'sub_optimal'),
      intake: intake({ medications: FIVE_MEDS.slice(0, 4), conditions: ['asthma'] }),
    }),
    expect: { overall: 'optimise', domains: { liver: 'optimise' }, riskFlags: [] },
  },
  {
    id: 'layer-never-creates-a-domain',
    section: 'medication_layer',
    source: '§5 "rather than as a separate health pillar"',
    description: 'Many medications and no scored evidence: nothing is created, no domain appears',
    input: input({ intake: intake({ medications: FIVE_MEDS }) }),
    expect: {
      overall: null,
      domains: { liver: 'insufficient_data', metabolic: 'insufficient_data' },
      riskFlags: [],
    },
  },
  {
    id: 'layer-does-not-lower-or-touch-optimal',
    section: 'medication_layer',
    source:
      '§5 cross-cutting layer raises a mild opportunity only (score 1); a score-0 domain is untouched',
    description: 'Domain at 0 stays optimal under polypharmacy',
    input: input({ bm: at('liver', 'optimal'), intake: intake({ medications: FIVE_MEDS }) }),
    // rules-2: no measured function, so no Optimise suggestion (overall null). Adding function
    // here would score muscle_function 1 and the layer would raise it: that is not this case.
    expect: { overall: null, domains: { liver: 'optimise' }, riskFlags: [] },
  },
];
