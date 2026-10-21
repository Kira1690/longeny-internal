/**
 * RRO evidence rules, version `rules-1`.
 *
 * This file is the clinician-reviewable half of the deterministic engine. The config
 * (`RroDomainConfigV1`) says how scores gate into an overall state; THIS file says what
 * counts as evidence for a score. To change any rule below, copy this file to
 * `rro-evidence-rules.v2.ts`, change the copy, bump `version`, and pass the new object to
 * `scoreDomains`. Never edit a released version: stored classifications name the version
 * they were derived under.
 *
 * Provenance. The framework document (client, 2026-10-20) gives the indicators (section 5),
 * the inputs (section 6) and the red-flag terms (section 8). It gives NO numbers. Every
 * number and every vocabulary list below is therefore PROPOSED by engineering and awaits
 * clinical sign-off; `PROPOSED_RULES` lists them so a reviewer can tick them off.
 *
 * No laboratory thresholds live here. Biomarker evidence uses only the reference tier the
 * benchmark engine already produced from the client's reference sheet.
 */
import type { BenchmarkTier, RroDomain, RroInputId } from '@longeny/types';

export const RULES_VERSION = 'rules-1';

// ── Biomarker evidence (input A) ─────────────────────────────────────────────

export type TierScores = Record<BenchmarkTier, number>;

export interface BiomarkerRules {
  /** Score for a reading whose marker has this domain as its PRIMARY mapping. */
  primary: TierScores;
  /** Score cap for a SECONDARY mapping: the tier score is min(primary score, this). */
  secondaryCap: number;
}

export interface KeywordRule {
  /** Stable id, quoted in the basis of every classification it influences. */
  id: string;
  domain: RroDomain;
  /** Evidence score this rule gives (0-4). */
  score: number;
  /** Which intake lists it reads. symptoms are input B; conditions and medications are input A. */
  fields: ('symptoms' | 'conditions' | 'medications')[];
  /** Lowercase. Matched at a word start; the end is open so stems work ('obes' finds obese, obesity). */
  terms: string[];
}

export interface FunctionalRules {
  /** Function evidence never exceeds this score; 4 is reserved for acute. */
  maxScore: number;
  /** Score given when a measurement clears its Restore cut-off ("adequate", not "strong"). */
  passScore: number;
  /** Cut-off by sex. `unknown` is used when sex is not known, and is the lower (more conservative) one. */
  grip: { restoreBelowKg: SexCutoff; reverseBelowFractionOfRestore: number };
  walkingSpeed: { restoreAtOrBelowMps: number; reverseAtOrBelowMps: number };
  sixMinuteWalk: { restoreBelowMetres: number; reverseBelowMetres: number };
  chairStand30s: { restoreBelowCount: number; reverseBelowCount: number };
  timedUpAndGo: { restoreAtOrAboveSeconds: number; reverseAtOrAboveSeconds: number };
  singleLegStand: { restoreBelowSeconds: number };
  skeletalMuscleIndex: { restoreBelow: SexCutoff };
  vo2Max: { restoreBelow: SexCutoff };
  /** Katz below this: loss of independence -> Reverse level. */
  katzReverseBelow: number;
}

export interface SexCutoff {
  male: number;
  female: number;
  unknown: number;
}

export interface TextRules {
  /** A match preceded (same clause, within `window` words) by one of these is not counted. */
  negationCues: string[];
  /** Same, for statements about relatives rather than the patient. */
  familyCues: string[];
  /** Directly after the matched term: "stroke ruled out", "gi bleeding absent". */
  trailingNegationCues: string[];
  /** After the term only when a separator (: = -) comes first: "gi bleeding: none", "stroke - no". */
  separatedNegationCues: string[];
  /** Words before the term that are inspected for a negation cue. */
  window: number;
  /** Words before the term that are inspected for a family cue. */
  familyWindow: number;
  /** List entries that mean "nothing" and are neither counted as medications nor scanned. */
  emptyEntries: string[];
  /**
   * rules-2: a hyphen between letters matches a space and the reverse ("sleep-apnoea" =
   * "sleep apnoea"). Matching only; negation and family cues still read the original text.
   * Absent / false = rules-1 behaviour.
   */
  hyphenAsSpace?: boolean;
}

export interface RroEvidenceRules {
  version: string;
  biomarker: BiomarkerRules;
  keywords: KeywordRule[];
  functional: FunctionalRules;
  text: TextRules;
  /**
   * rules-2 (G222, reviewer decision): the overall suggestion is Optimise only when at least one
   * domain carries a scored measured-function item (input C), the same evidence the transition
   * review requires (`requireFunctionEvidence`). Otherwise the overall state is null
   * ("insufficient_data", stored as a refusal) and the reasons say why. Absent / false = rules-1.
   */
  optimiseRequiresFunctionEvidence?: boolean;
}

// ── PROPOSED markers ─────────────────────────────────────────────────────────

export interface ProposedRule {
  key: string;
  description: string;
  value: string;
}

/** Everything below is engineering's proposal; none of it is in the client document. */
export const PROPOSED_RULES: readonly ProposedRule[] = [
  {
    key: 'biomarker.tier_scores',
    description: 'Reference tier to evidence score on the marker PRIMARY domain.',
    value: 'high 3, low 3, sub_optimal 1, optimal 0, above_optimal 0',
  },
  {
    key: 'biomarker.secondary_cap',
    description: 'A marker on a SECONDARY domain scores at most this.',
    value: '2',
  },
  {
    key: 'biomarker.needs_review_excluded',
    description:
      'A marker-to-domain mapping flagged needs_review feeds no score; it is recorded as excluded.',
    value: 'excluded_marker',
  },
  {
    key: 'biomarker.latest_wins',
    description:
      'Several confirmed readings of one marker: only the latest by measured date counts, even if its tier is null.',
    value: 'latest measuredAt (null = oldest; ties = later in input)',
  },
  {
    key: 'keywords.vocabulary',
    description:
      'Condition / symptom / medication vocabulary per domain and the score each gives (see KEYWORD_RULES).',
    value: 'see KEYWORD_RULES',
  },
  {
    key: 'keywords.fatigue_placement',
    description: 'Fatigue and low energy have no domain in section 5; placed in sleep_recovery.',
    value: 'sleep_recovery, score 2 (chronic or severe: 3)',
  },
  {
    key: 'keywords.medications_as_evidence',
    description:
      'A named drug is taken as evidence of the treated condition (established disease, score 3).',
    value: 'diabetes, statin and antihypertensive and antidepressant names',
  },
  {
    key: 'text.negation',
    description: 'Negation, family-history and trailing-negation cues that stop a match counting.',
    value: 'see TEXT_RULES',
  },
  {
    key: 'functional.grip',
    description:
      'Grip strength Restore cut-off (EWGSOP2 probable-sarcopenia values) and Reverse fraction.',
    value: 'Restore below 27 kg men / 16 kg women (16 when sex unknown); Reverse below 75% of that',
  },
  {
    key: 'functional.walking_speed',
    description: 'Usual walking speed.',
    value: 'Restore <= 0.8 m/s; Reverse <= 0.5 m/s',
  },
  {
    key: 'functional.six_minute_walk',
    description: 'Six-minute walk distance; no age adjustment.',
    value: 'Restore < 350 m; Reverse < 250 m',
  },
  {
    key: 'functional.chair_stand_30s',
    description: '30-second chair stand repetitions; no age or sex adjustment (conservative).',
    value: 'Restore < 8; Reverse < 4',
  },
  {
    key: 'functional.timed_up_and_go',
    description: 'Timed Up and Go.',
    value: 'Restore >= 12 s; Reverse >= 20 s',
  },
  {
    key: 'functional.single_leg_stand',
    description: 'Single-leg stand balance (Restore only; balance alone never gives Reverse).',
    value: 'Restore < 10 s',
  },
  {
    key: 'functional.skeletal_muscle_index',
    description: 'Appendicular skeletal muscle index (assumed ASMI), Restore only.',
    value: 'Restore < 7.0 kg/m2 men / 5.5 women (5.5 when sex unknown)',
  },
  {
    key: 'functional.vo2_max',
    description: 'VO2 max to cardiovascular domain, Restore only (no age adjustment).',
    value: 'Restore < 30 men / 25 women mL/kg/min (25 when sex unknown)',
  },
  {
    key: 'functional.katz',
    description: 'Activities of daily living.',
    value: 'Katz < 6 -> 3; Katz 6 with instrumental ADL not independent -> 2',
  },
  {
    key: 'functional.pass_score',
    description: 'A measurement that clears its Restore cut-off scores 1, never 0.',
    value: '1',
  },
  {
    key: 'functional.max_score',
    description: 'Function never scores above 3; 4 is reserved for acute.',
    value: '3',
  },
  {
    key: 'functional.unscored',
    description: 'skeletalMuscleMassKg has no cut-off (needs height) and is not scored.',
    value: 'not scored',
  },
];

// ── Biomarker rules ──────────────────────────────────────────────────────────

/** PROPOSED. Tier is the reference sheet's verdict; this only says how severe each tier is. */
export const BIOMARKER_RULES: BiomarkerRules = {
  primary: { high: 3, low: 3, sub_optimal: 1, optimal: 0, above_optimal: 0 },
  secondaryCap: 2,
};

// ── Keyword rules (inputs A and B) ───────────────────────────────────────────

const AB = ['conditions', 'symptoms'] as const;
const A = ['conditions'] as const;
const B = ['symptoms'] as const;
const MED = ['medications'] as const;

/** PROPOSED vocabulary, document section 5. Highest score across matches wins; they are never summed. */
export const KEYWORD_RULES: KeywordRule[] = [
  // metabolic
  {
    id: 'kw.metabolic.3.a',
    domain: 'metabolic',
    score: 3,
    fields: [...AB],
    terms: [
      'diabetes',
      'diabetic',
      'prediabet',
      'pre-diabet',
      'insulin resistan',
      'obes',
      'metabolic syndrome',
      'impaired fasting glucose',
      'high hba1c',
      'high blood sugar',
    ],
  },
  {
    id: 'kw.metabolic.3.med',
    domain: 'metabolic',
    score: 3,
    fields: [...MED],
    terms: [
      'metformin',
      'insulin',
      'glimepiride',
      'gliclazide',
      'sitagliptin',
      'empagliflozin',
      'dapagliflozin',
      'semaglutide',
      'tirzepatide',
    ],
  },
  {
    id: 'kw.metabolic.2.ab',
    domain: 'metabolic',
    score: 2,
    fields: [...AB],
    terms: ['overweight', 'belly fat', 'abdominal fat', 'high body fat', 'weight gain'],
  },
  // cardiovascular
  {
    id: 'kw.cardiovascular.3.a',
    domain: 'cardiovascular',
    score: 3,
    fields: [...AB],
    terms: [
      'hypertension',
      'high blood pressure',
      'high apob',
      'high triglycerid',
      'dyslipid',
      'high cholesterol',
      'hypercholesterol',
      'coronary',
      'heart disease',
      'heart failure',
      'heart attack',
      'myocardial infarction',
      'atrial fibrillation',
      'angina',
    ],
  },
  {
    id: 'kw.cardiovascular.3.med',
    domain: 'cardiovascular',
    score: 3,
    fields: [...MED],
    terms: [
      'atorvastatin',
      'rosuvastatin',
      'simvastatin',
      'amlodipine',
      'losartan',
      'telmisartan',
      'olmesartan',
      'valsartan',
      'ramipril',
      'enalapril',
      'lisinopril',
    ],
  },
  {
    id: 'kw.cardiovascular.2.ab',
    domain: 'cardiovascular',
    score: 2,
    fields: [...AB],
    terms: ['poor fitness', 'low stamina', 'poor cardiovascular fitness', 'breathless on exertion'],
  },
  // liver
  {
    id: 'kw.liver.3.a',
    domain: 'liver',
    score: 3,
    fields: [...AB],
    terms: [
      'fatty liver',
      'nafld',
      'masld',
      'nash',
      'hepatic steatosis',
      'abnormal liver',
      'raised liver',
      'elevated liver',
      'hepatitis',
      'cirrhosis',
    ],
  },
  // gut
  {
    id: 'kw.gut.3.ab',
    domain: 'gut',
    score: 3,
    fields: [...AB],
    terms: [
      'ibs',
      'irritable bowel',
      'persistent bloating',
      'chronic bloating',
      'constipation',
      'chronic diarrhoea',
      'chronic diarrhea',
      'dysbiosis',
      'crohn',
      'colitis',
    ],
  },
  {
    id: 'kw.gut.2.ab',
    domain: 'gut',
    score: 2,
    fields: [...AB],
    terms: ['bloating', 'indigestion', 'acid reflux', 'loose stools'],
  },
  // muscle / function
  {
    id: 'kw.muscle_function.3.ab',
    domain: 'muscle_function',
    score: 3,
    fields: [...AB],
    terms: [
      'sarcopenia',
      'major weakness',
      'severe weakness',
      'significant functional decline',
      'frailty',
      'frail',
      'recurrent falls',
    ],
  },
  {
    id: 'kw.muscle_function.2.ab',
    domain: 'muscle_function',
    score: 2,
    fields: [...AB],
    terms: [
      'muscle loss',
      'low muscle mass',
      'muscle weakness',
      'weakness',
      'poor balance',
      'poor mobility',
      'reduced mobility',
      'poor strength',
      'low strength',
      'deconditioning',
      'deconditioned',
      'joint stiffness',
    ],
  },
  // brain / mental
  {
    id: 'kw.brain_mental.3.ab',
    domain: 'brain_mental',
    score: 3,
    fields: [...AB],
    terms: [
      'cognitive impairment',
      'cognitive decline',
      'memory loss',
      'dementia',
      'depress',
      'anxiety',
      'panic attack',
      'low mood',
      'bipolar',
    ],
  },
  {
    id: 'kw.brain_mental.3.med',
    domain: 'brain_mental',
    score: 3,
    fields: [...MED],
    terms: ['sertraline', 'escitalopram', 'fluoxetine', 'citalopram', 'paroxetine'],
  },
  {
    id: 'kw.brain_mental.2.ab',
    domain: 'brain_mental',
    score: 2,
    fields: [...AB],
    terms: ['brain fog', 'poor concentration', 'forgetful', 'stress', 'burnout', 'overwhelmed'],
  },
  // sleep / recovery
  {
    id: 'kw.sleep_recovery.3.ab',
    domain: 'sleep_recovery',
    score: 3,
    fields: [...AB],
    terms: [
      'insomnia',
      'sleep apnoea',
      'sleep apnea',
      'sleep disorder',
      'severe sleep',
      'chronic fatigue',
      'severe fatigue',
      'debilitating fatigue',
      'significant fatigue',
    ],
  },
  {
    id: 'kw.sleep_recovery.2.ab',
    domain: 'sleep_recovery',
    score: 2,
    fields: [...AB],
    terms: [
      'poor sleep',
      'sleep problem',
      'trouble sleeping',
      'difficulty sleeping',
      'disturbed sleep',
      'unrefreshing sleep',
      'poor recovery',
      'snoring',
      'fatigue',
      'low energy',
      'tired',
    ],
  },
  // nutrition / lifestyle
  {
    id: 'kw.nutrition_lifestyle.3.ab',
    domain: 'nutrition_lifestyle',
    score: 3,
    fields: [...AB],
    terms: [
      'deficien',
      'anaemia',
      'anemia',
      'malnutrition',
      'smoker',
      'smoking',
      'tobacco',
      'heavy drinking',
      'alcohol dependence',
      'alcohol abuse',
      'binge drinking',
    ],
  },
  {
    id: 'kw.nutrition_lifestyle.2.ab',
    domain: 'nutrition_lifestyle',
    score: 2,
    fields: [...AB],
    terms: [
      'poor diet',
      'poor nutrition',
      'high sugar',
      'processed food',
      'low protein',
      'poor protein',
      'sedentary',
      'inactive',
      'low physical activity',
      'irregular meals',
      'skipping meals',
    ],
  },
];

/** Input id a field feeds. */
export const FIELD_INPUT: Record<'symptoms' | 'conditions' | 'medications', RroInputId> = {
  symptoms: 'B',
  conditions: 'A',
  medications: 'A',
};

// ── Text handling ────────────────────────────────────────────────────────────

/**
 * PROPOSED. A term is NOT counted when, in the same clause (clauses end at , ; . : ( ) / and
 * at "but" / "except" / "however"), one of these cues appears within `window` words before
 * it, or a trailing cue follows it. Clauses also end at "and", "or", "&", "+", "plus": a term
 * after a conjunction is judged on its own, so "no fever and vomiting blood" still flags
 * (safety first: when unsure the engine over-flags rather than misses). The bare word "not"
 * is deliberately NOT a cue ("not well controlled diabetes" must count). Examples: "no gi bleeding", "denies suicidal thoughts",
 * "no history of stroke", "non-smoker", "gi bleeding: none", "family history of diabetes".
 */
export const TEXT_RULES: TextRules = {
  negationCues: [
    'no',
    'never',
    'denies',
    'denied',
    'deny',
    'without',
    'negative for',
    'free of',
    'free from',
    'absence of',
    'absent',
    'no history of',
    'no evidence of',
    'no signs of',
    'no sign of',
    'ruled out',
    'rule out',
    'non-',
    'ex-',
    'former',
    'quit',
    'stopped',
  ],
  familyCues: [
    'family history',
    'family hx',
    'fhx',
    'father',
    'mother',
    'parent',
    'parents',
    'sibling',
    'brother',
    'sister',
    'grandfather',
    'grandmother',
    'uncle',
    'aunt',
  ],
  separatedNegationCues: ['none', 'nil', 'no', 'n/a'],
  trailingNegationCues: ['absent', 'denied', 'negative', 'ruled out', 'not present', 'excluded'],
  window: 5,
  familyWindow: 6,
  emptyEntries: ['none', 'nil', 'n/a', 'na', 'no', 'nothing', 'not applicable', '-'],
};

// ── Functional rules (input C) ───────────────────────────────────────────────

/**
 * PROPOSED cut-offs. Where a value is the published EWGSOP2 figure (grip, walking speed,
 * ASMI) it is named so; every other number is engineering's conservative choice for a
 * clinician to replace. None is age-adjusted: the engine does not use `ageYears` for function.
 */
export const FUNCTIONAL_RULES: FunctionalRules = {
  maxScore: 3,
  passScore: 1,
  grip: {
    restoreBelowKg: { male: 27, female: 16, unknown: 16 },
    reverseBelowFractionOfRestore: 0.75,
  },
  walkingSpeed: { restoreAtOrBelowMps: 0.8, reverseAtOrBelowMps: 0.5 },
  sixMinuteWalk: { restoreBelowMetres: 350, reverseBelowMetres: 250 },
  chairStand30s: { restoreBelowCount: 8, reverseBelowCount: 4 },
  timedUpAndGo: { restoreAtOrAboveSeconds: 12, reverseAtOrAboveSeconds: 20 },
  singleLegStand: { restoreBelowSeconds: 10 },
  skeletalMuscleIndex: { restoreBelow: { male: 7.0, female: 5.5, unknown: 5.5 } },
  vo2Max: { restoreBelow: { male: 30, female: 25, unknown: 25 } },
  katzReverseBelow: 6,
};

export const RRO_EVIDENCE_RULES_V1: RroEvidenceRules = {
  version: RULES_VERSION,
  biomarker: BIOMARKER_RULES,
  keywords: KEYWORD_RULES,
  functional: FUNCTIONAL_RULES,
  text: TEXT_RULES,
};
