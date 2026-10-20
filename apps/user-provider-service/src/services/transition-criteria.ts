import {
  RRO_DOMAINS,
  type ReviewClassification,
  type ReviewCriterion,
  type ReviewEvidence,
  type ReviewReason,
  type RroDomain,
  type TransitionReview,
  type TransitionReviewInput,
} from '@longeny/types';

/**
 * Transition criteria, pure and deterministic (V-W12-6). No database, no clock (`now` is an
 * input), no network, no AI. Framework sources:
 *
 *   section 9   Reverse to Restore: exit criteria, NOT elapsed time. Relevant markers have
 *               materially improved, the condition is clinically stable, symptoms improved, no
 *               major red flag remains.
 *   section 10  Restore to Optimise: clinical stability, functional recovery, symptom stability,
 *               behavioural sustainability over a defined observation period.
 *   section 11  Optimise is a loop; any stage can move backwards (Optimise to Reverse if disease
 *               develops, Optimise to Restore if muscle, mobility or sleep decline).
 *   section 7   Reverse level = a critical domain at 3 or an open red flag; Restore level = a domain
 *               at 2; 4 = acute. Section 8: an open red flag is "clinical review required".
 *   section 13  The result only ever says "meets suggested criteria" or "step-back suggested". The
 *               lead physician approves; nothing here moves a stage.
 *
 * Every number the framework leaves open lives in `TransitionCriteriaConfig` (PROPOSED).
 */

type Level = 'optimise' | 'restore' | 'reverse' | 'acute';
const RANK: Record<Level, number> = { optimise: 1, restore: 2, reverse: 3, acute: 4 };

const DAY_MS = 86_400_000;

function levelOf(score: number | null, critical: boolean): Level | null {
  if (score === null) return null;
  if (score >= 4) return 'acute';
  if (score === 3 && critical) return 'reverse';
  if (score >= 2) return 'restore';
  return 'optimise';
}

interface ScoredDomain {
  domain: RroDomain;
  score: number;
  level: Level;
  evidence: ReviewEvidence[];
}

function scoredDomains(c: ReviewClassification, critical: ReadonlySet<RroDomain>): ScoredDomain[] {
  const out: ScoredDomain[] = [];
  for (const domain of RRO_DOMAINS) {
    const d = c.domains[domain];
    if (!d || d.score === null) continue;
    const level = levelOf(d.score, critical.has(domain));
    if (level) out.push({ domain, score: d.score, level, evidence: d.evidence });
  }
  return out;
}

const list = (xs: readonly string[]) => (xs.length ? xs.join(', ') : 'none');

/** Highest scored evidence of one input across the domains, with the domains that carry it. */
function inputPeak(
  domains: ScoredDomain[],
  input: 'A' | 'B' | 'C' | 'D',
  critical: Set<RroDomain>,
) {
  let peak: number | null = null;
  const domainsAt: RroDomain[] = [];
  for (const d of domains) {
    for (const e of d.evidence) {
      if (e.input !== input || e.score === null) continue;
      // A score of 3 on a non-critical domain is Restore level (section 7 as encoded in config v1).
      const effective = e.score === 3 && !critical.has(d.domain) ? 2 : e.score;
      if (peak === null || effective > peak) {
        peak = effective;
        domainsAt.length = 0;
      }
      if (effective === peak && !domainsAt.includes(d.domain)) domainsAt.push(d.domain);
    }
  }
  return { peak, domains: domainsAt };
}

function criterion(key: string, met: boolean, detail: string): ReviewCriterion {
  return { key, met, detail };
}

/** Evaluate the review. Same input, same output. */
export function evaluateTransitionReview(input: TransitionReviewInput): TransitionReview {
  const critical = new Set<RroDomain>(input.config.criticalDomains);
  const now = Date.parse(input.now);
  const latest = input.classifications[0] ?? null;
  const latestScored = latest ? scoredDomains(latest, critical) : [];
  const flags = input.openRedFlags;

  const basis = {
    classification_id: latest?.id ?? null,
    classification_created_at: latest?.createdAt ?? null,
    classifications_considered: input.classifications.length,
    config_version: latest?.configVersion ?? input.config.version,
    criteria_version: input.criteria.version,
  };

  const base = {
    current_state: input.currentState,
    blocked_by: flags,
    basis,
  };

  if (input.currentState === 'intake') {
    return { ...base, outcome: 'not_applicable', forward: null, step_back: null };
  }

  // ── Forward ────────────────────────────────────────────────────────────────
  let forward: TransitionReview['forward'] = null;
  if (input.currentState === 'reverse') {
    forward = {
      target: 'restore',
      criteria: reverseToRestore(input, latest, latestScored, critical),
      meets_suggested_criteria: false,
    };
  } else if (input.currentState === 'restore') {
    forward = {
      target: 'optimise',
      criteria: restoreToOptimise(input, latest, latestScored, critical, now),
      meets_suggested_criteria: false,
    };
  }
  if (forward) forward.meets_suggested_criteria = forward.criteria.every((c) => c.met);

  // ── Backward (section 11) ──────────────────────────────────────────────────
  const stepBack = stepBackOf(input, latestScored, critical);

  let outcome: TransitionReview['outcome'];
  if (stepBack) outcome = 'step_back_suggested';
  else if (!latest) outcome = 'insufficient_data';
  else if (forward?.meets_suggested_criteria) outcome = 'meets_suggested_criteria';
  else if (forward) outcome = 'criteria_not_met';
  else outcome = 'no_change';

  return { ...base, outcome, forward, step_back: stepBack };
}

// ── Section 9 ────────────────────────────────────────────────────────────────

function reverseToRestore(
  input: TransitionReviewInput,
  latest: ReviewClassification | null,
  scored: ScoredDomain[],
  critical: Set<RroDomain>,
): ReviewCriterion[] {
  const out: ReviewCriterion[] = [];
  const flags = input.openRedFlags;
  out.push(
    criterion(
      'no_open_red_flag',
      flags.length === 0,
      flags.length === 0
        ? 'No open red flag (section 8, section 9 "no major red flags remain")'
        : `Open red flag: ${list(flags.map((f) => f.flag_key))}`,
    ),
  );
  if (!latest) {
    out.push(criterion('classification_available', false, 'No domain classification on record'));
    return out;
  }
  out.push(
    criterion('classification_available', true, `Latest classification ${latest.id} is on record`),
  );

  const reverseLevel = scored.filter((d) => RANK[d.level] >= RANK.reverse);
  out.push(
    criterion(
      'no_reverse_level_domain',
      reverseLevel.length === 0,
      reverseLevel.length === 0
        ? 'No domain is at Reverse level (a critical domain at 3, or 4)'
        : `Reverse level: ${list(reverseLevel.map((d) => `${d.domain}=${d.score}`))}`,
    ),
  );

  const clinical = inputPeak(scored, 'A', critical);
  out.push(
    criterion(
      'clinical_markers_controlled',
      clinical.peak === null || clinical.peak < 3,
      clinical.peak === null
        ? 'No clinical-risk evidence (input A) at Reverse level'
        : clinical.peak < 3
          ? `Highest clinical-risk evidence score is ${clinical.peak}`
          : `Clinical-risk evidence still at ${clinical.peak} in ${list(clinical.domains)}`,
    ),
  );
  const symptoms = inputPeak(scored, 'B', critical);
  out.push(
    criterion(
      'symptoms_improved',
      symptoms.peak === null || symptoms.peak < 3,
      symptoms.peak === null
        ? 'No symptom evidence (input B) at Reverse level'
        : symptoms.peak < 3
          ? `Highest symptom evidence score is ${symptoms.peak}`
          : `Symptoms still at ${symptoms.peak} in ${list(symptoms.domains)}`,
    ),
  );

  // "Relevant markers materially improve": every domain the lead confirmed at Reverse level
  // (or acute) must now score lower than it did when it was confirmed.
  const drivers = input.confirmedDomains.filter(
    (c) => c.score !== null && RANK[levelOf(c.score, critical.has(c.domain)) ?? 'optimise'] >= 3,
  );
  if (drivers.length === 0) {
    out.push(
      criterion(
        'driving_domains_improved',
        false,
        'No domain was confirmed at Reverse level, so there is nothing to compare the classification against',
      ),
    );
  } else {
    const notBetter = drivers.filter((c) => {
      const now = latest.domains[c.domain]?.score ?? null;
      return now === null || now >= (c.score as number);
    });
    out.push(
      criterion(
        'driving_domains_improved',
        notBetter.length === 0,
        notBetter.length === 0
          ? `Improved since confirmed: ${list(
              drivers.map((c) => `${c.domain} ${c.score} to ${latest.domains[c.domain]?.score}`),
            )}`
          : `Not improved: ${list(
              notBetter.map(
                (c) =>
                  `${c.domain} confirmed ${c.score}, now ${latest.domains[c.domain]?.score ?? 'no score'}`,
              ),
            )}`,
      ),
    );
  }

  const need = input.criteria.reverseToRestore.minStableClassifications;
  const recent = input.classifications.slice(0, need);
  const stable =
    recent.length >= need &&
    recent.every((c) => scoredDomains(c, critical).every((d) => RANK[d.level] < RANK.reverse));
  out.push(
    criterion(
      'stable_across_classifications',
      stable,
      stable
        ? `The latest ${need} classification(s) show no Reverse-level domain`
        : recent.length < need
          ? `Needs ${need} classification(s), ${recent.length} on record`
          : `A Reverse-level domain appears in the latest ${need} classification(s)`,
    ),
  );
  return out;
}

// ── Section 10 ───────────────────────────────────────────────────────────────

function restoreToOptimise(
  input: TransitionReviewInput,
  latest: ReviewClassification | null,
  scored: ScoredDomain[],
  critical: Set<RroDomain>,
  now: number,
): ReviewCriterion[] {
  const cfg = input.criteria.restoreToOptimise;
  const out: ReviewCriterion[] = [];
  const flags = input.openRedFlags;
  out.push(
    criterion(
      'no_open_red_flag',
      flags.length === 0,
      flags.length === 0
        ? 'No open red flag (section 4 "no important unresolved red flags exist")'
        : `Open red flag: ${list(flags.map((f) => f.flag_key))}`,
    ),
  );
  if (!latest) {
    out.push(criterion('classification_available', false, 'No domain classification on record'));
    return out;
  }
  out.push(
    criterion('classification_available', true, `Latest classification ${latest.id} is on record`),
  );

  const above = scored.filter((d) => d.score > cfg.maxOptimiseScore);
  out.push(
    criterion(
      'all_domains_optimise_level',
      above.length === 0,
      above.length === 0
        ? `Every scored domain is at ${cfg.maxOptimiseScore} or lower (section 7: no domain at 3, no significant domain at 2)`
        : `Above Optimise level: ${list(above.map((d) => `${d.domain}=${d.score}`))}`,
    ),
  );
  out.push(
    criterion(
      'sufficient_evidence',
      scored.length >= cfg.minScoredDomains,
      `${scored.length} domain(s) scored, ${cfg.minScoredDomains} needed ("insufficient data" is not evidence of health)`,
    ),
  );

  const area = (
    key: string,
    inputId: 'A' | 'B' | 'C',
    label: string,
    evidenceRequired: boolean,
  ): ReviewCriterion => {
    const p = inputPeak(scored, inputId, critical);
    if (p.peak === null) {
      return criterion(
        key,
        !evidenceRequired,
        evidenceRequired
          ? `No ${label} evidence (input ${inputId}) in the latest classification`
          : `No ${label} evidence (input ${inputId}) above Optimise level`,
      );
    }
    return criterion(
      key,
      p.peak <= cfg.maxOptimiseScore,
      p.peak <= cfg.maxOptimiseScore
        ? `Highest ${label} evidence score is ${p.peak}`
        : `${label} evidence at ${p.peak} in ${list(p.domains)}`,
    );
  };
  out.push(area('clinical_stability', 'A', 'clinical-risk', false));
  out.push(area('functional_recovery', 'C', 'function', cfg.requireFunctionEvidence));
  out.push(area('symptom_stability', 'B', 'symptom', false));

  const qualifies = (c: ReviewClassification) => {
    const s = scoredDomains(c, critical);
    return s.length > 0 && s.every((d) => d.score <= cfg.maxOptimiseScore);
  };
  const run: ReviewClassification[] = [];
  for (const c of input.classifications) {
    if (!qualifies(c)) break;
    run.push(c);
  }
  out.push(
    criterion(
      'stable_across_classifications',
      run.length >= cfg.minStableClassifications,
      `${run.length} consecutive qualifying classification(s), ${cfg.minStableClassifications} needed`,
    ),
  );

  const oldest = run[run.length - 1];
  const days = oldest ? Math.floor(((now - Date.parse(oldest.createdAt)) / DAY_MS) * 10) / 10 : 0;
  const period = input.config.observationPeriodDays;
  out.push(
    criterion(
      'observation_period_elapsed',
      oldest !== undefined && days >= period,
      oldest === undefined
        ? 'No qualifying classification, so the observation period has not started'
        : `Qualifying since ${oldest.createdAt}: ${days} of ${period} days (section 10 behavioural sustainability over a defined observation period)`,
    ),
  );
  return out;
}

// ── Section 11 ───────────────────────────────────────────────────────────────

function stepBackOf(
  input: TransitionReviewInput,
  scored: ScoredDomain[],
  critical: Set<RroDomain>,
): TransitionReview['step_back'] {
  if (input.currentState !== 'restore' && input.currentState !== 'optimise') return null;

  const reasons: ReviewReason[] = [];
  let supportsReverse = false;
  let supportsRestore = false;

  if (input.openRedFlags.length > 0) {
    reasons.push({
      key: 'open_red_flag',
      detail: `Open red flag: ${list(input.openRedFlags.map((f) => f.flag_key))} (section 7: a red flag is Reverse)`,
    });
    supportsReverse = true;
  }
  const acute = scored.filter((d) => d.level === 'acute');
  if (acute.length > 0) {
    reasons.push({
      key: 'acute_domain',
      detail: `Acute (score 4): ${list(acute.map((d) => d.domain))}`,
    });
    supportsReverse = true;
  }
  const reverse = scored.filter((d) => d.level === 'reverse');
  if (reverse.length > 0) {
    reasons.push({
      key: 'reverse_level_domain',
      detail: `Reverse level in the latest classification: ${list(reverse.map((d) => `${d.domain}=${d.score}`))}`,
    });
    supportsReverse = true;
  }
  if (input.currentState === 'optimise') {
    const restore = scored.filter((d) => d.level === 'restore');
    if (restore.length > 0) {
      reasons.push({
        key: 'restore_level_domain',
        detail: `Restore level in the latest classification: ${list(restore.map((d) => `${d.domain}=${d.score}`))}`,
      });
      supportsRestore = true;
    }
  }

  if (!supportsReverse && !supportsRestore) return null;
  const stage: 'restore' | 'reverse' = supportsReverse ? 'reverse' : 'restore';
  // Optimise falls back one stage at a time, except to Reverse while a flag is open (D19).
  let target = stage;
  if (stage === 'reverse' && input.currentState === 'optimise' && input.openRedFlags.length === 0) {
    target = 'restore';
    reasons.push({
      key: 'reverse_not_directly_reachable',
      detail:
        'The data supports Reverse, but from Optimise the next stage down is Restore unless a red flag is open',
    });
  }
  return { target, supported_stage: stage, reasons };
}
