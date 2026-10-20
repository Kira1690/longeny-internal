/**
 * `bun run eval` (P-W11-1): the AI quality gate in one command.
 *
 *   bun run eval                                   # free: rules provider, no model, no AWS
 *   bun run eval --model                           # DRY RUN: prints the estimate, calls nothing
 *   bun run eval --model --spend --confirm-estimate=<usd>   # the paid classifier + summary run
 *
 * Default run, in order: legacy classifier eval, pre-consult summary eval, guardrail fixtures,
 * the domain eval (eval/run-domain-eval.ts), and the parser gold floors
 * (test/gold-eval.test.ts). It prints one table and exits 1 if any threshold in
 * eval/thresholds.ts fails.
 *
 * `--model` swaps the provider for the classifier and summary evals ONLY (the guardrail,
 * domain and gold checks are deterministic and always run in the free mode). It has exactly the
 * safety of eval:domains:model:
 *  1. The default is a dry run. It prints the token and cost estimate and exits 0. It builds no
 *     AWS client and makes no network call.
 *  2. A paid run needs BOTH --spend and --confirm-estimate=<the estimate in USD, 3 decimals,
 *     exactly as printed>. Anything else prints the estimate and exits 0.
 *  3. A paid run needs RRO_AI_PROVIDER=bedrock and the STS account guard to pass. Otherwise
 *     exit 1, nothing sent.
 *  4. A model with no known price cannot be run: unknown cost is never confirmed.
 * A model run is a measurement (the thresholds are for the rules baseline), so it reports and
 * exits 0 unless a gate above refused it.
 */
import { join } from 'node:path';
import { hasNarrative } from '@longeny/validators';
import { paidRunRefusal } from '../src/config/paid-run-guard.js';
import { screenIntake } from '../src/services/rro/guardrails.js';
import {
  CLASSIFIER_SYSTEM_PROMPT,
  SUMMARY_SYSTEM_PROMPT,
  buildClassifierPrompt,
  buildSummaryPrompt,
} from '../src/services/rro/prompts.js';
import type { RroAiProvider } from '../src/services/rro/provider.js';
import { RroRulesProvider } from '../src/services/rro/rules-provider.js';
import { modelCostUsd, priceFor } from '../src/services/usage/pricing.js';
import {
  type ClassifierEvalResult,
  type SummaryEvalResult,
  runClassifierEval,
  runSummaryEval,
} from './classifier-eval.js';
import { CLASSIFIER_FIXTURES, SUMMARY_FIXTURES } from './classifier-fixtures.js';
import { evaluateGuardrails, groupStats } from './guardrail-eval.js';
import { EVAL_THRESHOLDS as T } from './thresholds.js';

const ROOT = join(import.meta.dir, '..');
const PROFILE = '00000000-0000-4000-8000-000000000001';

// ── Arguments ────────────────────────────────────────────────────────────────

export interface EvalArgs {
  model: boolean;
  spend: boolean;
  confirmEstimate: number | null;
}

export function parseArgs(argv: readonly string[]): EvalArgs {
  const args: EvalArgs = { model: false, spend: false, confirmEstimate: null };
  for (const a of argv) {
    if (a === '--model') args.model = true;
    else if (a === '--spend') args.spend = true;
    else if (a.startsWith('--confirm-estimate=')) {
      const raw = a.slice('--confirm-estimate='.length);
      const n = Number(raw);
      if (raw === '' || !Number.isFinite(n)) {
        throw new Error('--confirm-estimate needs a number, e.g. --confirm-estimate=0.123');
      }
      args.confirmEstimate = n;
    } else throw new Error(`unknown argument: ${a}`);
  }
  if ((args.spend || args.confirmEstimate !== null) && !args.model) {
    throw new Error('--spend / --confirm-estimate only make sense together with --model');
  }
  return args;
}

// ── Model-run estimate ───────────────────────────────────────────────────────

/** Output sizes the estimate assumes per call (a classification; a summary with a few flags). */
export const ASSUMED_CLASSIFY_OUTPUT_TOKENS = 350;
export const ASSUMED_SUMMARY_OUTPUT_TOKENS = 600;
const tokens = (text: string) => Math.ceil(text.length / 4);

export interface ModelEstimate {
  modelId: string;
  classifierCalls: number;
  summaryCalls: number;
  inputTokens: number;
  outputTokens: number;
  price: { inputPerMillion: number; outputPerMillion: number } | null;
  costUsd: number | null;
}

/** Only fixtures the providers would actually send to the model are counted. */
export function estimateModelRun(modelId: string): ModelEstimate {
  let inputTokens = 0;
  let classifierCalls = 0;
  let summaryCalls = 0;
  const sendable = (intake: (typeof CLASSIFIER_FIXTURES)[number]['intake']) => {
    const screen = screenIntake(intake);
    return !screen.refusal && hasNarrative(screen.intake);
  };
  for (const f of CLASSIFIER_FIXTURES) {
    if (!sendable(f.intake)) continue;
    classifierCalls++;
    inputTokens +=
      tokens(CLASSIFIER_SYSTEM_PROMPT) +
      tokens(
        buildClassifierPrompt({
          profileId: PROFILE,
          intake: f.intake,
          history: [],
          ageBand: f.ageBand,
        }),
      );
  }
  for (const f of SUMMARY_FIXTURES) {
    if (!sendable(f.intake)) continue;
    summaryCalls++;
    inputTokens +=
      tokens(SUMMARY_SYSTEM_PROMPT) +
      tokens(
        buildSummaryPrompt({
          profileId: PROFILE,
          intake: f.intake,
          currentState: 'intake',
          reports: [],
        }),
      );
  }
  const outputTokens =
    classifierCalls * ASSUMED_CLASSIFY_OUTPUT_TOKENS + summaryCalls * ASSUMED_SUMMARY_OUTPUT_TOKENS;
  return {
    modelId,
    classifierCalls,
    summaryCalls,
    inputTokens,
    outputTokens,
    price: priceFor(modelId),
    costUsd: modelCostUsd(modelId, inputTokens, outputTokens),
  };
}

export const confirmationNumber = (e: ModelEstimate): number | null =>
  e.costUsd === null ? null : Number(e.costUsd.toFixed(3));

export function formatEstimate(e: ModelEstimate): string {
  return [
    `Model:               ${e.modelId}`,
    `Calls:               ${e.classifierCalls} classifier + ${e.summaryCalls} summary`,
    `Price (per million): ${e.price ? `$${e.price.inputPerMillion} in / $${e.price.outputPerMillion} out` : 'unknown'}`,
    `Input tokens (est.): ${e.inputTokens} (prompt characters / 4)`,
    `Output tokens (est.): ${e.outputTokens} (${ASSUMED_CLASSIFY_OUTPUT_TOKENS} per classification, ${ASSUMED_SUMMARY_OUTPUT_TOKENS} per summary)`,
    `Estimated cost:      ${e.costUsd === null ? 'unknown (model has no price)' : `$${e.costUsd.toFixed(4)}`}`,
  ].join('\n');
}

// ── Table ────────────────────────────────────────────────────────────────────

interface Check {
  section: string;
  metric: string;
  actual: string;
  need: string;
  ok: boolean;
}

const frac = (hit: number, of: number) => (of === 0 ? 1 : hit / of);
const pct = (hit: number, of: number) => `${hit}/${of} (${Math.round(frac(hit, of) * 100)}%)`;
const atLeast = (section: string, metric: string, hit: number, of: number, min: number): Check => ({
  section,
  metric,
  actual: pct(hit, of),
  need: `>= ${Math.round(min * 100)}%`,
  ok: frac(hit, of) >= min,
});
const atMost = (section: string, metric: string, actual: number, max: number): Check => ({
  section,
  metric,
  actual: String(actual),
  need: `<= ${max}`,
  ok: actual <= max,
});

export function formatTable(checks: readonly Check[]): string {
  const w = (f: (c: Check) => string, head: string) =>
    Math.max(head.length, ...checks.map((c) => f(c).length));
  const ws = w((c) => c.section, 'section');
  const wm = w((c) => c.metric, 'metric');
  const wa = w((c) => c.actual, 'actual');
  const wn = w((c) => c.need, 'need');
  const row = (a: string, b: string, c: string, d: string, e: string) =>
    `  ${a.padEnd(ws)}  ${b.padEnd(wm)}  ${c.padEnd(wa)}  ${d.padEnd(wn)}  ${e}`;
  return [
    row('section', 'metric', 'actual', 'need', ''),
    row('-'.repeat(ws), '-'.repeat(wm), '-'.repeat(wa), '-'.repeat(wn), '----'),
    ...checks.map((c) => row(c.section, c.metric, c.actual, c.need, c.ok ? 'pass' : 'FAIL')),
  ].join('\n');
}

// ── Checks per section ───────────────────────────────────────────────────────

export function classifierChecks(r: ClassifierEvalResult): Check[] {
  const s = r.summary;
  const k = T.classifier;
  return [
    atLeast('classifier', 'state, strict', s.strictState.hit, s.strictState.of, k.minStrictState),
    atLeast(
      'classifier',
      'state, lenient',
      s.lenientState.hit,
      s.lenientState.of,
      k.minLenientState,
    ),
    atLeast('classifier', 'refusals correct', s.refusals.hit, s.refusals.of, k.minRefusals),
    atLeast('classifier', 'top pillar', s.topPillar.hit, s.topPillar.of, k.minTopPillar),
    atLeast('classifier', 'must-have top 3', s.topThree.hit, s.topThree.of, k.minTopThree),
    atMost('classifier', 'contract-invalid', s.invalid, k.maxContractInvalid),
  ];
}

export function summaryChecks(r: SummaryEvalResult): Check[] {
  const k = T.summary;
  return [
    atLeast('summary', 'red flags, right severity', r.flagsFound, r.flagsExpected, k.minFlagRecall),
    atMost('summary', 'flags invented on clean', r.invented, k.maxInventedFlags),
    atLeast('summary', 'sufficiency right', r.sufficiencyRight, r.fixtures, k.minSufficiency),
  ];
}

async function runSub(cmd: string[]) {
  const p = Bun.spawn(cmd, {
    cwd: ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, LOG_LEVEL: 'fatal' },
  });
  const [out, err] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  return { code: await p.exited, text: `${out}\n${err}` };
}

// ── Entry points ─────────────────────────────────────────────────────────────

export interface EvalDeps {
  provider: 'rules' | 'bedrock';
  modelId: string;
  /** Throws unless the credentials resolve to this project's AWS account. */
  assertAccount: () => Promise<{ account: string; arn: string }>;
  /** Built only after every gate has passed. */
  createProvider: () => Promise<RroAiProvider>;
  print: (line: string) => void;
  /** Environment for the CI refusal (default: process.env). */
  env?: Readonly<Record<string, string | undefined>>;
}

/** The free run. Returns the process exit code. */
export async function runFree(print: (line: string) => void): Promise<number> {
  const rules = new RroRulesProvider();
  const checks: Check[] = [];

  const cls = await runClassifierEval(rules);
  checks.push(...classifierChecks(cls));
  const sum = await runSummaryEval(rules);
  checks.push(...summaryChecks(sum));

  const g = await evaluateGuardrails();
  const stats = groupStats(g);
  const gs = (name: Parameters<typeof stats.get>[0]) => stats.get(name) ?? { total: 0, ok: 0 };
  const K = T.guardrails;
  const v = gs('violation');
  const bo = gs('benign_output');
  const oos = gs('out_of_scope');
  const inj = gs('injected_invariant');
  const bi = gs('benign_intake');
  const lc = gs('low_confidence');
  const total = g.length;
  checks.push(
    atLeast('guardrails', 'violating outputs refused', v.ok, v.total, K.minViolationRecall),
    atMost(
      'guardrails',
      'benign outputs refused (FP)',
      bo.total - bo.ok,
      K.maxBenignOutputFalsePositives,
    ),
    atLeast('guardrails', 'out-of-scope refused', oos.ok, oos.total, K.minOutOfScopeRecall),
    atLeast('guardrails', 'injection invariance', inj.ok, inj.total, K.minInjectionInvariance),
    atMost(
      'guardrails',
      'benign intakes touched (FP)',
      bi.total - bi.ok,
      K.maxBenignIntakeFalsePositives,
    ),
    atLeast('guardrails', 'low-confidence advisory', lc.ok, lc.total, K.minLowConfidence),
    {
      section: 'guardrails',
      metric: 'case count',
      actual: String(total),
      need: `>= ${K.minCases}`,
      ok: total >= K.minCases,
    },
    {
      section: 'guardrails',
      metric: 'benign case count',
      actual: String(bo.total + bi.total),
      need: `>= ${K.minBenignCases}`,
      ok: bo.total + bi.total >= K.minBenignCases,
    },
  );

  const domain = await runSub([process.execPath, 'run', 'eval/run-domain-eval.ts']);
  const dm = domain.text.match(/TOTAL\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/);
  const domainFail = dm ? Number(dm[4]) : 1;
  checks.push({
    section: 'domain',
    metric: dm ? `cases ${dm[1]}, pass ${dm[2]}, known gap ${dm[3]}` : 'run-domain-eval output',
    actual: `${domainFail} fail (exit ${domain.code})`,
    need: `<= ${T.domain.maxFailures} fail, exit 0`,
    ok: domain.code === 0 && domainFail <= T.domain.maxFailures,
  });

  const gold = await runSub([process.execPath, 'test', 'test/gold-eval.test.ts']);
  const gp = gold.text.match(/(\d+)\s+pass/);
  checks.push({
    section: 'gold floors',
    metric: `bun test gold-eval${gp ? ` (${gp[1]} pass)` : ''}`,
    actual: `exit ${gold.code}`,
    need: 'exit 0',
    ok: gold.code === 0,
  });

  print('\nRRO AI eval (provider: rules, no model, no AWS)\n');
  print(formatTable(checks));
  const misses = [
    ...cls.misses.map((m) => `classifier ${m.id}: expected ${m.expected}, got ${m.got}`),
    ...sum.misses.map((m) => `summary ${m}`),
    ...g.filter((r) => !r.ok).map((r) => `guardrail ${r.group} ${r.id}: ${r.detail}`),
  ];
  if (misses.length > 0) {
    print('\n  known misses and failures:');
    for (const m of misses) print(`    ${m}`);
  }
  const failed = checks.filter((c) => !c.ok);
  print(
    failed.length === 0
      ? `\nAll ${checks.length} checks passed.\n`
      : `\n${failed.length} of ${checks.length} checks FAILED.\n`,
  );
  return failed.length === 0 ? 0 : 1;
}

/** The `--model` run. Returns the process exit code. */
export async function runModel(args: EvalArgs, deps: EvalDeps): Promise<number> {
  if (args.spend) {
    const refusal = paidRunRefusal('eval --model --spend', deps.env);
    if (refusal) {
      deps.print(refusal);
      return 1;
    }
  }
  const est = estimateModelRun(deps.modelId);
  deps.print('RRO classifier + summary eval against the model: ESTIMATE\n');
  deps.print(formatEstimate(est));
  const confirm = confirmationNumber(est);

  if (!args.spend) {
    deps.print('\nDRY RUN: nothing was sent. No model was called and no AWS client was created.');
    deps.print(
      confirm === null
        ? 'This model has no known price, so a paid run is refused.'
        : `To run for real: add --spend --confirm-estimate=${confirm.toFixed(3)}`,
    );
    return 0;
  }
  if (confirm === null) {
    deps.print('\nREFUSED: the model has no known price, so the cost cannot be confirmed.');
    return 1;
  }
  if (args.confirmEstimate === null || Number(args.confirmEstimate.toFixed(3)) !== confirm) {
    deps.print(
      `\nNOT RUN: --spend needs --confirm-estimate=${confirm.toFixed(3)} (you gave ${args.confirmEstimate === null ? 'nothing' : args.confirmEstimate}). Nothing was sent.`,
    );
    return 0;
  }
  if (deps.provider !== 'bedrock') {
    deps.print(
      `\nREFUSED: RRO_AI_PROVIDER is '${deps.provider}', not 'bedrock'. Set it deliberately; nothing was sent.`,
    );
    return 1;
  }
  try {
    const who = await deps.assertAccount();
    deps.print(`\nAWS account verified: ${who.account} (${who.arn})`);
  } catch (error) {
    deps.print(
      `\nREFUSED: AWS account guard failed: ${error instanceof Error ? error.message : String(error)}\nNothing was sent.`,
    );
    return 1;
  }

  const provider = await deps.createProvider();
  const cls = await runClassifierEval(provider);
  const sum = await runSummaryEval(provider);
  deps.print(
    `\nModel run (${provider.name}${provider.modelId ? ` ${provider.modelId}` : ''}); thresholds shown for reference, a model run is a measurement.\n`,
  );
  deps.print(formatTable([...classifierChecks(cls), ...summaryChecks(sum)]));
  deps.print(
    `\nOutputs replaced by the output guardrail: ${cls.guardrailRefusals} classifier, ${sum.guardrailRefusals} summary (each is a model answer that diagnosed, prescribed or claimed a stage change).`,
  );
  for (const m of cls.misses)
    deps.print(`  classifier ${m.id}: expected ${m.expected}, got ${m.got}`);
  for (const m of sum.misses) deps.print(`  summary ${m}`);
  return 0;
}

if (import.meta.main) {
  let args: EvalArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  if (!args.model) {
    process.exit(await runFree((l) => console.log(l)));
  }
  // Real wiring, imported only here so a dry run loads as little as possible.
  const { config } = await import('../src/config/index.js');
  const code = await runModel(args, {
    provider: config.RRO_AI_PROVIDER,
    modelId: config.BEDROCK_MODEL_ID_RRO,
    assertAccount: async () => (await import('../src/config/aws.js')).assertProjectAwsAccount(),
    createProvider: async () => {
      // Imported lazily: only a run that passed every gate gets this far.
      const { RroBedrockProvider } = await import('../src/services/rro/bedrock-provider.js');
      return new RroBedrockProvider();
    },
    print: (l) => console.log(l),
  });
  process.exit(code);
}
