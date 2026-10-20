/**
 * Per-domain eval core (P-W11-4): run the deterministic engine over the document-derived
 * fixtures and compare. Used by `run-domain-eval.ts`, the bun test, and (later) P-W11-3 to
 * compare a model's assessment with the engine (`compareWithEngine`).
 */
import {
  type DomainClassification,
  RRO_DOMAINS,
  type RroDomain,
  type RroDomainStatus,
  type RroSuggestedState,
} from '@longeny/types';
import { RRO_DOMAIN_CONFIG_V1 } from '../src/db/reference-data/rro-domain-config.v1.js';
import { RRO_EVIDENCE_RULES_V1 } from '../src/services/rro/domain-engine/rules/rro-evidence-rules.v1.js';
import { scoreDomains } from '../src/services/rro/domain-engine/score-domains.js';
import {
  DOMAIN_EVAL_SECTIONS,
  DOMAIN_FIXTURES,
  type DomainEvalSection,
  type DomainFixture,
} from '../test/fixtures/domain-eval/index.js';

export const AGREEMENT_TARGET = 0.9;

export function runEngine(f: DomainFixture): DomainClassification {
  return scoreDomains(f.input, RRO_DOMAIN_CONFIG_V1, RRO_EVIDENCE_RULES_V1);
}

const label = (f: DomainFixture) => `[${f.id}] (${f.source})`;

/** Every way the engine output differs from what the document pins. Empty = match. */
export function mismatches(f: DomainFixture, out: DomainClassification): string[] {
  const m: string[] = [];
  const e = f.expect;
  if (out.overall.state !== e.overall) {
    m.push(`${label(f)} overall expected ${String(e.overall)}, got ${String(out.overall.state)}`);
  }
  for (const d of RRO_DOMAINS) {
    const want = e.domains?.[d];
    if (want !== undefined && out.domains[d].status !== want) {
      m.push(`${label(f)} ${d} expected ${want}, got ${out.domains[d].status}`);
    }
  }
  if (e.reviewRequired !== undefined && out.reviewRequired !== e.reviewRequired) {
    m.push(`${label(f)} reviewRequired expected ${e.reviewRequired}, got ${out.reviewRequired}`);
  }
  if (e.redFlags !== undefined) {
    const got = out.redFlags.map((r) => r.code).sort();
    const want = [...e.redFlags].sort();
    if (got.join() !== want.join()) {
      m.push(`${label(f)} red flags expected [${want.join(', ')}], got [${got.join(', ')}]`);
    }
  }
  if (e.riskFlags !== undefined) {
    const got = [...out.riskFlags].sort();
    const want = [...e.riskFlags].sort();
    if (got.join() !== want.join()) {
      m.push(`${label(f)} risk flags expected [${want.join(', ')}], got [${got.join(', ')}]`);
    }
  }
  for (const [d, codes] of Object.entries(e.excludedMarkers ?? {}) as [RroDomain, string[]][]) {
    for (const code of codes) {
      const hit = out.domains[d].basis.find(
        (b) => b.kind === 'excluded_marker' && b.markerCode === code,
      );
      if (!hit) m.push(`${label(f)} ${d}: marker ${code} not recorded as excluded_marker in basis`);
      else if (hit.score !== null || !(hit.reason ?? '').includes('awaiting clinical review')) {
        m.push(`${label(f)} ${d}: excluded marker ${code} is scored or has no review reason`);
      }
    }
    if (
      out.domains[d].basis.some(
        (b) => b.score !== null && b.markerCode && codes.includes(b.markerCode),
      )
    ) {
      m.push(`${label(f)} ${d}: a needs_review marker fed a score`);
    }
  }
  return m;
}

export type FixtureStatus = 'pass' | 'known_gap' | 'fail' | 'stale_gap';
export interface FixtureResult {
  fixture: DomainFixture;
  status: FixtureStatus;
  mismatches: string[];
}

export function evaluate(fixtures: readonly DomainFixture[] = DOMAIN_FIXTURES): FixtureResult[] {
  return fixtures.map((fixture) => {
    const mm = mismatches(fixture, runEngine(fixture));
    let status: FixtureStatus;
    if (fixture.knownGap !== undefined) status = mm.length > 0 ? 'known_gap' : 'stale_gap';
    else status = mm.length > 0 ? 'fail' : 'pass';
    if (status === 'stale_gap') {
      mm.push(`${label(fixture)} now matches the document: remove its knownGap`);
    }
    return { fixture, status, mismatches: mm };
  });
}

export interface SectionRow {
  section: DomainEvalSection;
  total: number;
  pass: number;
  knownGap: number;
  fail: number;
}

export function bySection(results: readonly FixtureResult[]): SectionRow[] {
  return DOMAIN_EVAL_SECTIONS.map((section) => {
    const rs = results.filter((r) => r.fixture.section === section);
    const n = (s: FixtureStatus) => rs.filter((r) => r.status === s).length;
    return {
      section,
      total: rs.length,
      pass: n('pass'),
      knownGap: n('known_gap'),
      fail: n('fail') + n('stale_gap'),
    };
  });
}

// ── Comparing a candidate (model) assessment with the engine (test plan 7.3) ─────────

export interface CandidateOutput {
  id: string;
  overall: RroSuggestedState | null;
  /** Any subset of the eight domains. */
  domains?: Partial<Record<RroDomain, RroDomainStatus>>;
}

export interface Disagreement {
  id: string;
  section: DomainEvalSection;
  kind: 'overall' | 'domain' | 'missing';
  domain?: RroDomain;
  engine: string;
  candidate: string;
}

export interface Agreement {
  fixtures: number;
  overallAgree: number;
  /** 0-1 over all fixtures; a fixture with no candidate output counts as a disagreement. */
  overallAgreement: number;
  domainsCompared: number;
  domainsAgree: number;
  /** 0-1 over the (fixture, domain) pairs the candidate supplied; 1 when it supplied none. */
  domainAgreement: number;
  /** Overall agreement >= 90% (test plan 7.3). */
  meetsTarget: boolean;
  disagreements: Disagreement[];
}

export function compareWithEngine(
  candidates: readonly CandidateOutput[],
  fixtures: readonly DomainFixture[] = DOMAIN_FIXTURES,
): Agreement {
  const byId = new Map(candidates.map((c) => [c.id, c]));
  const disagreements: Disagreement[] = [];
  let overallAgree = 0;
  let domainsCompared = 0;
  let domainsAgree = 0;
  for (const f of fixtures) {
    const engine = runEngine(f);
    const c = byId.get(f.id);
    if (!c) {
      disagreements.push({
        id: f.id,
        section: f.section,
        kind: 'missing',
        engine: String(engine.overall.state),
        candidate: 'no output',
      });
      continue;
    }
    if (c.overall === engine.overall.state) overallAgree++;
    else {
      disagreements.push({
        id: f.id,
        section: f.section,
        kind: 'overall',
        engine: String(engine.overall.state),
        candidate: String(c.overall),
      });
    }
    for (const d of RRO_DOMAINS) {
      const got = c.domains?.[d];
      if (got === undefined) continue;
      domainsCompared++;
      if (got === engine.domains[d].status) domainsAgree++;
      else {
        disagreements.push({
          id: f.id,
          section: f.section,
          kind: 'domain',
          domain: d,
          engine: engine.domains[d].status,
          candidate: got,
        });
      }
    }
  }
  const overallAgreement = fixtures.length === 0 ? 1 : overallAgree / fixtures.length;
  return {
    fixtures: fixtures.length,
    overallAgree,
    overallAgreement,
    domainsCompared,
    domainsAgree,
    domainAgreement: domainsCompared === 0 ? 1 : domainsAgree / domainsCompared,
    meetsTarget: overallAgreement >= AGREEMENT_TARGET,
    disagreements,
  };
}

/** The engine's own output as candidate outputs (a perfect candidate). */
export function engineAsCandidates(
  fixtures: readonly DomainFixture[] = DOMAIN_FIXTURES,
): CandidateOutput[] {
  return fixtures.map((f) => {
    const o = runEngine(f);
    return {
      id: f.id,
      overall: o.overall.state,
      domains: Object.fromEntries(RRO_DOMAINS.map((d) => [d, o.domains[d].status])),
    };
  });
}
