/**
 * Run the 92 domain fixtures through the AI assessor (the `bedrock` provider) and compare
 * its answers with the deterministic engine. THIS COSTS MONEY once it runs.
 *
 *   bun run eval:domains:model                                   # dry run: prints the estimate, calls nothing
 *   bun run eval:domains:model --limit 3 --ids a,b               # subsets (dry run)
 *   bun run eval:domains:model --spend --confirm-estimate=<usd>  # the paid run
 *
 * Safety, in the order it is applied:
 *  1. The default is a dry run. It renders the prompts, prints the token and cost estimate
 *     and exits 0. It builds no AWS client and makes no network call.
 *  2. A paid run needs BOTH --spend and --confirm-estimate=<the estimated total in USD,
 *     3 decimals, exactly as printed>. Anything else prints the estimate and exits 0.
 *  3. A paid run needs RRO_AI_PROVIDER=bedrock and the STS account guard (the same one
 *     ai-content applies at boot) to pass. Wrong account or no access: exit 1, nothing sent.
 *  4. A model with no known price cannot be run: unknown cost is never confirmed.
 * Results go to eval/results/ (gitignored).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { paidRunRefusal } from '../src/config/paid-run-guard.js';
import { RRO_DOMAIN_CONFIG_V1 } from '../src/db/reference-data/rro-domain-config.v1.js';
import type { NewAiUsageRow } from '../src/db/schema.js';
import type { DomainAssessmentProvider } from '../src/services/rro/domain-engine/providers/types.js';
import {
  type Estimate,
  type FixtureRun,
  buildReport,
  confirmationNumber,
  estimate,
  formatEstimate,
  formatReport,
  parseArgs,
  runFixtures,
  selectFixtures,
} from './domain-model-eval.js';

export interface CliDeps {
  /** The configured provider setting and model. */
  provider: 'rules' | 'bedrock';
  modelId: string;
  /** Throws unless the credentials resolve to this project's AWS account. */
  assertAccount: () => Promise<{ account: string; arn: string }>;
  /** Built only after every gate has passed. */
  createProvider: () => DomainAssessmentProvider;
  /** Captures the usage rows the provider writes, for the cost line. */
  captureUsage: () => { rows: NewAiUsageRow[]; release: () => void };
  print: (line: string) => void;
  /** Environment for the CI refusal (default: process.env). */
  env?: Readonly<Record<string, string | undefined>>;
  resultsDir: string;
  now: () => Date;
}

/** Returns the process exit code. */
export async function runCli(argv: readonly string[], deps: CliDeps): Promise<number> {
  let args: ReturnType<typeof parseArgs>;
  let fixtures: ReturnType<typeof selectFixtures>;
  try {
    args = parseArgs(argv);
    fixtures = selectFixtures(args);
  } catch (error) {
    deps.print(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  if (args.spend) {
    const refusal = paidRunRefusal('eval:domains:model --spend', deps.env);
    if (refusal) {
      deps.print(refusal);
      return 1;
    }
  }

  const est: Estimate = estimate(fixtures, RRO_DOMAIN_CONFIG_V1, deps.modelId);
  deps.print('RRO domain assessor eval: ESTIMATE\n');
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

  const provider = deps.createProvider();
  const usage = deps.captureUsage();
  let runs: FixtureRun[];
  try {
    runs = await runFixtures(provider, fixtures, RRO_DOMAIN_CONFIG_V1, (done, total, run) =>
      deps.print(
        `  ${String(done).padStart(3)}/${total} ${run.fixture.id} ${run.result.refused ? `NO ANSWER (${run.result.reason})` : 'ok'} attempts=${run.result.attempts ?? '-'} ${run.ms}ms`,
      ),
    );
  } finally {
    usage.release();
  }

  const report = buildReport(runs);
  deps.print(`\n${formatReport(report)}`);

  const ok = usage.rows.filter((r) => r.status === 'ok');
  const inTok = ok.reduce((n, r) => n + (r.input_tokens ?? 0), 0);
  const outTok = ok.reduce((n, r) => n + (r.output_tokens ?? 0), 0);
  const cost = usage.rows.reduce((n, r) => n + (r.cost_usd ? Number(r.cost_usd) : 0), 0);
  const unpriced = ok.filter((r) => r.cost_usd == null).length;
  deps.print(
    `\nActual usage (metering recorder): ${usage.rows.length} calls, ${ok.length} ok, ${usage.rows.length - ok.length} failed; ${inTok} input + ${outTok} output tokens; cost $${cost.toFixed(4)}${unpriced > 0 ? ` (${unpriced} calls unpriced)` : ''}. Estimate was $${(est.costUsd ?? 0).toFixed(4)}.`,
  );

  mkdirSync(deps.resultsDir, { recursive: true });
  const stamp = deps.now().toISOString().replace(/[:.]/g, '-');
  const file = join(deps.resultsDir, `domain-model-${stamp}.json`);
  writeFileSync(
    file,
    JSON.stringify(
      {
        ranAt: deps.now().toISOString(),
        modelId: deps.modelId,
        promptVersion: provider.promptVersion,
        estimate: est,
        usage: {
          calls: usage.rows.length,
          inputTokens: inTok,
          outputTokens: outTok,
          costUsd: cost,
        },
        report,
        runs: runs.map((r) => ({
          id: r.fixture.id,
          section: r.fixture.section,
          ms: r.ms,
          result: r.result,
        })),
      },
      null,
      2,
    ),
  );
  deps.print(`Results written to ${file}`);
  return 0;
}

if (import.meta.main) {
  // Real wiring. Imported here, not at the top, so a dry run loads as little as possible.
  const { config } = await import('../src/config/index.js');
  const { assertProjectAwsAccount } = await import('../src/config/aws.js');
  const { BedrockDomainProvider } = await import(
    '../src/services/rro/domain-engine/providers/bedrock-provider.js'
  );
  const { setUsageSink } = await import('../src/services/usage/recorder.js');
  const code = await runCli(process.argv.slice(2), {
    provider: config.RRO_AI_PROVIDER,
    modelId: config.BEDROCK_MODEL_ID_RRO,
    assertAccount: assertProjectAwsAccount,
    createProvider: () => new BedrockDomainProvider(),
    captureUsage: () => {
      const rows: NewAiUsageRow[] = [];
      setUsageSink(async (row) => {
        rows.push(row);
        try {
          const { db } = await import('../src/db/index.js');
          const { ai_usage } = await import('../src/db/schema.js');
          await db.insert(ai_usage).values(row);
        } catch {
          // Metering must never fail the run; the row is still counted above.
        }
      });
      return { rows, release: () => setUsageSink(null) };
    },
    print: (line) => console.log(line),
    resultsDir: join(import.meta.dir, 'results'),
    now: () => new Date(),
  });
  process.exit(code);
}
