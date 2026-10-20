/**
 * Gold-set evaluation: reads every report in test/fixtures/gold through the
 * extraction pipeline and scores it against what is actually printed.
 *
 *   bun run gold:eval                         parser only, no network
 *   bun run gold:eval -- --with-model         parser + model fallback on the pages the parser cannot read
 *   bun run gold:eval -- --with-model --force-model
 *                                             send every page to the model (measures the prompt itself)
 *
 * Fixtures are public sample reports; no patient data is ever read here.
 * Writes test/fixtures/gold/last-run.json (parser-only) or last-run.model.json (model ran). The same pipeline the API runs is
 * used (ExtractionService with an in-memory store), so a number here is a number
 * for the real path: parser, fallback trigger, shared checks, dictionary.
 *
 * Tier here is the lab's own verdict from the printed range (low / inside /
 * high), computed by the benchmark engine with no client sheet. A report with
 * no printed range expects no tier. The engine cannot name an RRO stage, so a
 * "false transition" cannot occur by construction (see no-auto-transition.test.ts);
 * the figure that tracks the same risk here is tier agreement (1 minus it is the
 * share of found values given the wrong verdict).
 *
 * False-value rate counts output rows carrying a marker code that is not printed
 * on the report. A value kept with no marker code is counted as `unmapped`: it
 * is a miss for the gold set (the marker was not resolved) but is not a wrong
 * value.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDictionary } from '../services/biomarkers/dictionary.js';
import { benchmark } from '../services/biomarkers/engine.js';
import type { ExtractionModel } from '../services/biomarkers/extraction-model.js';
import {
  type ExtractionStore,
  type NewReading,
  createExtractionService,
} from '../services/biomarkers/extraction.service.js';
import { DEFAULT_EXTRACTION_POLICY, type ReportPageInput } from '../services/biomarkers/types.js';
import { readTextLayer } from '../services/report-reader/pdf.js';
import { modelCostUsd } from '../services/usage/pricing.js';

export const GOLD_DIR = join(import.meta.dir, '..', '..', 'test', 'fixtures', 'gold');

export type Tier = 'low' | 'high' | 'inside' | null;

export interface GoldValue {
  markerCode: string;
  printedName: string;
  rawValue: string;
  value: number;
  unit: string;
  labRange: { text: string; low: number | null; high: number | null } | null;
  expectedTier: Tier;
}

export interface GoldReport {
  name: string;
  kind: 'real' | 'slice';
  source: { pdf?: string; pagesFile?: string };
  derivedFrom?: string;
  slice?: string;
  values: GoldValue[];
}

export interface Counts {
  expected: number;
  found: number;
  unitCorrect: number;
  tierAgree: number;
  output: number;
  /** Output rows with a marker code that is not in the gold set for this report. */
  falseValues: number;
  /** Output rows with no marker code (value kept, marker not resolved): proposed for review, not wrong. */
  unmapped: number;
  pages: number;
  fallbackPages: number;
}

export interface Rates {
  valueAccuracy: number | null;
  unitAccuracy: number | null;
  tierAgreement: number | null;
  missRate: number | null;
  falseValueRate: number | null;
  fallbackRate: number | null;
}

export interface ReportResult {
  name: string;
  kind: 'real' | 'slice';
  slice: string | null;
  counts: Counts;
  rates: Rates;
  byMethod: { parser: number; model: number };
  usage: { inputTokens: number; outputTokens: number; costUsd: number | null } | null;
  error: string | null;
}

export interface RunOptions {
  model?: ExtractionModel | null;
  /** Send every page to the model: the parser is told it understood nothing. */
  forceModel?: boolean;
}

const ratio = (n: number, d: number): number | null => (d === 0 ? null : n / d);

export function ratesOf(c: Counts): Rates {
  return {
    valueAccuracy: ratio(c.found, c.expected),
    unitAccuracy: ratio(c.unitCorrect, c.found),
    tierAgreement: ratio(c.tierAgree, c.found),
    missRate: ratio(c.expected - c.found, c.expected),
    falseValueRate: ratio(c.falseValues, c.output),
    fallbackRate: ratio(c.fallbackPages, c.pages),
  };
}

export function sumCounts(all: Counts[]): Counts {
  const z: Counts = {
    expected: 0,
    found: 0,
    unitCorrect: 0,
    tierAgree: 0,
    output: 0,
    falseValues: 0,
    unmapped: 0,
    pages: 0,
    fallbackPages: 0,
  };
  for (const c of all) for (const k of Object.keys(z) as (keyof Counts)[]) z[k] += c[k];
  return z;
}

export function loadGoldSet(dir = GOLD_DIR): GoldReport[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.expected.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as GoldReport);
}

export async function loadPages(report: GoldReport, dir = GOLD_DIR): Promise<ReportPageInput[]> {
  const { pdf, pagesFile } = report.source;
  if (pdf) {
    const layer = await readTextLayer(new Uint8Array(readFileSync(join(dir, pdf))));
    return layer.pages.map((text, i) => ({
      pageNumber: i + 1,
      method: 'text_layer' as const,
      text,
      tables: [],
      ocrConfidence: null,
    }));
  }
  if (pagesFile) {
    const raw = JSON.parse(readFileSync(join(dir, pagesFile), 'utf8')) as {
      pages: { pageNumber: number; text: string }[];
    };
    return raw.pages.map((p) => ({
      pageNumber: p.pageNumber,
      method: 'text_layer' as const,
      text: p.text,
      tables: [],
      ocrConfidence: null,
    }));
  }
  throw new Error(`${report.name}: no source`);
}

/** A model that is never meant to be reached; used when the run is parser-only. */
function offlineModel(): ExtractionModel & { calls: number[][] } {
  const calls: number[][] = [];
  return {
    calls,
    async extract(pages) {
      calls.push(pages.map((p) => p.pageNumber));
      return {
        output: { contract: 'extract-v1', readings: [], unmapped: [], unreadable: [] },
        modelId: 'offline',
        promptVersion: 'offline',
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    },
  };
}

const dictionary = getDictionary();

function tierOf(row: NewReading): Tier {
  const low = row.lab_range_low == null ? null : Number(row.lab_range_low);
  const high = row.lab_range_high == null ? null : Number(row.lab_range_high);
  const labRange =
    row.lab_range_text == null && low === null && high === null
      ? null
      : { low, high, text: row.lab_range_text ?? '' };
  const result = benchmark(
    {
      markerCode: row.marker_code ?? null,
      value: Number(row.value),
      unit: row.unit,
      labRange,
    },
    [],
    {},
    (code, value, unit) => dictionary.normalise(code, value, unit),
  );
  if (result.tier === 'low' || result.tier === 'high') return result.tier;
  // Inside a usable printed range: the engine has no sheet row, so it answers no tier.
  if (low !== null || high !== null) return 'inside';
  return null;
}

export async function evaluateReport(
  report: GoldReport,
  opts: RunOptions = {},
  dir = GOLD_DIR,
): Promise<ReportResult> {
  const pages = await loadPages(report, dir);
  const offline = offlineModel();
  const model = opts.model ?? offline;
  const rows: NewReading[] = [];
  const store: ExtractionStore = {
    loadPages: async () => pages,
    storeNew: async (_id, build) => {
      rows.push(...build([]));
    },
  };
  const service = createExtractionService({
    store,
    dictionary,
    model,
    loadReport: async () => ({
      id: report.name,
      profile_id: 'gold',
      processing_status: 'read',
      rro_state_at_upload: null,
    }),
    audit: async () => {},
    // An understood share nothing can reach sends every page to the model.
    policy: opts.forceModel
      ? { ...DEFAULT_EXTRACTION_POLICY, minUnderstoodShare: 2 }
      : DEFAULT_EXTRACTION_POLICY,
  });

  const base = {
    name: report.name,
    kind: report.kind,
    slice: report.slice ?? null,
  };
  const empty: Counts = {
    expected: report.values.length,
    found: 0,
    unitCorrect: 0,
    tierAgree: 0,
    output: 0,
    falseValues: 0,
    unmapped: 0,
    pages: pages.length,
    fallbackPages: 0,
  };

  let summary: Awaited<ReturnType<typeof service.extractReport>>;
  try {
    summary = await service.extractReport({
      documentId: report.name,
      profileId: 'gold',
      actorAuthId: 'gold-eval',
      actorType: 'system',
    });
  } catch (error) {
    return {
      ...base,
      counts: empty,
      rates: ratesOf(empty),
      byMethod: { parser: 0, model: 0 },
      usage: null,
      error: (error as Error).message,
    };
  }

  const unmatched = [...rows];
  const counts = { ...empty, output: rows.length, fallbackPages: summary.pagesFallback };
  for (const want of report.values) {
    const at = unmatched.findIndex(
      (r) => r.marker_code === want.markerCode && Number(r.value) === want.value,
    );
    if (at === -1) continue;
    const [got] = unmatched.splice(at, 1) as [NewReading];
    counts.found++;
    if (got.unit.trim().toLowerCase() === want.unit.trim().toLowerCase()) counts.unitCorrect++;
    if (tierOf(got) === want.expectedTier) counts.tierAgree++;
  }
  counts.falseValues = unmatched.filter((r) => r.marker_code !== null).length;
  counts.unmapped = unmatched.length - counts.falseValues;

  const modelId = (model as { modelId?: string }).modelId;
  const ran = summary.pagesFallback > 0 && model !== offline;
  return {
    ...base,
    counts,
    rates: ratesOf(counts),
    byMethod: summary.byMethod,
    usage: ran
      ? {
          inputTokens: summary.usage.inputTokens,
          outputTokens: summary.usage.outputTokens,
          costUsd: modelId
            ? modelCostUsd(modelId, summary.usage.inputTokens, summary.usage.outputTokens)
            : null,
        }
      : null,
    error: null,
  };
}

export interface GoldRun {
  generatedAt: string;
  mode: 'parser-only' | 'with-model' | 'force-model';
  modelId: string | null;
  promptVersion: string | null;
  reports: ReportResult[];
  overall: { counts: Counts; rates: Rates };
  groups: Record<'real' | 'slice', { counts: Counts; rates: Rates }>;
  usage: { inputTokens: number; outputTokens: number; costUsd: number | null } | null;
}

export async function runGoldSet(opts: RunOptions = {}): Promise<GoldRun> {
  const reports: ReportResult[] = [];
  for (const g of loadGoldSet()) {
    const started = Date.now();
    reports.push(await evaluateReport(g, opts));
    if (opts.model) console.error(`  ${g.name} (${Date.now() - started} ms)`);
  }

  const group = (rs: ReportResult[]) => {
    const counts = sumCounts(rs.map((r) => r.counts));
    return { counts, rates: ratesOf(counts) };
  };
  const used = reports.flatMap((r) => (r.usage ? [r.usage] : []));
  const costs = used.map((u) => u.costUsd);
  const modelId = (opts.model as { modelId?: string } | null | undefined)?.modelId ?? null;
  return {
    generatedAt: new Date().toISOString(),
    mode: opts.forceModel ? 'force-model' : opts.model ? 'with-model' : 'parser-only',
    modelId,
    promptVersion: null,
    reports,
    overall: group(reports),
    groups: {
      real: group(reports.filter((r) => r.kind === 'real')),
      slice: group(reports.filter((r) => r.kind === 'slice')),
    },
    usage: used.length
      ? {
          inputTokens: used.reduce((a, u) => a + u.inputTokens, 0),
          outputTokens: used.reduce((a, u) => a + u.outputTokens, 0),
          costUsd: costs.some((c) => c === null)
            ? null
            : costs.reduce<number>((a, c) => a + (c ?? 0), 0),
        }
      : null,
  };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

const pct = (n: number | null) => (n === null ? '   - ' : `${(n * 100).toFixed(1).padStart(5)}%`);

function table(run: GoldRun): string {
  const head = ['report', 'value', 'unit', 'tier', 'miss', 'false', 'fallbk', 'unmapped'];
  const line = (name: string, r: Rates, c?: Counts) =>
    [
      name.padEnd(44),
      pct(r.valueAccuracy),
      pct(r.unitAccuracy),
      pct(r.tierAgreement),
      pct(r.missRate),
      pct(r.falseValueRate),
      pct(r.fallbackRate),
      String(c?.unmapped ?? '').padStart(8),
    ].join(' ');
  return [
    [head[0]?.padEnd(44), ...head.slice(1).map((h) => h.padStart(6))].join(' '),
    ...run.reports.map((r) => line(r.error ? `${r.name} (ERROR)` : r.name, r.rates, r.counts)),
    line('-- real layouts', run.groups.real.rates, run.groups.real.counts),
    line('-- parser-hard slices', run.groups.slice.rates, run.groups.slice.counts),
    line('-- OVERALL', run.overall.rates, run.overall.counts),
  ].join('\n');
}

async function main() {
  const args = process.argv.slice(2);
  const forceModel = args.includes('--force-model');
  const withModel = args.includes('--with-model') || forceModel;

  let model: ExtractionModel | null = null;
  let promptVersion: string | null = null;
  if (withModel) {
    const { hasExplicitAwsKeys } = await import('../config/aws.js');
    if (!hasExplicitAwsKeys() && !process.env.AWS_PROFILE) {
      console.error('Bedrock is not configured (no AWS keys or profile): running parser-only.');
    } else {
      const { BedrockExtractionModel } = await import('../services/biomarkers/extraction-model.js');
      const { EXTRACTION_PROMPT_VERSION } = await import(
        '../services/biomarkers/extraction-prompt.js'
      );
      model = new BedrockExtractionModel();
      promptVersion = EXTRACTION_PROMPT_VERSION;
    }
  }

  const run = await runGoldSet({ model, forceModel: model ? forceModel : false });
  run.promptVersion = promptVersion;
  console.log(table(run));
  console.log(
    `\nmode: ${run.mode}${run.modelId ? ` (${run.modelId}, prompt ${run.promptVersion})` : ''}`,
  );
  if (run.usage) {
    console.log(
      `model usage: ${run.usage.inputTokens} in / ${run.usage.outputTokens} out, ` +
        `${run.usage.costUsd === null ? 'cost unknown (model not priced)' : `$${run.usage.costUsd.toFixed(5)}`}`,
    );
  }
  for (const r of run.reports) if (r.error) console.log(`ERROR ${r.name}: ${r.error}`);
  // A model run never overwrites the parser-only record the regression test is written against.
  const out = join(GOLD_DIR, run.modelId ? 'last-run.model.json' : 'last-run.json');
  writeFileSync(out, `${JSON.stringify(run, null, 2)}\n`);
  console.log(`wrote ${out}`);
}

if (import.meta.main) {
  await main();
  // The AWS client keeps sockets open; the run is over.
  process.exit(0);
}
