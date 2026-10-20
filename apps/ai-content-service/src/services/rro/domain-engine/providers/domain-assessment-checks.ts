import {
  type DomainClassification,
  type DomainEvidenceInput,
  RRO_DOMAINS,
  type RroDomainConfigV1,
  type RroSuggestedState,
} from '@longeny/types';
import { type Scored, gate } from '../score-domains.js';
import { partitionReadings } from './domain-assessment-prompt.js';
import type { DomainAssessmentDiagnostics } from './types.js';

/**
 * What `config.gating` gives for a set of domain scores and red-flag presence. It reads the
 * same gating data as the engine and uses the engine's condition interpreter, but it works
 * on the MODEL's scores: the point is to measure whether the model applied the rule to its
 * own numbers, not to find the engine's answer.
 */
export function gatingOutcome(
  scored: Scored[],
  hasRedFlag: boolean,
  config: RroDomainConfigV1,
): { state: RroSuggestedState | null; reasons: string[] } {
  if (scored.length === 0 && !hasRedFlag) return { state: null, reasons: ['nothing scored'] };
  const hits = (list: RroDomainConfigV1['gating']['overall_reverse_if']) =>
    list.flatMap((c) => {
      const why = gate(c, scored, config, hasRedFlag);
      return why === null ? [] : [why];
    });
  const reverse = hits(config.gating.overall_reverse_if);
  const acute = scored.filter((s) => s.score >= 4);
  if (acute.length > 0 && config.gating.acute_score_forces_overall === 'reverse') {
    reverse.push(`acute score 4: ${acute.map((a) => a.domain).join(', ')}`);
  }
  if (hasRedFlag && !reverse.includes('red flag')) reverse.push('red flag');
  if (reverse.length > 0) return { state: 'reverse', reasons: reverse };
  const restore = hits(config.gating.overall_restore_if);
  if (restore.length > 0) return { state: 'restore', reasons: restore };
  return { state: 'optimise', reasons: ['no gating condition for Reverse or Restore is met'] };
}

/** Diagnostics for a model's classification. Pure; changes nothing it inspects. */
export function computeDiagnostics(
  c: DomainClassification,
  evidence: DomainEvidenceInput,
  config: RroDomainConfigV1,
): DomainAssessmentDiagnostics {
  const scored: Scored[] = RRO_DOMAINS.flatMap((d) => {
    const score = c.domains[d].score;
    return score === null ? [] : [{ domain: d, score }];
  });
  const expected = gatingOutcome(scored, c.redFlags.length > 0, config);
  const gatingViolations: string[] = [];
  if (expected.state !== c.overall.state) {
    gatingViolations.push(
      `overall ${String(c.overall.state)} but gating on the model's own scores gives ${String(expected.state)}: ${expected.reasons.join('; ')}`,
    );
  }

  const scoreBasisInconsistent: string[] = [];
  for (const d of RRO_DOMAINS) {
    const r = c.domains[d];
    const top = r.basis.reduce<number | null>(
      (m, b) => (b.score === null ? m : m === null ? b.score : Math.max(m, b.score)),
      null,
    );
    if (r.score !== top) {
      scoreBasisInconsistent.push(
        `${d}: score ${String(r.score)} but highest basis score ${String(top)}`,
      );
    }
  }

  const { usable, excluded } = partitionReadings(evidence);
  const readingIds = new Set(evidence.readings.flatMap((r) => (r.id ? [r.id] : [])));
  const behaviourIds = new Set(
    (evidence.behaviour?.signals ?? []).flatMap((s) => (s.sourceId ? [s.sourceId] : [])),
  );
  const knownCodes = new Set(usable.map((u) => u.code));
  const excludedCodes = new Set(excluded.map((e) => e.code));
  const ungroundedCitations: string[] = [];
  const excludedMarkersCited: string[] = [];
  for (const d of RRO_DOMAINS) {
    for (const b of c.domains[d].basis) {
      for (const id of b.sourceIds) {
        if (!readingIds.has(id) && !behaviourIds.has(id))
          ungroundedCitations.push(`${d}: source id ${id}`);
      }
      if (b.markerCode !== null) {
        if (excludedCodes.has(b.markerCode) && b.score !== null) {
          excludedMarkersCited.push(`${d}: ${b.markerCode}`);
        } else if (!knownCodes.has(b.markerCode) && !excludedCodes.has(b.markerCode)) {
          ungroundedCitations.push(`${d}: marker ${b.markerCode}`);
        }
      }
    }
  }

  return {
    gatingConsistent: gatingViolations.length === 0,
    gatingExpected: expected.state,
    gatingViolations,
    scoreBasisInconsistent,
    ungroundedCitations,
    excludedMarkersCited,
  };
}
