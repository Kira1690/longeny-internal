/**
 * RRO domain configuration, version v1.
 *
 * Source: LONGENY RRO Classification Framework (client document, 2026-10-20).
 * Indicator text is the document's own wording (section 5). Items marked
 * PROPOSED are ours: the document does not give them, and `proposed_items`
 * lists them so a reviewer can find them. No lab thresholds live here; those
 * come from the biomarker_reference tiers.
 */
import type { RroDomainConfigV1 } from '@longeny/types';

export const RRO_DOMAIN_CONFIG_SOURCE =
  'LONGENY RRO Classification Framework (client doc 2026-10-20)';

const VIJAY = 'Vijay Garg';

export const RRO_DOMAIN_CONFIG_V1: RroDomainConfigV1 = {
  version: 'v1',
  source: RRO_DOMAIN_CONFIG_SOURCE,
  domains: {
    metabolic: {
      label: 'Metabolic',
      indicators: {
        reverse: ['Diabetes', 'prediabetes', 'insulin resistance', 'obesity'],
        restore: ['Stable glucose but poor metabolic capacity/body composition'],
        optimise: ['Good glucose control and healthy body composition'],
        acute: ['Outside lifestyle state'],
      },
      critical: true,
      inputs: ['A', 'C', 'D'],
    },
    cardiovascular: {
      label: 'Cardiovascular',
      indicators: {
        reverse: ['Hypertension', 'high ApoB', 'high triglycerides', 'significant risk'],
        restore: ['Risk improving but fitness/recovery weak'],
        optimise: ['Controlled risk plus strong cardiovascular fitness'],
        acute: [],
      },
      critical: true,
      inputs: ['A', 'C', 'D'],
    },
    liver: {
      label: 'Liver',
      indicators: {
        reverse: ['Fatty liver', 'abnormal liver markers'],
        restore: ['Markers improving; metabolic rebuilding required'],
        optimise: ['Stable markers; prevention focus'],
        acute: [],
      },
      critical: true,
      inputs: ['A', 'B', 'D'],
    },
    gut: {
      label: 'Gut',
      indicators: {
        reverse: ['Persistent symptoms', 'IBS-type dysfunction', 'significant dysbiosis'],
        restore: ['Symptoms improved but digestive resilience incomplete'],
        optimise: ['Stable digestion plus personalised optimisation'],
        acute: [],
      },
      critical: true,
      inputs: ['A', 'B', 'D'],
    },
    muscle_function: {
      label: 'Muscle / Function',
      indicators: {
        reverse: ['Sarcopenia', 'major weakness', 'significant functional decline'],
        restore: ['Low strength, balance, mobility or muscle reserve'],
        optimise: ['Strong muscle, mobility and physical reserve'],
        acute: [],
      },
      critical: true,
      inputs: ['A', 'C', 'D'],
    },
    brain_mental: {
      label: 'Brain / Mental',
      indicators: {
        reverse: ['Material cognitive or mood symptoms requiring care'],
        restore: ['Brain fog', 'stress resilience issues', 'sleep-related deficits'],
        optimise: ['Cognitive preservation and performance'],
        acute: [],
      },
      critical: true,
      inputs: ['A', 'B', 'D'],
    },
    sleep_recovery: {
      label: 'Sleep / Recovery',
      indicators: {
        reverse: ['Significant insomnia', 'sleep-apnoea risk', 'severe disruption'],
        restore: ['Sleep improving but inconsistent'],
        optimise: ['Strong, stable sleep and recovery pattern'],
        acute: [],
      },
      critical: true,
      inputs: ['B', 'D'],
    },
    nutrition_lifestyle: {
      label: 'Nutrition / Lifestyle',
      indicators: {
        reverse: ['Deficiencies', 'severe dietary dysfunction', 'harmful habits'],
        restore: ['Rebuilding nutrition and habits'],
        optimise: ['Precision nutrition and sustainable habits'],
        acute: [],
      },
      critical: true,
      inputs: ['A', 'D'],
    },
  },
  inputs: [
    {
      id: 'A',
      label: 'Disease / Clinical Risk',
      items: [
        'diagnosed conditions',
        'biomarkers',
        'medications',
        'cardiovascular risk',
        'metabolic risk',
        'liver risk',
      ],
    },
    {
      id: 'B',
      label: 'Symptoms',
      items: [
        'bloating',
        'fatigue',
        'pain',
        'sleep problems',
        'bowel dysfunction',
        'brain fog',
        'low energy',
      ],
    },
    {
      id: 'C',
      label: 'Function',
      items: [
        'muscle mass',
        'grip strength',
        'mobility',
        'balance',
        'walking capacity',
        'VO2',
        'activities of daily living',
      ],
    },
    {
      id: 'D',
      label: 'Resilience / Behaviour',
      items: [
        'nutrition',
        'exercise',
        'sleep consistency',
        'stress',
        'adherence',
        'recovery',
        'social support',
      ],
    },
  ],
  scoring: {
    scores: [
      { score: 0, label: 'Optimised', interpretation: 'Healthy / stable' },
      {
        score: 1,
        label: 'Mild opportunity',
        interpretation: 'No active dysfunction, but improvement possible',
      },
      {
        score: 2,
        label: 'Restore-level deficit',
        interpretation: 'Meaningful impairment in function or resilience',
      },
      {
        score: 3,
        label: 'Reverse-level dysfunction',
        interpretation: 'Active clinical dysfunction or significant risk',
      },
      {
        score: 4,
        label: 'Acute case',
        interpretation:
          'Acute case; handling depends on the choice of provider and location (framework section 7)',
      },
    ],
  },
  gating: {
    model: 'gating',
    overall_reverse_if: [{ rule: 'any_critical_domain_score_gte', value: 3 }, { rule: 'red_flag' }],
    overall_restore_if: [
      { rule: 'any_domain_score_eq', value: 2 },
      { rule: 'any_noncritical_domain_score_eq', value: 3 },
    ],
    overall_optimise_otherwise: true,
    acute_score_forces_overall: 'reverse',
    acute_score_forces_review: true,
    insufficient_data_excluded: true,
  },
  red_flags: [
    {
      code: 'very_abnormal_glucose',
      label: 'very abnormal glucose',
      keywords: [
        'very abnormal glucose',
        'very high glucose',
        'very high blood sugar',
        'severe hyperglycaemia',
        'severe hyperglycemia',
        'severe hypoglycaemia',
        'severe hypoglycemia',
        'ketoacidosis',
      ],
    },
    {
      code: 'severe_hypertension',
      label: 'severe hypertension',
      keywords: [
        'severe hypertension',
        'hypertensive crisis',
        'hypertensive emergency',
        'malignant hypertension',
        'very high blood pressure',
      ],
    },
    {
      code: 'acute_neurological_symptoms',
      label: 'acute neurological symptoms',
      keywords: [
        'acute neurological',
        'sudden weakness',
        'sudden numbness',
        'facial droop',
        'slurred speech',
        'sudden vision loss',
        'sudden confusion',
        'seizure',
        'stroke',
        'transient ischaemic attack',
        'transient ischemic attack',
      ],
    },
    {
      code: 'unexplained_weight_loss',
      label: 'unexplained weight loss',
      keywords: [
        'unexplained weight loss',
        'unintentional weight loss',
        'weight loss without trying',
        'losing weight without trying',
      ],
    },
    {
      code: 'gi_bleeding',
      label: 'GI bleeding',
      keywords: [
        'gi bleeding',
        'gi bleed',
        'gastrointestinal bleeding',
        'rectal bleeding',
        'blood in stool',
        'blood in my stool',
        'black stool',
        'black tarry stool',
        'melaena',
        'melena',
        'vomiting blood',
        'haematemesis',
        'hematemesis',
      ],
    },
    {
      code: 'major_deterioration',
      label: 'major deterioration',
      keywords: [
        'major deterioration',
        'rapid deterioration',
        'sudden deterioration',
        'rapidly worsening',
        'significant decline in health',
      ],
    },
    {
      code: 'severe_depression_or_suicidality',
      label: 'severe depression or suicidality',
      keywords: [
        'suicid',
        'self-harm',
        'self harm',
        'kill myself',
        'end my life',
        'want to die',
        'severe depression',
      ],
    },
    {
      code: 'suspected_serious_disease',
      label: 'suspected serious disease',
      keywords: [
        'suspected serious disease',
        'suspected cancer',
        'suspected malignancy',
        'possible cancer',
        'suspicious lump',
        'suspicious mass',
      ],
    },
    {
      code: 'significant_medication_complication',
      label: 'significant medication complication',
      keywords: [
        'medication complication',
        'adverse drug reaction',
        'serious side effect',
        'medication overdose',
        'anaphylaxis',
        'allergic reaction to medication',
      ],
    },
  ],
  red_flag_handling: {
    action: 'clinical_review_required',
    raised_by: ['detected', 'clinician'],
    routing: 'location_based',
    human_intervention_channels: ['call', 'message', 'email'],
    mvp_behaviour:
      'PROPOSED (F3/F5): flag and notify the lead clinician; email and calendar now, SMS in Week 12; no geographic routing, in-app messaging or calls in the MVP.',
  },
  medication_layer: {
    status: 'proposed',
    pending_decision_from: VIJAY,
    creates_domain: false,
    rule: {
      polypharmacy_min_regular_medications: 5,
      chronic_comorbidities_min: 2,
      applies_to_score: 1,
      raises_to_score: 2,
      flag: 'layer_raised',
      surfaced_as_risk_flag: true,
    },
    note: 'PROPOSED. The document (section 5) says medication burden and comorbidity are a cross-cutting clinical layer, not a health pillar, and gives no number. Proposed: 5 or more regular medications, or 2 or more chronic comorbidities, raises any domain at score 1 to score 2 and records the risk flag layer_raised. It never creates a domain.',
  },
  observation_period_days: 90,
  proposed_items: [
    {
      key: 'F1_critical_domains',
      description:
        'Which domains are critical for the gating rule (section 7 says "any critical domain"; it does not list them).',
      value: 'All eight: every domain with a clinical Reverse indicator in section 5.',
      pending_decision_from: VIJAY,
    },
    {
      key: 'F2_observation_period_days',
      description:
        'Observation period for behavioural sustainability (section 10, "a defined observation period").',
      value: '90 days, matching the section 14 health-map column.',
      pending_decision_from: VIJAY,
    },
    {
      key: 'medication_layer_rule',
      description:
        'Numbers for the medication burden / comorbidity layer; the document gives none.',
      value:
        '5 or more regular medications or 2 or more chronic comorbidities raises score 1 to 2 (layer_raised).',
      pending_decision_from: VIJAY,
    },
    {
      key: 'domain_inputs',
      description:
        'Which of the section 6 inputs A-D feed each domain; the document does not map them.',
      value: 'See domains[*].inputs.',
      pending_decision_from: VIJAY,
    },
    {
      key: 'red_flag_keywords',
      description:
        "Free-text match vocabulary for the nine section 8 red flags; the nine terms are the document's, the keywords are ours.",
      value: 'See red_flags[*].keywords.',
      pending_decision_from: VIJAY,
    },
    {
      key: 'acute_forces_overall_reverse',
      description:
        'A domain at score 4 sends the overall status to Reverse and requires review (plan 13 section 3).',
      value: 'acute_score_forces_overall = reverse; acute_score_forces_review = true.',
      pending_decision_from: VIJAY,
    },
    {
      key: 'F3_acute_routing',
      description: 'Acute routing by provider and location (section 7, 8).',
      value: 'Flag and notify the lead; no geographic routing in the MVP.',
      pending_decision_from: VIJAY,
    },
  ],
};
