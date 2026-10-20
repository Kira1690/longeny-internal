/**
 * Eval core for the AI domain assessor (P-W11-3): estimate, run, compare, report.
 *
 * The model runs on the same fixtures as the deterministic engine (P-W11-4) and its answers
 * are compared with the engine's. The engine here is a BASELINE to measure against, never
 * something the model sees. A run costs money, so nothing in this file calls a model unless
 * the caller hands it a provider; `run-domain-model-eval.ts` holds the safety gates.
 */
import { RRO_DOMAINS, type RroDomain, type RroDomainConfigV1 } from '@longeny/types';
import { getDictionary } from '../src/services/biomarkers/dictionary.js';
import {
  buildSystemPrompt,
  buildUserPrompt,
  estimateTokens,
} from '../src/services/rro/domain-engine/providers/domain-assessment-prompt.js';
import {
  type RetryInput,
  decideRetry,
} from '../src/services/rro/domain-engine/providers/domain-assessment-retry.js';
import type {
  DomainAssessmentProvider,
  DomainAssessmentResult,
} from '../src/services/rro/domain-engine/providers/types.js';
import { modelCostUsd, priceFor } from '../src/services/usage/pricing.js';
import type { DomainFixture } from '../test/fixtures/domain-eval/index.js';
import { DOMAIN_FIXTURES } from '../test/fixtures/domain-eval/index.js';
import { type CandidateOutput, compareWithEngine, runEngine } from './domain-eval.js';

/** Marker names for the prompt, as the route supplies them. */
const markerName = (code: string): string | undefined => getDictionary().get(code)?.name;

/** The output size the cost estimate assumes per fixture (a full eight-domain answer with a basis each). */
export const ASSUMED_OUTPUT_TOKENS = 1500;

// ── Arguments ────────────────────────────────────────────────────────────────

export interface EvalArgs {
  spend: boolean;
  confirmEstimate: number | null;
  limit: number | null;
  ids: string[] | null;
}

export function parseArgs(argv: readonly string[]): EvalArgs {
  const args: EvalArgs = { spend: false, confirmEstimate: null, limit: null, ids: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const value = (name: string): string | undefined => {
      if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
      if (a === name) return argv[++i];
      return undefined;
    };
    if (a === '--spend') args.spend = true;
    else if (a.startsWith('--confirm-estimate')) {
      const v = value('--confirm-estimate');
      const n = Number(v);
      if (v === undefined || v === '' || !Number.isFinite(n)) {
        throw new Error('--confirm-estimate needs a number, e.g. --confirm-estimate=1.234');
      }
      args.confirmEstimate = n;
    } else if (a.startsWith('--limit')) {
      const n = Number(value('--limit'));
      if (!Number.isInteger(n) || n <= 0) throw new Error('--limit needs a positive integer');
      args.limit = n;
    } else if (a.startsWith('--ids')) {
      const v = value('--ids');
      const ids = (v ?? '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
      if (ids.length === 0) throw new Error('--ids needs a comma-separated list of fixture ids');
      args.ids = ids;
    } else throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

export function selectFixtures(
  args: Pick<EvalArgs, 'limit' | 'ids'>,
  all: readonly DomainFixture[] = DOMAIN_FIXTURES,
): DomainFixture[] {
  let picked = [...all];
  if (args.ids) {
    const unknown = args.ids.filter((id) => !all.some((f) => f.id === id));
    if (unknown.length > 0) throw new Error(`unknown fixture ids: ${unknown.join(', ')}`);
    picked = picked.filter((f) => args.ids?.includes(f.id));
  }
  if (args.limit !== null) picked = picked.slice(0, args.limit);
  return picked;
}

// ── Estimate ─────────────────────────────────────────────────────────────────

export interface Estimate {
  modelId: string;
  fixtures: number;
  inputTokens: number;
  outputTokens: number;
  /** USD per million, or null when the model has no known price. */
  price: { inputPerMillion: number; outputPerMillion: number } | null;
  costUsd: number | null;
  perFixtureInputTokens: number;
  perFixtureCostUsd: number | null;
}

/** characters / 4 for the rendered prompt; a fixed output size per fixture. An estimate, not a quote. */
export function estimate(
  fixtures: readonly DomainFixture[],
  config: RroDomainConfigV1,
  modelId: string,
): Estimate {
  const system = estimateTokens(buildSystemPrompt(config));
  const inputTokens = fixtures.reduce(
    (sum, f) => sum + system + estimateTokens(buildUserPrompt(f.input, config, { markerName })),
    0,
  );
  const outputTokens = fixtures.length * ASSUMED_OUTPUT_TOKENS;
  const price = priceFor(modelId);
  const costUsd = modelCostUsd(modelId, inputTokens, outputTokens);
  const n = Math.max(1, fixtures.length);
  return {
    modelId,
    fixtures: fixtures.length,
    inputTokens,
    outputTokens,
    price,
    costUsd,
    perFixtureInputTokens: Math.round(inputTokens / n),
    perFixtureCostUsd: costUsd === null ? null : costUsd / n,
  };
}

/** The number the operator must type back to confirm a spend: total estimated USD, 3 decimals. */
export const confirmationNumber = (e: Estimate): number | null =>
  e.costUsd === null ? null : Number(e.costUsd.toFixed(3));

export function formatEstimate(e: Estimate): string {
  const usd = (n: number | null, d = 4) =>
    n === null ? 'unknown (model has no price)' : `$${n.toFixed(d)}`;
  return [
    `Model:               ${e.modelId}`,
    `Fixtures:            ${e.fixtures}`,
    `Price (per million): ${e.price ? `$${e.price.inputPerMillion} in / $${e.price.outputPerMillion} out` : 'unknown'}`,
    `Input tokens (est.): ${e.inputTokens} (prompt characters / 4; about ${e.perFixtureInputTokens} per fixture)`,
    `Output tokens (est.): ${e.outputTokens} (assumed ${ASSUMED_OUTPUT_TOKENS} per fixture)`,
    `Estimated cost:      ${usd(e.costUsd, 3)} total, ${usd(e.perFixtureCostUsd)} per fixture`,
  ].join('\n');
}

// ── Run ──────────────────────────────────────────────────────────────────────

export interface FixtureRun {
  fixture: DomainFixture;
  result: DomainAssessmentResult;
  /** The model call's wall time, ms. */
  ms: number;
}

export async function runFixtures(
  provider: DomainAssessmentProvider,
  fixtures: readonly DomainFixture[],
  config: RroDomainConfigV1,
  onProgress: (done: number, total: number, run: FixtureRun) => void = () => {},
): Promise<FixtureRun[]> {
  const runs: FixtureRun[] = [];
  for (const fixture of fixtures) {
    const started = Date.now();
    const result = await provider.assess(fixture.input, config, {}, { markerName });
    const run = { fixture, result, ms: Date.now() - started };
    runs.push(run);
    onProgress(runs.length, fixtures.length, run);
  }
  return runs;
}

// ── Report ───────────────────────────────────────────────────────────────────

export interface DomainAgreementRow {
  domain: RroDomain;
  compared: number;
  agree: number;
}

export interface ModelEvalReport {
  fixtures: number;
  /** Fixtures with a usable model answer. The rest fell back in production. */
  answered: number;
  refused: { id: string; reason: string; detail: string; attempts: number | null }[];
  /** Model calls per fixture that reached the model (1, or 2 after the retry); the `attempts` column. */
  attempts: { id: string; attempts: number }[];
  /** Fixtures that needed the second call. */
  retried: number;
  /** Of the refusals, those the retry rule would have retried (static: needs no model call). */
  retryEligibleRefusals: string[];
  overallAgree: number;
  overallAgreement: number;
  meetsTarget: boolean;
  domainsCompared: number;
  domainsAgree: number;
  domainAgreement: number;
  perDomain: DomainAgreementRow[];
  gatingInconsistent: { id: string; violations: string[] }[];
  excludedMarkersCited: { id: string; cited: string[] }[];
  ungroundedCitations: { id: string; cited: string[] }[];
  disagreements: DisagreementDetail[];
}

export interface DisagreementDetail {
  id: string;
  section: string;
  kind: 'overall' | 'domain' | 'missing';
  domain?: RroDomain;
  engine: string;
  /** What the framework document pins for this fixture, when it pins anything. */
  documentPins: string | null;
  model: string;
  /** The model's own words: its basis for the domain, or its overall reasons. */
  modelBasis: string[];
}

export function toCandidates(runs: readonly FixtureRun[]): CandidateOutput[] {
  const out: CandidateOutput[] = [];
  for (const r of runs) {
    if (r.result.refused) continue;
    const c = r.result.classification;
    out.push({
      id: r.fixture.id,
      overall: c.overall.state,
      domains: Object.fromEntries(RRO_DOMAINS.map((d) => [d, c.domains[d].status])),
    });
  }
  return out;
}

export function buildReport(runs: readonly FixtureRun[]): ModelEvalReport {
  const fixtures = runs.map((r) => r.fixture);
  const candidates = toCandidates(runs);
  const agreement = compareWithEngine(candidates, fixtures);
  const byId = new Map(runs.map((r) => [r.fixture.id, r]));

  const perDomain: DomainAgreementRow[] = RRO_DOMAINS.map((domain) => ({
    domain,
    compared: 0,
    agree: 0,
  }));
  for (const r of runs) {
    if (r.result.refused) continue;
    const engine = runEngine(r.fixture);
    for (const row of perDomain) {
      row.compared++;
      if (
        r.result.classification.domains[row.domain].status === engine.domains[row.domain].status
      ) {
        row.agree++;
      }
    }
  }

  const disagreements: DisagreementDetail[] = agreement.disagreements.map((d) => {
    const run = byId.get(d.id);
    const fixture = run?.fixture;
    const result = run?.result;
    const pins =
      d.kind === 'overall'
        ? fixture?.expect.overall === undefined
          ? null
          : String(fixture.expect.overall)
        : d.domain
          ? (fixture?.expect.domains?.[d.domain] ?? null)
          : null;
    if (!result || result.refused) {
      return {
        id: d.id,
        section: d.section,
        kind: d.kind,
        engine: d.engine,
        documentPins: pins,
        model: result?.refused ? `no answer (${result.reason}: ${result.detail})` : 'no output',
        modelBasis: [],
      };
    }
    const c = result.classification;
    const basis =
      d.kind === 'domain' && d.domain
        ? [
            `score ${String(c.domains[d.domain].score)}`,
            ...c.domains[d.domain].basis.map((b) => `[${b.kind} ${String(b.score)}] ${b.text}`),
            ...c.domains[d.domain].insufficientReasons.map((x) => `(insufficient) ${x}`),
          ]
        : c.overall.reasons;
    return {
      id: d.id,
      section: d.section,
      kind: d.kind,
      domain: d.domain,
      engine: d.engine,
      documentPins: pins,
      model: d.candidate,
      modelBasis: basis,
    };
  });

  const answeredRuns = runs.filter((r) => !r.result.refused);
  return {
    fixtures: runs.length,
    answered: answeredRuns.length,
    refused: runs.flatMap((r) =>
      r.result.refused
        ? [
            {
              id: r.fixture.id,
              reason: r.result.reason,
              detail: r.result.detail,
              attempts: r.result.attempts ?? null,
            },
          ]
        : [],
    ),
    attempts: runs.flatMap((r) =>
      r.result.attempts === undefined ? [] : [{ id: r.fixture.id, attempts: r.result.attempts }],
    ),
    retried: runs.filter((r) => (r.result.attempts ?? 1) > 1).length,
    retryEligibleRefusals: retryEligible(runs.map((r) => ({ id: r.fixture.id, result: r.result }))),
    overallAgree: agreement.overallAgree,
    overallAgreement: agreement.overallAgreement,
    meetsTarget: agreement.meetsTarget,
    domainsCompared: agreement.domainsCompared,
    domainsAgree: agreement.domainsAgree,
    domainAgreement: agreement.domainAgreement,
    perDomain,
    gatingInconsistent: answeredRuns.flatMap((r) =>
      !r.result.refused && r.result.diagnostics && !r.result.diagnostics.gatingConsistent
        ? [{ id: r.fixture.id, violations: r.result.diagnostics.gatingViolations }]
        : [],
    ),
    excludedMarkersCited: answeredRuns.flatMap((r) =>
      !r.result.refused &&
      r.result.diagnostics &&
      r.result.diagnostics.excludedMarkersCited.length > 0
        ? [{ id: r.fixture.id, cited: r.result.diagnostics.excludedMarkersCited }]
        : [],
    ),
    ungroundedCitations: answeredRuns.flatMap((r) =>
      !r.result.refused &&
      r.result.diagnostics &&
      r.result.diagnostics.ungroundedCitations.length > 0
        ? [{ id: r.fixture.id, cited: r.result.diagnostics.ungroundedCitations }]
        : [],
    ),
    disagreements,
  };
}

/**
 * Static retry count: which of these results are refusals the retry rule would have retried.
 * Pure over recorded results (e.g. a stored eval file); calls nothing.
 */
export function retryEligible(
  results: readonly {
    id: string;
    result: RetryInput;
  }[],
): string[] {
  return results.flatMap((r) => (decideRetry(r.result).retry ? [r.id] : []));
}

const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

export function formatReport(report: ModelEvalReport): string {
  const out: string[] = [];
  out.push(
    `Overall agreement with the engine: ${report.overallAgree}/${report.fixtures} = ${pct(report.overallAgreement)} (target 90%: ${report.meetsTarget ? 'MET' : 'NOT met'})`,
    `Domain-status agreement:           ${report.domainsAgree}/${report.domainsCompared} = ${pct(report.domainAgreement)} (over answered fixtures)`,
    `Answered by the model:             ${report.answered}/${report.fixtures} (the rest would have fallen back to the engine)`,
    '',
    'Per domain:',
  );
  for (const r of report.perDomain) {
    out.push(
      `  ${r.domain.padEnd(20)} ${String(r.agree).padStart(3)}/${String(r.compared).padEnd(3)} ${r.compared === 0 ? 'n/a' : pct(r.agree / r.compared)}`,
    );
  }
  if (report.refused.length > 0) {
    out.push('', 'No usable answer (fell back):');
    for (const r of report.refused) out.push(`  ${r.id}: ${r.reason}: ${r.detail}`);
    out.push(
      `Of these, the retry rule applies to ${report.retryEligibleRefusals.length}: ${report.retryEligibleRefusals.join(', ') || 'none'}`,
    );
  }
  out.push(
    '',
    `Retried (attempts = 2): ${report.retried} of ${report.attempts.length} fixtures that reached the model`,
    'Attempts column (fixture: attempts):',
    ...report.attempts.map((a) => `  ${a.id.padEnd(48)} ${a.attempts}`),
  );
  out.push(
    '',
    `Gating inconsistent with the model's own scores: ${report.gatingInconsistent.length}`,
  );
  for (const g of report.gatingInconsistent) out.push(`  ${g.id}: ${g.violations.join(' | ')}`);
  out.push(`Scored basis items citing an excluded marker: ${report.excludedMarkersCited.length}`);
  for (const g of report.excludedMarkersCited) out.push(`  ${g.id}: ${g.cited.join(', ')}`);
  out.push(`Citations not in the evidence: ${report.ungroundedCitations.length}`);
  for (const g of report.ungroundedCitations) out.push(`  ${g.id}: ${g.cited.join(', ')}`);

  out.push('', `Disagreements (${report.disagreements.length}):`);
  for (const d of report.disagreements) {
    out.push(
      `  [${d.id}] section=${d.section} ${d.kind}${d.domain ? ` ${d.domain}` : ''}`,
      `    engine: ${d.engine}   document pins: ${d.documentPins ?? 'nothing'}   model: ${d.model}`,
    );
    for (const b of d.modelBasis) out.push(`      model basis: ${b}`);
  }
  return out.join('\n');
}
