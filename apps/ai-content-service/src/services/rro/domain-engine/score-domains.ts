/**
 * The deterministic RRO domain scoring engine (V-W11-6).
 *
 * `scoreDomains(evidence, config, rules)` is pure: no database, no clock, no network, no
 * randomness. The same input gives a deep-equal output. It does not read or write a stage;
 * `overall.state` is a suggestion for the lead physician (framework section 13).
 *
 * How it decides (framework sections 6-8, spec plan 13 section 3):
 *  1. Collect evidence per domain from inputs A (biomarkers, conditions, medications),
 *     B (symptoms), C (function) and D (behaviour signals), each item scored 0-4 by the rules.
 *  2. A domain's score is its HIGHEST-severity item, never an average. No scored item at all
 *     means `insufficient_data` (score null), and that domain is excluded from gating.
 *  3. The medication / comorbidity layer lifts domains at score 1 to 2 (config rule).
 *  4. Red flags (detected in text, or raised by a clinician) and acute scores force Reverse
 *     and clinical review. Otherwise the overall state is read from `config.gating`, which is
 *     data: this file interprets the conditions, it does not hard-code the gating rule.
 */
import {
  type DomainClassification,
  type DomainEvidenceInput,
  RRO_DOMAINS,
  type RroDetectedRedFlag,
  type RroDomain,
  type RroDomainConfigV1,
  type RroDomainEvidence,
  type RroDomainResult,
  type RroDomainStatus,
  type RroExcludedReading,
  type RroGatingCondition,
  type RroSuggestedState,
} from '@longeny/types';
import { scoreFunctional } from './functional.js';
import {
  FIELD_INPUT,
  type RroEvidenceRules,
  type TextRules,
} from './rules/rro-evidence-rules.v1.js';
import { findTerm, normaliseText } from './text-match.js';

export const MAPPING_PENDING_REASON = 'marker mapping awaiting clinical review';
export const NO_TIER_REASON = 'no usable benchmark tier';
export const UNMAPPED_REASON = 'marker is not mapped to any domain';

type Acc = { items: RroDomainEvidence[]; notes: string[] };

const item = (
  p: Partial<RroDomainEvidence> & Pick<RroDomainEvidence, 'kind' | 'text'>,
): RroDomainEvidence => ({
  input: null,
  score: null,
  ruleId: null,
  sourceIds: [],
  markerCode: null,
  reason: null,
  ...p,
});

const isScored = (e: RroDomainEvidence): e is RroDomainEvidence & { score: number } =>
  e.score !== null;

function statusOf(score: number | null): RroDomainStatus {
  if (score === null) return 'insufficient_data';
  if (score >= 4) return 'acute';
  if (score === 3) return 'reverse';
  if (score === 2) return 'restore';
  return 'optimise';
}

const time = (iso: string | null) => {
  if (iso === null) return Number.NEGATIVE_INFINITY;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
};

/** Distinct, normalised, non-empty list entries. */
function entries(list: readonly string[], text: TextRules): string[] {
  const seen = new Set<string>();
  for (const raw of list) {
    const n = normaliseText(raw);
    if (n !== '' && !text.emptyEntries.includes(n)) seen.add(n);
  }
  return [...seen];
}

// ── Input A: biomarkers ──────────────────────────────────────────────────────

function scoreBiomarkers(
  evidence: DomainEvidenceInput,
  rules: RroEvidenceRules,
  acc: Record<RroDomain, Acc>,
  excluded: RroExcludedReading[],
) {
  // Latest reading per marker. A later null-tier reading is not skipped in favour of an older one.
  const latest = new Map<string, (typeof evidence.readings)[number]>();
  for (const r of evidence.readings) {
    const cur = latest.get(r.markerCode);
    if (cur === undefined || time(r.measuredAt) >= time(cur.measuredAt))
      latest.set(r.markerCode, r);
  }

  for (const code of [...latest.keys()].sort()) {
    const reading = latest.get(code);
    if (!reading) continue;
    const mappings = evidence.markerDomains
      .filter((m) => m.markerCode === code)
      .sort((a, b) => RRO_DOMAINS.indexOf(a.domain) - RRO_DOMAINS.indexOf(b.domain));
    const label = `${code} ${reading.value} ${reading.unit}`;
    const sourceIds = reading.id ? [reading.id] : [];

    if (mappings.length === 0) {
      excluded.push({ markerCode: code, reason: UNMAPPED_REASON });
      continue;
    }
    if (reading.tier === null) {
      excluded.push({ markerCode: code, reason: NO_TIER_REASON });
      for (const m of mappings) {
        acc[m.domain].items.push(
          item({
            kind: 'excluded_reading',
            text: `${label}: ${NO_TIER_REASON}`,
            markerCode: code,
            sourceIds,
            reason: NO_TIER_REASON,
          }),
        );
        acc[m.domain].notes.push(`${code}: ${NO_TIER_REASON}`);
      }
      continue;
    }

    let used = false;
    for (const m of mappings) {
      if (m.needsReview) {
        acc[m.domain].items.push(
          item({
            kind: 'excluded_marker',
            text: `${label} (tier ${reading.tier}) not used: ${MAPPING_PENDING_REASON}`,
            markerCode: code,
            sourceIds,
            reason: MAPPING_PENDING_REASON,
          }),
        );
        acc[m.domain].notes.push(`${code}: ${MAPPING_PENDING_REASON}`);
        continue;
      }
      const base = rules.biomarker.primary[reading.tier];
      const score = m.isPrimary ? base : Math.min(base, rules.biomarker.secondaryCap);
      used = true;
      acc[m.domain].items.push(
        item({
          kind: 'biomarker',
          input: 'A',
          score,
          ruleId: `bm.tier.${reading.tier}.${m.isPrimary ? 'primary' : 'secondary'}`,
          text: `${label} is ${reading.tier} (${m.isPrimary ? 'primary' : 'secondary'} domain of this marker)`,
          markerCode: code,
          sourceIds,
        }),
      );
    }
    if (!used) excluded.push({ markerCode: code, reason: MAPPING_PENDING_REASON });
  }
}

// ── Inputs A and B: free text ────────────────────────────────────────────────

function scoreKeywords(
  intake: NonNullable<DomainEvidenceInput['intake']>,
  rules: RroEvidenceRules,
  acc: Record<RroDomain, Acc>,
) {
  for (const rule of rules.keywords) {
    for (const field of rule.fields) {
      for (const entry of entries(intake[field], rules.text)) {
        const term = findTerm(entry, rule.terms, rules.text);
        if (term === null) continue;
        acc[rule.domain].items.push(
          item({
            kind: 'keyword',
            input: FIELD_INPUT[field],
            score: rule.score,
            ruleId: rule.id,
            text: `${field}: "${entry}" matched "${term}"`,
          }),
        );
      }
    }
  }
}

// ── Red flags (framework section 8) ──────────────────────────────────────────

function detectRedFlags(
  evidence: DomainEvidenceInput,
  config: RroDomainConfigV1,
  rules: RroEvidenceRules,
): RroDetectedRedFlag[] {
  const flags: RroDetectedRedFlag[] = [];
  const intake = evidence.intake;
  if (intake) {
    const texts = [
      ...entries(intake.symptoms, rules.text),
      ...entries(intake.conditions, rules.text),
      ...entries(intake.medications, rules.text),
      ...(intake.notes ? [intake.notes] : []),
      ...(intake.functional?.note ? [intake.functional.note] : []),
    ];
    for (const flag of config.red_flags) {
      for (const text of texts) {
        const term = findTerm(text, flag.keywords, rules.text);
        if (term !== null) {
          flags.push({ code: flag.code, source: 'detected', matched: term });
          break;
        }
      }
    }
  }
  for (const f of evidence.clinicianRedFlags ?? []) {
    flags.push({ code: f.code, source: 'clinician', matched: f.note });
  }
  return flags;
}

// ── Gating ───────────────────────────────────────────────────────────────────

export interface Scored {
  domain: RroDomain;
  score: number;
}

export function gate(
  cond: RroGatingCondition,
  scored: Scored[],
  config: RroDomainConfigV1,
  hasRedFlag: boolean,
): string | null {
  const critical = (d: RroDomain) => config.domains[d].critical;
  const names = (xs: Scored[]) => xs.map((x) => `${x.domain} ${x.score}`).join(', ');
  switch (cond.rule) {
    case 'any_critical_domain_score_gte': {
      const hit = scored.filter((s) => critical(s.domain) && s.score >= cond.value);
      return hit.length ? `critical domain at ${cond.value} or above: ${names(hit)}` : null;
    }
    case 'any_domain_score_eq': {
      const hit = scored.filter((s) => s.score === cond.value);
      return hit.length ? `domain at ${cond.value}: ${names(hit)}` : null;
    }
    case 'any_noncritical_domain_score_eq': {
      const hit = scored.filter((s) => !critical(s.domain) && s.score === cond.value);
      return hit.length ? `non-critical domain at ${cond.value}: ${names(hit)}` : null;
    }
    case 'red_flag':
      return hasRedFlag ? 'red flag' : null;
  }
}

// ── The engine ───────────────────────────────────────────────────────────────

export function scoreDomains(
  evidence: DomainEvidenceInput,
  config: RroDomainConfigV1,
  rules: RroEvidenceRules,
): DomainClassification {
  const acc = {} as Record<RroDomain, Acc>;
  for (const d of RRO_DOMAINS) acc[d] = { items: [], notes: [] };
  const excludedReadings: RroExcludedReading[] = [];
  const sex = evidence.demographics?.sex;

  scoreBiomarkers(evidence, rules, acc, excludedReadings);

  const intake = evidence.intake;
  if (intake) {
    scoreKeywords(intake, rules, acc);
    if (intake.functional) {
      for (const f of scoreFunctional(intake.functional, sex, rules.functional)) {
        acc[f.domain].items.push(
          item({ kind: 'functional', input: 'C', score: f.score, ruleId: f.ruleId, text: f.text }),
        );
      }
    }
  }

  for (const s of evidence.behaviour?.signals ?? []) {
    if (!Number.isInteger(s.score) || s.score < 0 || s.score > 4) {
      throw new RangeError(`behaviour signal score must be an integer 0-4, got ${s.score}`);
    }
    acc[s.domain].items.push(
      item({
        kind: 'behaviour',
        input: 'D',
        score: s.score,
        ruleId: 'behaviour.signal',
        text: s.text,
        sourceIds: s.sourceId ? [s.sourceId] : [],
      }),
    );
  }

  const topScore = (d: RroDomain): number | null => {
    const scores = acc[d].items.filter(isScored).map((e) => e.score);
    return scores.length ? Math.max(...scores) : null;
  };

  // Medication / comorbidity layer: raises, never creates.
  const layerRule = config.medication_layer.rule;
  const medicationCount = intake ? entries(intake.medications, rules.text).length : 0;
  const comorbidityCount = intake ? entries(intake.conditions, rules.text).length : 0;
  const layerApplied =
    medicationCount >= layerRule.polypharmacy_min_regular_medications ||
    comorbidityCount >= layerRule.chronic_comorbidities_min;
  const raisedDomains: RroDomain[] = [];
  if (layerApplied) {
    for (const d of RRO_DOMAINS) {
      if (topScore(d) === layerRule.applies_to_score) {
        raisedDomains.push(d);
        acc[d].items.push(
          item({
            kind: 'layer',
            score: layerRule.raises_to_score,
            ruleId: 'layer.medication_comorbidity',
            text: `Medication / comorbidity layer (${medicationCount} medications, ${comorbidityCount} conditions) raised this domain from ${layerRule.applies_to_score} to ${layerRule.raises_to_score}`,
          }),
        );
      }
    }
  }

  const domains = {} as Record<RroDomain, RroDomainResult>;
  for (const d of RRO_DOMAINS) {
    const score = topScore(d);
    domains[d] = {
      score,
      status: statusOf(score),
      basis: acc[d].items,
      insufficientReasons:
        score === null ? ['no scored evidence for this domain', ...[...new Set(acc[d].notes)]] : [],
    };
  }

  const scored: Scored[] = RRO_DOMAINS.flatMap((d) => {
    const score = domains[d].score;
    return score === null ? [] : [{ domain: d, score }];
  });
  const insufficient = RRO_DOMAINS.filter((d) => domains[d].score === null);
  const acute = scored.filter((s) => s.score >= 4);
  const hasFunctionEvidence = RRO_DOMAINS.some((d) =>
    domains[d].basis.some((e) => e.input === 'C' && isScored(e)),
  );

  const redFlags = detectRedFlags(evidence, config, rules);
  const labelOf = (code: string) => config.red_flags.find((f) => f.code === code)?.label ?? code;

  // Review (framework section 8; plan 13 section 3.3).
  const reviewParts: string[] = [];
  if (redFlags.length) {
    reviewParts.push(
      `Red flag: ${redFlags.map((f) => `${labelOf(f.code)} (${f.source})`).join(', ')}`,
    );
  }
  if (acute.length && config.gating.acute_score_forces_review) {
    reviewParts.push(`Acute score 4 in: ${acute.map((a) => a.domain).join(', ')}`);
  }

  // Overall state.
  const reasons: string[] = [];
  let state: RroSuggestedState | null;
  if (scored.length === 0 && redFlags.length === 0) {
    state = null;
    reasons.push('No domain has scored evidence; the profile cannot be classified yet');
  } else {
    const hits = (list: RroGatingCondition[]) =>
      list.flatMap((c) => {
        const why = gate(c, scored, config, redFlags.length > 0);
        return why === null ? [] : [why];
      });
    const reverseHits = hits(config.gating.overall_reverse_if);
    const acuteForces = acute.length > 0 && config.gating.acute_score_forces_overall === 'reverse';
    if (acuteForces) reverseHits.push(`acute score 4: ${acute.map((a) => a.domain).join(', ')}`);
    // Safety invariant, not configurable: a red flag always means Reverse.
    if (redFlags.length && !reverseHits.includes('red flag')) reverseHits.push('red flag');

    if (reverseHits.length) {
      state = 'reverse';
      reasons.push(...reverseHits.map((h) => `Reverse: ${h}`));
    } else {
      const restoreHits = hits(config.gating.overall_restore_if);
      if (restoreHits.length) {
        state = 'restore';
        reasons.push(...restoreHits.map((h) => `Restore: ${h}`));
      } else if (rules.optimiseRequiresFunctionEvidence && !hasFunctionEvidence) {
        // G222: "functional capacity is adequate" (section 4) cannot be claimed without a
        // measured function. Same evidence as the transition review's requireFunctionEvidence.
        state = null;
        reasons.push(
          'Insufficient data for Optimise: no measured function (input C) is scored, so no Optimise suggestion is made and the current stage stands; no gating condition for Reverse or Restore is met',
        );
      } else {
        state = 'optimise';
        reasons.push('Optimise: no gating condition for Reverse or Restore is met');
      }
    }
    if (insufficient.length) {
      reasons.push(`Excluded from gating (no scored evidence): ${insufficient.join(', ')}`);
    }
  }

  const riskFlags: string[] = [];
  if (raisedDomains.length) riskFlags.push(layerRule.flag);
  if (acute.length) riskFlags.push('acute_score');

  return {
    configVersion: config.version,
    rulesVersion: rules.version,
    domains,
    overall: { state, reasons },
    reviewRequired: reviewParts.length > 0,
    reviewReason: reviewParts.length ? reviewParts.join('; ') : null,
    redFlags,
    riskFlags,
    layer: { medicationCount, comorbidityCount, applied: layerApplied, raisedDomains },
    excludedReadings: excludedReadings.sort((a, b) =>
      a.markerCode < b.markerCode ? -1 : a.markerCode > b.markerCode ? 1 : 0,
    ),
  };
}
