/**
 * Real-pipeline acceptance (P-W11-6), prep/testing/README.md "Real pipeline acceptance".
 *
 * Plus private-doc-1 (the owner's own report, discovered at runtime, see plan/rro/real-pipeline.md).
 *
 * The five ORIGINAL Drlogy lab reports (test/fixtures/real-layouts/*.pdf) go through the whole
 * product path with real login tokens and real routes, and every reading, tier, domain score and
 * overall status is asserted against hand-written gold:
 *
 *   register/login -> profile -> care team (provider lead) -> upload the PDF (text layer) and a
 *   JPEG rasterised from the same page (Textract) -> reader -> parser + model fallback ->
 *   readings == gold -> clinician confirms -> benchmarks == gold tiers -> domain classification
 *   == gold pins -> report sections (model writer) -> care plan draft (422 where nothing scored) ->
 *   side-effect rows (usage metering, PHI audit, rro_classifications, documents,
 *   report_pages, user-provider rro_state untouched) -> negative cases.
 *
 * The report sections, care plan draft and extraction-metering stages assert in real mode what the
 * deleted stub tests only pretended (model provenance, one usage row with tokens > 0 and cost > 0,
 * no fallback, guardrail text); fake mode runs the rules path and prints those as counted skips.
 *
 * Zero mock, zero stub, zero seeding. Direct SQL is used for exactly: seedRroDomain() (marker ->
 * domain map and domain config, reference data the product never creates through an API),
 * READ-ONLY verification, and cleanup of this run's own rows.
 *
 * Gold lives in test/fixtures/gold/<doc>.expected.json (values) and
 * test/fixtures/pipeline/<doc>.pipeline.json (tiers with sheet boundaries, domain pins with
 * framework quotes, provisional engine gold). Nothing is computed by the code under test.
 *
 * MODES (PIPELINE_MODE, required):
 *   real  Textract + Sonnet. Paid. Needs RRO_AI_PROVIDER=bedrock, REPORT_OCR_PROVIDER=textract,
 *         AWS_ENDPOINT_URL unset, AWS_PROFILE=longeny and the STS account guard. Started by
 *         `./scripts/run-e2e.sh --real --yes-spend`; do not run it by hand.
 *   fake  rules engine + fake OCR + LocalStack. Free. Runs the identical flow and every check
 *         that does not need a real service; the rest is SKIPPED LOUDLY and counted.
 *
 *   --estimate            print the cost estimate and exit (no services, no AWS)
 *   PIPELINE_ONLY=a,b     run only these documents (e.g. drlogy-fbs)
 *   PIPELINE_COST_CEILING_USD (default 3.00)   abort and fail when this run's metered cost passes it
 *   PIPELINE_RECORD_PROVISIONAL=1  (fake mode only) write the engine's result as provisional gold
 *
 * Needs auth, user-provider and ai-content (LOGIN_RATE_LIMIT_MAX=1000 on auth) and LocalStack S3:
 *   set -a; source .env; set +a
 *   PIPELINE_MODE=fake AUTH_URL=http://localhost:3011 USER_PROVIDER_URL=http://localhost:3012 \
 *   TEST_BASE_URL=http://localhost:3014 bun run apps/ai-content-service/test/real-pipeline.e2e.ts
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { REPORT_SECTION_SEVERITIES, REPORT_SECTION_TYPES } from '@longeny/types';
import { PDFDocument } from 'pdf-lib';
import postgres from 'postgres';
import { paidRunRefusal } from '../src/config/paid-run-guard.js';
import {
  PRESCRIPTION_PLACEHOLDER,
  containsClinicalClaim,
  containsMedicationContent,
  validateDraftItems,
} from '../src/services/care-plan-draft/validator.js';
import { checkText } from '../src/services/rro/guardrails.js';
import { TEXTRACT_TABLES_USD_PER_PAGE, modelCostUsd } from '../src/services/usage/pricing.js';

// ── private-doc-1: the owner's own report, discovered at runtime (gitignored folder) ─────────────
//
// Nothing in this file names the person, quotes the report or contains one value from it. The
// document is found by globbing test/fixtures/private/ (first *.pdf in sorted order), its gold is
// parsed from the sibling `<stem>.gold.md` tables and its page scans from `<stem>-N.jpg`. When the
// folder or a file is absent (CI, other machines) the document is skipped loudly, never failed.
// See plan/rro/real-pipeline.md "private-doc-1".

const PRIVATE_DOC = 'private-doc-1';
const PRIVATE_DIR = path.join(import.meta.dir, 'fixtures', 'private');

interface PrivateGoldReading {
  page: number;
  name: string;
  value: number;
  unit: string;
  rangeText: string;
}
interface PrivateDoc {
  pdf: string;
  jpgs: string[];
  gold: PrivateGoldReading[];
  declaredTotal: number | null;
}

/** One gold row per markdown table line: | printed name | value | unit | printed range | flag |. */
export function parsePrivateGold(md: string): {
  readings: PrivateGoldReading[];
  total: number | null;
} {
  const readings: PrivateGoldReading[] = [];
  let page = 0;
  for (const raw of md.split('\n')) {
    const line = raw.trim();
    const heading = /^##\s+Page\s+(\d+)/i.exec(line);
    if (heading) {
      page = Number(heading[1]);
      continue;
    }
    if (!line.startsWith('|')) continue;
    const cells = line
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((c) => c.trim());
    if (cells.length < 4 || /^-+$/.test(cells[0] ?? '') || /^printed name$/i.test(cells[0] ?? ''))
      continue;
    const value = Number(cells[1]);
    if (!Number.isFinite(value) || !cells[0]) continue;
    readings.push({
      page,
      name: cells[0],
      value,
      unit: /^\(none\)$/i.test(cells[2] ?? '') ? '' : (cells[2] ?? ''),
      rangeText: cells[3] ?? '',
    });
  }
  const total = /Readings total:\s*(\d+)/i.exec(md);
  return { readings, total: total ? Number(total[1]) : null };
}

export function discoverPrivateDoc(dir: string = PRIVATE_DIR): PrivateDoc | null {
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).sort();
  const pdf = files.find((f) => f.toLowerCase().endsWith('.pdf'));
  if (!pdf) return null;
  const stem = pdf.slice(0, -4);
  const goldName = `${stem}.gold.md`;
  if (!files.includes(goldName)) return null;
  const esc = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const jpgs = files
    .map((f) => ({ f, m: new RegExp(`^${esc}-(\\d+)\\.jpe?g$`, 'i').exec(f) }))
    .filter((x): x is { f: string; m: RegExpExecArray } => x.m !== null)
    .sort((a, b) => Number(a.m[1]) - Number(b.m[1]))
    .map((x) => path.join(dir, x.f));
  const parsed = parsePrivateGold(readFileSync(path.join(dir, goldName), 'utf8'));
  if (parsed.readings.length === 0) return null;
  return {
    pdf: path.join(dir, pdf),
    jpgs,
    gold: parsed.readings,
    declaredTotal: parsed.total,
  };
}

/** "1,50,000 - 4,00,000", "<1 - 2", "< 40 - 200", "6-8": numeric bounds of a printed range. */
export function parsePrintedRange(
  text: string,
): { lowerOpen: boolean; low: number; high: number } | null {
  const m = /^(<|>)?(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/.exec(text.replace(/[\s,]/g, ''));
  if (!m) return null;
  return { lowerOpen: m[1] !== undefined, low: Number(m[2]), high: Number(m[3]) };
}

/** Tiers the gold states (derived from the printed range): keyed by the printed name, generic. */
export function privateExpectedTier(name: string): 'high' | 'low' | null {
  const n = name.toLowerCase().replace(/\s+/g, ' ').trim();
  if (/^(s\.?g\.?p\.?t\b.*|alt|alanine.*)$/.test(n) || /\(alt\)/.test(n)) return 'high';
  if (/^(s\.?g\.?o\.?t\b.*|ast|aspartate.*)$/.test(n) || /\(ast\)/.test(n)) return 'high';
  if (n === 'ggt') return 'high';
  if (n === 'lymphocytes') return 'high';
  if (n === 'neutrophils' || n === 'eosinophils') return 'low';
  return null;
}
const isLiverEnzyme = (name: string) =>
  /s\.?g\.?[po]\.?t|\(alt\)|\(ast\)|^ggt$/i.test(name.replace(/\s+/g, ' ').trim());

const privateDiscovered = discoverPrivateDoc();
const PRIVATE_SCAN_PAGES = privateDiscovered?.jpgs.length ?? 0;

// ── Estimate (pure; also printed by `run-e2e.sh --real` without --yes-spend) ──────────────────

const SONNET_ID = 'global.anthropic.claude-sonnet-4-5-20250929-v1:0';
const DOC_NAMES = [
  'drlogy-fbs',
  'drlogy-fpg-abnormal',
  'drlogy-hba1c',
  'drlogy-lipid-normal',
  'drlogy-lipid',
] as const;
// drlogy-lipid-normal has no usable benchmark tier, so its assessment never reaches the model.
const MODEL_ASSESSMENTS_EXPECTED = 8 + (privateDiscovered ? 1 : 0);
const MODEL_ASSESSMENTS_MAX = 10 + (privateDiscovered ? 2 : 0);
const ASSESS_IN = 3900;
const ASSESS_OUT = 1500;
const EXTRACT_PAGES_MAX = 5 + PRIVATE_SCAN_PAGES; // the private-doc-1 scan pages may fall back too
const EXTRACT_IN = 4000;
const EXTRACT_OUT = 1200;
const SAFETY = 2;
// Report sections and the care plan draft: one Sonnet call each, sized like the assessment. They run
// per document VARIANT (pdf and scan are separate profiles), so 2 x (5 Drlogy + private-doc-1). The
// care plan draft is refused 422 (no model call) where no domain scored: drlogy-lipid-normal, both
// variants, so it is outside the expected count and inside the maximum.
const DOCS_WITH_PRIVATE = DOC_NAMES.length + (privateDiscovered ? 1 : 0);
const SECTION_CALLS_EXPECTED = DOCS_WITH_PRIVATE * 2;
const SECTION_CALLS_MAX = DOCS_WITH_PRIVATE * 2;
const DRAFT_CALLS_EXPECTED = (DOCS_WITH_PRIVATE - 1) * 2;
const DRAFT_CALLS_MAX = DOCS_WITH_PRIVATE * 2;
const SECTIONS_IN = ASSESS_IN;
const SECTIONS_OUT = ASSESS_OUT;
const DRAFT_IN = ASSESS_IN;
const DRAFT_OUT = ASSESS_OUT;

export function costEstimate() {
  const assess = modelCostUsd(SONNET_ID, ASSESS_IN, ASSESS_OUT) ?? 0;
  const extract = modelCostUsd(SONNET_ID, EXTRACT_IN, EXTRACT_OUT) ?? 0;
  const sections = modelCostUsd(SONNET_ID, SECTIONS_IN, SECTIONS_OUT) ?? 0;
  const draft = modelCostUsd(SONNET_ID, DRAFT_IN, DRAFT_OUT) ?? 0;
  const textract = (DOC_NAMES.length + PRIVATE_SCAN_PAGES) * TEXTRACT_TABLES_USD_PER_PAGE;
  const expected =
    textract +
    MODEL_ASSESSMENTS_EXPECTED * assess +
    SECTION_CALLS_EXPECTED * sections +
    DRAFT_CALLS_EXPECTED * draft +
    EXTRACT_PAGES_MAX * extract;
  const maximum =
    textract +
    SAFETY *
      (MODEL_ASSESSMENTS_MAX * assess +
        SECTION_CALLS_MAX * sections +
        DRAFT_CALLS_MAX * draft +
        EXTRACT_PAGES_MAX * extract);
  return { assess, extract, sections, draft, textract, expected, maximum };
}

function printEstimate() {
  const e = costEstimate();
  const usd = (n: number) => `$${n.toFixed(4)}`;
  console.log('Cost estimate for one real-pipeline run (prices: src/services/usage/pricing.ts)');
  console.log(
    `  Textract    ${DOC_NAMES.length + PRIVATE_SCAN_PAGES} scan pages x $${TEXTRACT_TABLES_USD_PER_PAGE}/page       = ${usd(e.textract)}`,
  );
  console.log(
    `  Assessment  ${MODEL_ASSESSMENTS_EXPECTED} calls x (${ASSESS_IN} in x $3/M + ${ASSESS_OUT} out x $15/M) = ${MODEL_ASSESSMENTS_EXPECTED} x ${usd(e.assess)} = ${usd(MODEL_ASSESSMENTS_EXPECTED * e.assess)}`,
  );
  console.log(
    `  Sections    ${SECTION_CALLS_EXPECTED} calls (1 per document variant) x (${SECTIONS_IN} in + ${SECTIONS_OUT} out) = ${SECTION_CALLS_EXPECTED} x ${usd(e.sections)} = ${usd(SECTION_CALLS_EXPECTED * e.sections)}`,
  );
  console.log(
    `  Care plan   ${DRAFT_CALLS_EXPECTED} calls (variants with a scored domain; lipid-normal is refused 422) x (${DRAFT_IN} in + ${DRAFT_OUT} out) = ${DRAFT_CALLS_EXPECTED} x ${usd(e.draft)} = ${usd(DRAFT_CALLS_EXPECTED * e.draft)}`,
  );
  console.log(
    `  Extraction  up to ${EXTRACT_PAGES_MAX} scan pages x (${EXTRACT_IN} in + ${EXTRACT_OUT} out)   = ${EXTRACT_PAGES_MAX} x ${usd(e.extract)} = ${usd(EXTRACT_PAGES_MAX * e.extract)}`,
  );
  console.log(`  EXPECTED total                                    ${usd(e.expected)}`);
  console.log(
    `  MAXIMUM  (${MODEL_ASSESSMENTS_MAX} assessments, ${SECTION_CALLS_MAX} sections, ${DRAFT_CALLS_MAX} drafts, tokens x${SAFETY})  ${usd(e.maximum)}`,
  );
}

if (process.argv.includes('--estimate')) {
  printEstimate();
  process.exit(0);
}

// ── Mode and environment guard ───────────────────────────────────────────────────────────────

const MODE = process.env.PIPELINE_MODE;
if (MODE !== 'real' && MODE !== 'fake') {
  console.error('PIPELINE_MODE must be "real" or "fake"');
  process.exit(2);
}
const REAL = MODE === 'real';
if (REAL) {
  const refusal = paidRunRefusal('real-pipeline.e2e (PIPELINE_MODE=real)');
  if (refusal) {
    console.error(refusal);
    process.exit(2);
  }
}
const EXPECTED_ACCOUNT = '836533914754';
const CEILING = Number(process.env.PIPELINE_COST_CEILING_USD ?? '3.00');
const RECORD_PROVISIONAL = process.env.PIPELINE_RECORD_PROVISIONAL === '1';
const ONLY = (process.env.PIPELINE_ONLY ?? '').split(',').filter(Boolean);
// Real mode only: write each scan's stored OCR page (text, tables, confidence) here, to turn the
// run into an offline fixture for test/ocr-tables.test.ts. Read-only on the pipeline; see plan/rro/real-pipeline.md.
const RECORD_OCR_DIR = process.env.PIPELINE_RECORD_OCR_DIR ?? '';

function fatal(message: string): never {
  console.error(`\x1b[31m${message}\x1b[0m`);
  process.exit(2);
}
if (!Number.isFinite(CEILING) || CEILING <= 0)
  fatal('PIPELINE_COST_CEILING_USD must be a positive number');
if (RECORD_OCR_DIR && !REAL)
  fatal('PIPELINE_RECORD_OCR_DIR is for real mode only: the fake OCR is not Textract output');
if (RECORD_PROVISIONAL && REAL)
  fatal(
    'PIPELINE_RECORD_PROVISIONAL is for fake mode only: provisional gold is the engine, not the model',
  );

const AUTH = process.env.AUTH_URL ?? 'http://localhost:3001';
const UP = process.env.USER_PROVIDER_URL ?? 'http://localhost:3002';
const AI = process.env.TEST_BASE_URL ?? 'http://localhost:3004';
// Report files stay on LocalStack in both modes. Real mode has no AWS_ENDPOINT_URL (Textract and
// Bedrock must reach AWS), so S3_ENDPOINT_URL names LocalStack for storage.
const S3 = process.env.S3_ENDPOINT_URL ?? process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566';
const BUCKET = process.env.S3_DOCUMENTS_BUCKET ?? 'longeny-documents';
if (!/^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(`${S3}/`))
  fatal(`S3 endpoint ${S3} is not LocalStack. This suite never creates or uses real S3 buckets.`);
if (!process.env.AI_CONTENT_DATABASE_URL || !process.env.CORE_DATABASE_URL)
  fatal('database URLs missing — did you `source .env`?');

if (REAL) {
  const problems: string[] = [];
  if (process.env.RRO_AI_PROVIDER !== 'bedrock') problems.push('RRO_AI_PROVIDER must be bedrock');
  if (process.env.REPORT_OCR_PROVIDER !== 'textract')
    problems.push('REPORT_OCR_PROVIDER must be textract');
  if (process.env.AWS_ENDPOINT_URL)
    problems.push('AWS_ENDPOINT_URL must be unset (it would send Textract/Bedrock to LocalStack)');
  if (process.env.AWS_PROFILE !== 'longeny')
    problems.push('AWS_PROFILE must be longeny (source internal-notes/aws/env.sh)');
  if (process.env.AWS_ACCESS_KEY_ID === 'test' || process.env.AWS_SECRET_ACCESS_KEY === 'test')
    problems.push(
      'AWS_ACCESS_KEY_ID/SECRET are the LocalStack placeholders and would shadow the profile',
    );
  if (!process.env.BEDROCK_MODEL_ID_RRO) problems.push('BEDROCK_MODEL_ID_RRO must be set');
  if (!process.env.BEDROCK_MODEL_ID_EXTRACTION)
    problems.push('BEDROCK_MODEL_ID_EXTRACTION must be set');
  if (problems.length) fatal(`real mode refused:\n  - ${problems.join('\n  - ')}`);
  const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
  // The one STS call of the suite. Regional endpoint named outright, like config/aws.ts.
  const sts = new STSClient({
    region: 'ap-south-1',
    endpoint: 'https://sts.ap-south-1.amazonaws.com',
  });
  const who = await sts.send(new GetCallerIdentityCommand({}));
  if (who.Account !== EXPECTED_ACCOUNT)
    fatal(
      `STS account guard: credentials resolve to ${who.Account}, this suite may only use ${EXPECTED_ACCOUNT}`,
    );
  console.log(`AWS account guard passed: ${who.Account} (${who.Arn})`);
} else {
  const problems: string[] = [];
  if ((process.env.RRO_AI_PROVIDER ?? 'rules') !== 'rules')
    problems.push('RRO_AI_PROVIDER must be rules (or unset) in fake mode');
  if ((process.env.REPORT_OCR_PROVIDER ?? 'fake') !== 'fake')
    problems.push('REPORT_OCR_PROVIDER must be fake (or unset) in fake mode');
  if (process.env.AWS_PROFILE) problems.push('AWS_PROFILE must be unset in fake mode');
  if (problems.length) fatal(`fake mode refused:\n  - ${problems.join('\n  - ')}`);
}

const ai = postgres(process.env.AI_CONTENT_DATABASE_URL);
const core = postgres(process.env.CORE_DATABASE_URL);

// ── Counters ─────────────────────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
const skipped: { what: string; why: string }[] = [];
const provisionalDisagreements: {
  doc: string;
  variant: string;
  where: string;
  gold: unknown;
  got: unknown;
  basis: string;
}[] = [];
let provisionalCompared = 0;
let provisionalAgreed = 0;
const perDomain = new Map<string, { n: number; agree: number }>();
// private-doc-1 reading-quality numbers, kept apart from the Drlogy documents.
const privateStats = {
  ran: false,
  gold: 0,
  exact: 0,
  nameKept: 0,
  mapped: 0,
  rangeOk: 0,
  rangeTextOk: 0,
  extra: 0,
  pagesFallback: 0,
  unmappedNames: [] as string[],
  notExactNames: [] as string[],
  badRangeNames: [] as string[],
  passed: 0,
  failed: 0,
};

function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(
      `  ✗ ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)?.slice(0, 800)}`}`,
    );
  }
  return ok;
}
function skip(what: string, why: string) {
  skipped.push({ what, why });
  console.log(`  ~ SKIPPED (${MODE} mode): ${what} — ${why}`);
}

// biome-ignore lint/suspicious/noExplicitAny: parsed JSON of unknown shape in a test helper
type Json = any;

async function http(
  base: string,
  method: string,
  p: string,
  token?: string | null,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(240_000),
    });
    // The platform rate limit is per minute; a long run backs off instead of failing on it.
    if (res.status === 429 && attempt < 8) {
      await Bun.sleep(10_000);
      continue;
    }
    const text = await res.text();
    let parsed: Json = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {}
    return { status: res.status, body: parsed as Json };
  }
}

const RUN = Date.now().toString(36);
const PASSWORD = 'Pipeline123!@#x';
const claims = (t: string): Json =>
  JSON.parse(Buffer.from(t.split('.')[1] as string, 'base64').toString());

interface Account {
  label: string;
  email: string;
  credentialId: string;
  token: string;
}
async function login(email: string, password: string): Promise<string> {
  const r = await http(AUTH, 'POST', '/auth/login', null, { email, password });
  if (r.status !== 200)
    throw new Error(`login ${email} failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data.accessToken;
}
async function register(label: string): Promise<Account> {
  const email = `w11pipe-${label}-${RUN}@longeny.test`;
  const r = await http(AUTH, 'POST', '/auth/register', null, {
    email,
    password: PASSWORD,
    firstName: label,
    lastName: 'Pipeline',
  });
  if (r.status !== 201)
    throw new Error(`register ${label} failed: ${r.status} ${JSON.stringify(r.body)}`);
  return {
    label,
    email,
    credentialId: r.body.data.user.id,
    token: await login(email, PASSWORD),
  };
}

// ── Gold ─────────────────────────────────────────────────────────────────────────────────────

const FIX = path.join(import.meta.dir, 'fixtures');
interface GoldValue {
  markerCode: string;
  printedName: string;
  value: number;
  unit: string;
  labRange: { text: string; low: number | null; high: number | null } | null;
}
interface TierGold {
  markerCode: string;
  value: number;
  unit: string;
  labRange: string;
  labVerdict: string;
  tier: string | null;
  reason: string | null;
  decidedBy: string | null;
  derivation: string;
  sheetRows: { sourceRowId: number; reviewStatus: string; rawRanges: string[] }[];
  withPrintedDemographics?: {
    sex: string;
    age: number;
    tier: string | null;
    reason: string | null;
  };
}
interface Pin {
  domain: string;
  scores: (number | null)[];
  statuses: string[];
  quote: string;
}
interface Provisional {
  provisional: true;
  provider: string;
  rulesVersion: string;
  configVersion: string;
  recordedAt: string;
  domains: Record<string, { score: number | null; status: string }>;
  overall: { state: string | null };
}
interface PipelineGold {
  name: string;
  patient: { sex: string; age: number };
  tiers: TierGold[];
  modelCall: { expected: boolean; reason: string };
  domains: {
    pinned: Pin[];
    any: { domain: string; why: string }[];
    overall: { states: (string | null)[]; quote: string };
    openItems: string[];
  };
  provisional: Provisional | null;
}
const goldFile = (n: string) => path.join(FIX, 'pipeline', `${n}.pipeline.json`);
const loadGold = (n: string) => ({
  values: (
    JSON.parse(readFileSync(path.join(FIX, 'gold', `${n}.expected.json`), 'utf8')) as {
      values: GoldValue[];
    }
  ).values,
  pipe: JSON.parse(readFileSync(goldFile(n), 'utf8')) as PipelineGold,
});

const docs = DOC_NAMES.filter((n) => ONLY.length === 0 || ONLY.includes(n));
const privateWanted = ONLY.length === 0 || ONLY.includes(PRIVATE_DOC);
if (docs.length === 0 && !privateWanted)
  fatal(`PIPELINE_ONLY matched no document: ${ONLY.join(',')}`);

// A real run compares with provisional gold; a missing file is a set-up error, not a skip.
if (REAL) {
  for (const n of docs)
    if (!loadGold(n).pipe.provisional)
      fatal(
        `provisional domain gold missing for ${n}: record it first with PIPELINE_MODE=fake PIPELINE_RECORD_PROVISIONAL=1`,
      );
}

// ── Preflight ────────────────────────────────────────────────────────────────────────────────

for (const [n, u] of [
  ['auth', `${AUTH}/health`],
  ['user-provider', `${UP}/health`],
  ['ai-content', `${AI}/health`],
  ['S3 (LocalStack)', `${S3}/_localstack/health`],
] as const) {
  try {
    if (!(await fetch(u)).ok) throw new Error('not ok');
  } catch (e) {
    fatal(`${n} not reachable at ${u}: ${e}`);
  }
}
await fetch(`${S3}/${BUCKET}`, { method: 'PUT' });
const pdftoppm = spawnSync('pdftoppm', ['-v']);
if (pdftoppm.error) fatal('pdftoppm (poppler-utils) is required to rasterise the scan variant');

// ── Run state ────────────────────────────────────────────────────────────────────────────────

const profileIds: string[] = [];
const reportIds: string[] = [];
const started = Date.now();
const tmp = mkdtempSync(path.join(tmpdir(), 'pipeline-'));

class CostCeilingError extends Error {}
async function runCost() {
  await Bun.sleep(150);
  const rows = await ai`
    SELECT kind::text AS kind, purpose, coalesce(model_id, '') AS model_id, status::text AS status,
           count(*)::int AS n, coalesce(sum(input_tokens), 0)::int AS tin,
           coalesce(sum(output_tokens), 0)::int AS tout, coalesce(sum(pages), 0)::int AS pages,
           coalesce(sum(cost_usd), 0)::float AS cost,
           count(*) FILTER (WHERE cost_usd IS NULL AND status = 'ok')::int AS unpriced
    FROM ai_usage
    WHERE provider <> 'fake' AND (profile_id = ANY(${profileIds}::uuid[]) OR document_id = ANY(${reportIds}::uuid[]))
    GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4`;
  return rows as unknown as {
    kind: string;
    purpose: string;
    model_id: string;
    status: string;
    n: number;
    tin: number;
    tout: number;
    pages: number;
    cost: number;
    unpriced: number;
  }[];
}
async function guardCost(stage: string) {
  const total = (await runCost()).reduce((s, r) => s + r.cost, 0);
  if (total > CEILING)
    throw new CostCeilingError(
      `cost ceiling exceeded before ${stage}: $${total.toFixed(4)} > $${CEILING.toFixed(2)}`,
    );
  return total;
}

// Report tables
interface ReadingRow {
  doc: string;
  variant: string;
  method: string;
  expected: number;
  correct: number;
  missing: string[];
  extra: string[];
  wrong: string[];
  fallbackPages: number;
}
interface TierRow {
  doc: string;
  variant: string;
  total: number;
  ok: number;
  bad: string[];
}
interface DomainRow {
  doc: string;
  variant: string;
  provider: string;
  pinsTotal: number;
  pinsOk: number;
  overall: string;
  bad: string[];
}
const readingRows: ReadingRow[] = [];
const tierRows: TierRow[] = [];
const domainRows: DomainRow[] = [];

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const fmt = (x: unknown) => (x === null || x === undefined ? 'null' : String(x));

try {
  const { seedRroDomain } = await import('../src/db/seed-rro-domain.js');
  await seedRroDomain(); // reference data: marker -> domain map and domain config
  const refCount = (
    (
      await ai`SELECT count(*)::int AS n FROM biomarker_reference WHERE retired_at IS NULL`
    )[0] as Json
  ).n as number;
  if (refCount < 100) fatal('biomarker_reference is empty — run `bun run db:seed-reference`');

  // ── Setup through real routes ──────────────────────────────────────────────────────────────
  console.log(
    `\n[ setup through real routes — ${MODE} mode, ${docs.length} document(s)${privateWanted ? ` + ${PRIVATE_DOC}${privateDiscovered ? '' : ' (absent)'}` : ''} ]`,
  );
  const owners = new Map<string, Account>();
  for (const n of docs) owners.set(n, await register(`owner-${n.replace('drlogy-', '')}`));
  const privateOwner = privateWanted && privateDiscovered ? await register('owner-private1') : null;
  const stranger = await register('stranger');
  const provider = await register('provider');
  const admin2 = await register('admin2');
  check(
    'accounts registered, tokens come from /auth/login',
    [...owners.values(), ...(privateOwner ? [privateOwner] : []), stranger, provider, admin2].every(
      (a) => a.token.split('.').length === 3,
    ),
  );

  const superToken = await login('superadmin@longeny.com', 'SuperAdmin123!@#');
  const adminToken = await login('admin@longeny.com', 'Admin123!@#');
  const roles = await http(AUTH, 'GET', '/auth/roles', superToken);
  const providerRole = roles.body?.data?.find((r: Json) => r.name === 'provider');
  const adminRole = roles.body?.data?.find((r: Json) => r.name === 'admin');
  check('provider and admin roles exist', Boolean(providerRole?.id && adminRole?.id), roles.body);

  const reg = await http(UP, 'POST', '/providers/register', provider.token, {
    businessName: `Pipeline Clinic ${RUN}`,
    specializations: ['functional medicine'],
    qualifications: ['MD'],
    phone: '+919800000000',
    address: {
      line1: '1 Test Street',
      city: 'Pune',
      state: 'MH',
      country: 'IN',
      postalCode: '411001',
    },
  });
  check('POST /providers/register -> 201', reg.status === 201, reg);
  const providerId = reg.body?.data?.id as string;
  const ver = await http(UP, 'POST', `/admin/providers/${providerId}/verify`, adminToken, {});
  check('admin verifies the provider', ver.status === 200, ver);
  const assign = await http(AUTH, 'PUT', `/auth/users/${provider.credentialId}/roles`, superToken, {
    roleIds: [providerRole.id],
  });
  check('super_admin assigns the provider role', assign.status === 200, assign);
  const providerToken = await login(provider.email, PASSWORD);
  check('provider re-login token carries role provider', claims(providerToken).role === 'provider');
  const admin2Assign = await http(
    AUTH,
    'PUT',
    `/auth/users/${admin2.credentialId}/roles`,
    superToken,
    {
      roleIds: [adminRole.id],
    },
  );
  check('super_admin promotes admin2', admin2Assign.status === 200, admin2Assign);
  const admin2Token = await login(admin2.email, PASSWORD);

  // ── Helpers bound to the setup ─────────────────────────────────────────────────────────────

  const memberships = new Map<string, string>(); // profile id -> the lead's care_team membership id
  async function makeProfile(owner: Account, label: string) {
    const created = await http(UP, 'POST', '/profiles', owner.token, {
      relation: 'father',
      firstName: `${label}-${RUN}`,
    });
    const id = created.body?.data?.id as string;
    check(`profile ${label}: owner creates it`, created.status === 201 && Boolean(id), created);
    profileIds.push(id);
    const add = await http(UP, 'POST', `/profiles/${id}/care-team`, admin2Token, {
      providerId,
      role: 'lead',
    });
    check(`profile ${label}: admin proposes the provider as lead`, add.status === 201, add);
    const consent = await http(
      UP,
      'POST',
      `/profiles/${id}/care-team/${add.body?.data?.id}/consent`,
      owner.token,
    );
    check(
      `profile ${label}: owner confirms (membership active)`,
      consent.status === 200 && consent.body?.data?.status === 'active',
      consent,
    );
    memberships.set(id, add.body?.data?.id as string);
    return id;
  }

  async function declare(
    token: string | null,
    profileId: string,
    fileName: string,
    mimeType: string,
    size: number,
    title: string,
  ) {
    return http(AI, 'POST', `/profiles/${profileId}/reports`, token, {
      title,
      fileName,
      fileSize: size,
      mimeType,
      documentType: 'lab_report',
      reportedAt: '2026-09-01',
    });
  }
  async function putBytes(upload: Json, bytes: Uint8Array) {
    const host = new URL(upload.url).hostname;
    if (host !== 'localhost' && host !== '127.0.0.1')
      throw new Error(`upload link points at ${host}, not LocalStack`);
    return fetch(upload.url, {
      method: 'PUT',
      headers: upload.headers,
      body: bytes as unknown as BodyInit,
    });
  }
  async function waitSettled(reportId: string, token: string, ms: number) {
    const until = Date.now() + ms;
    let last: Json = null;
    while (Date.now() < until) {
      last = (await http(AI, 'GET', `/reports/${reportId}`, token)).body?.data;
      if (last && (last.processing_status === 'read' || last.processing_status === 'failed'))
        return last;
      await Bun.sleep(1000);
    }
    return last;
  }

  // Everything the pipeline must NOT change in user-provider. The classification route hands the
  // suggestion to the lead, so suggested_* and updated_at move by design; the stage, the review
  // flag, the domain states and the transition history must not.
  const stateSnapshot = async (ids: string[]) => ({
    rro_state:
      await core`SELECT id, profile_id, current_state, goal, entered_at, review_required, review_reason, created_at FROM rro_state WHERE profile_id = ANY(${ids}::uuid[]) ORDER BY profile_id`,
    rro_domain_state:
      await core`SELECT * FROM rro_domain_state WHERE profile_id = ANY(${ids}::uuid[]) ORDER BY profile_id, domain`,
    transitions:
      await core`SELECT id, source FROM rro_transition WHERE profile_id = ANY(${ids}::uuid[]) ORDER BY id`,
  });
  const snapshots = new Map<string, Awaited<ReturnType<typeof stateSnapshot>>>();

  // ── Stages that need a real model to mean anything (zero stub rule) ─────────────────────────
  //
  // Each stage runs in both modes. What only a real service can prove is asserted in real mode and
  // printed as a loud, counted skip in fake mode. private-doc-1 passes `redact`: counts only, no
  // marker, no text, no value ever reaches the output.

  const WITHHELD = '(details withheld: private-doc-1)';
  const detailOf = (redact: boolean, v: unknown) => (redact ? WITHHELD : v);
  const SECTION_TYPES: readonly string[] = REPORT_SECTION_TYPES;
  const SECTION_SEVERITIES: readonly string[] = REPORT_SECTION_SEVERITIES;
  // services/biomarkers/extraction-model.ts PAGES_PER_CALL: one model call per this many pages.
  const EXTRACTION_PAGES_PER_CALL = 4;
  const usageFor = (purpose: string, profileId: string, reportId: string) =>
    ai`SELECT kind::text AS kind, purpose, model_id, prompt_version, status::text AS status,
              input_tokens, output_tokens, pages, cost_usd::float AS cost, document_id, profile_id
       FROM ai_usage
       WHERE purpose = ${purpose} AND (profile_id = ${profileId}::uuid OR document_id = ${reportId}::uuid)
       ORDER BY occurred_at`;

  /** Stage 3: what the extraction wrote and metered, against what the summary printed. */
  async function extractionMetering(
    tag: string,
    e: {
      reportId: string;
      profileId: string;
      variant: 'pdf' | 'scan';
      sum: Json;
      pageRows: number;
      redact: boolean;
    },
  ) {
    const { sum } = e;
    const P = sum.pagesFallback as number;
    check(
      `${tag}: pagesFallback is recorded as a count (${P}); pages parsed ${sum.pagesParsed} + fallback = ${e.pageRows} stored pages`,
      Number.isInteger(P) &&
        P >= 0 &&
        Number.isInteger(sum.pagesParsed) &&
        sum.pagesParsed + P === e.pageRows,
      { pagesParsed: sum.pagesParsed, pagesFallback: sum.pagesFallback, pageRows: e.pageRows },
    );
    const by = await ai`
      SELECT extraction_method::text AS method, count(*)::int AS n,
             count(*) FILTER (WHERE model_id IS NOT NULL)::int AS with_model,
             count(*) FILTER (WHERE prompt_version IS NOT NULL)::int AS with_prompt,
             count(DISTINCT model_id)::int AS model_ids, count(DISTINCT prompt_version)::int AS prompts,
             count(DISTINCT page_number)::int AS pages,
             min(model_id) AS model_id, min(prompt_version) AS prompt_version
      FROM biomarker_readings WHERE document_id = ${e.reportId}::uuid GROUP BY 1`;
    const dbParser = (by.find((x) => x.method === 'parser') ?? { n: 0, with_model: 0 }) as Json;
    const dbModel = (by.find((x) => x.method === 'model') ?? { n: 0 }) as Json;
    check(
      `${tag}: printed "parser ${sum.byMethod?.parser}, model ${sum.byMethod?.model}, pagesFallback ${P}" equals the database (readings by extraction_method: parser ${dbParser.n}, model ${dbModel.n})`,
      sum.byMethod?.parser === dbParser.n && sum.byMethod?.model === dbModel.n,
      { printed: sum.byMethod, db: { parser: dbParser.n, model: dbModel.n } },
    );
    check(`${tag}: parser readings carry no model id`, dbParser.with_model === 0, {
      parserWithModelId: dbParser.with_model,
    });
    const usage = await usageFor('report_extraction', e.profileId, e.reportId);

    if (P === 0) {
      check(
        `${tag}: no page went to the model: no model reading and no report_extraction usage row`,
        dbModel.n === 0 && usage.length === 0,
        { modelReadings: dbModel.n, usageRows: usage.length },
      );
      if (REAL && e.variant === 'scan')
        skip(
          `${tag}: model-fallback metering (model readings carry model_id + prompt_version, report_extraction rows tokens > 0 and cost > 0, calls = ceil(pages/${EXTRACTION_PAGES_PER_CALL}))`,
          'not applicable in this real run: pagesFallback is 0, the parser read every page',
        );
      if (!REAL)
        skip(
          `${tag}: model-fallback metering (model readings carry model_id + prompt_version, report_extraction rows tokens > 0 and cost > 0, calls = ceil(pages/${EXTRACTION_PAGES_PER_CALL}))`,
          'fake mode has no extraction model; a text-layer document is parser-only, asserted above',
        );
      return;
    }
    if (!REAL) {
      skip(
        `${tag}: model-fallback metering for ${P} fallback page(s)`,
        'fake mode has no extraction model (the route would call Bedrock); needs PIPELINE_MODE=real',
      );
      return;
    }
    // Real: the model answered for P pages.
    const calls = Math.ceil(P / EXTRACTION_PAGES_PER_CALL);
    check(
      `${tag}: ${P} fallback page(s) metered as ${calls} report_extraction call(s), each a model row, status ok, tokens > 0, cost > 0, model ${process.env.BEDROCK_MODEL_ID_EXTRACTION}, linked to this document and profile`,
      usage.length === calls &&
        usage.every(
          (u) =>
            u.kind === 'model' &&
            u.status === 'ok' &&
            u.input_tokens > 0 &&
            u.output_tokens > 0 &&
            u.cost > 0 &&
            u.model_id === process.env.BEDROCK_MODEL_ID_EXTRACTION &&
            /^extract-/.test(u.prompt_version) &&
            u.document_id === e.reportId &&
            u.profile_id === e.profileId,
        ),
      detailOf(e.redact, usage),
    );
    check(
      `${tag}: each extraction cost = tokens x the model price`,
      usage.every(
        (u) =>
          Math.abs(u.cost - (modelCostUsd(u.model_id, u.input_tokens, u.output_tokens) ?? -1)) <
          1e-5,
      ),
      detailOf(e.redact, usage),
    );
    if (dbModel.n > 0) {
      check(
        `${tag}: ${dbModel.n} model reading(s) carry extraction_method model, model_id ${process.env.BEDROCK_MODEL_ID_EXTRACTION} and the prompt version of the usage row`,
        dbModel.with_model === dbModel.n &&
          dbModel.with_prompt === dbModel.n &&
          dbModel.model_ids === 1 &&
          dbModel.model_id === process.env.BEDROCK_MODEL_ID_EXTRACTION &&
          dbModel.prompts === 1 &&
          dbModel.prompt_version === usage[0]?.prompt_version &&
          /^extract-/.test(dbModel.prompt_version),
        detailOf(e.redact, dbModel),
      );
      check(
        `${tag}: the model readings come from at most the ${P} fallback page(s) (${dbModel.pages} distinct)`,
        dbModel.pages >= 1 && dbModel.pages <= P,
        { pages: dbModel.pages, pagesFallback: P },
      );
    } else {
      console.log(
        `  (note) ${P} page(s) went to the model and it returned no reading; the usage row is still asserted`,
      );
    }
  }

  /** Stage 1: the report narrative, written by the provider RRO_AI_PROVIDER selects. */
  async function reportSectionsStage(
    tag: string,
    s: { profileId: string; reportId: string; owner: Account; redact: boolean },
  ) {
    await guardCost(`${tag} report sections`);
    const url = `/reports/${s.reportId}/sections/generate`;
    const listUrl = `/reports/${s.reportId}/sections`;
    let r = await http(AI, 'POST', url, null);
    check(`${tag}: sections generate without a token -> 401`, r.status === 401, r.status);
    r = await http(AI, 'POST', url, stranger.token);
    check(`${tag}: sections generate by another account -> 404`, r.status === 404, r.status);
    check(
      `${tag}: those refusals stored no section`,
      (
        (
          await ai`SELECT count(*)::int AS n FROM report_sections WHERE document_id = ${s.reportId}::uuid`
        )[0] as Json
      ).n === 0,
    );
    const empty = await http(AI, 'GET', listUrl, s.owner.token);
    check(
      `${tag}: before generating, the owner reads an empty narrative -> 200 []`,
      empty.status === 200 && Array.isArray(empty.body?.data) && empty.body.data.length === 0,
      empty.status,
    );

    const gen = await http(AI, 'POST', url, providerToken);
    const made: Json[] = gen.body?.data ?? [];
    if (
      !check(
        `${tag}: the lead provider generates the report sections -> 200 with sections`,
        gen.status === 200 && Array.isArray(made) && made.length > 0,
        detailOf(s.redact, gen.body?.error ?? gen.status),
      )
    )
      return;
    const rows = await ai`
      SELECT * FROM report_sections WHERE document_id = ${s.reportId}::uuid ORDER BY sort_order`;
    check(
      `${tag}: sections stored: one row per returned section, each equal to the response field by field`,
      rows.length === made.length &&
        made.every((m, i) => {
          const d = rows[i];
          return (
            m.id === d?.id &&
            m.report_id === d?.document_id &&
            m.profile_id === d?.profile_id &&
            m.section_type === d?.section_type &&
            m.sort_order === d?.sort_order &&
            (m.marker_code ?? null) === (d?.marker_code ?? null) &&
            m.title === d?.title &&
            m.body === d?.body &&
            (m.severity ?? null) === (d?.severity ?? null) &&
            m.model === d?.model &&
            m.prompt_version === d?.prompt_version &&
            new Date(m.created_at).getTime() === new Date(d?.created_at).getTime()
          );
        }),
      detailOf(s.redact, { made: made.length, rows: rows.length }),
    );
    check(
      `${tag}: every section is for this profile and report; title and body are not empty`,
      rows.every((x) => x.profile_id === s.profileId && x.title && x.body),
    );
    check(
      `${tag}: sort_order runs 0..${rows.length - 1} with no gap or duplicate`,
      rows.every((x, i) => x.sort_order === i),
      rows.map((x) => x.sort_order),
    );
    check(
      `${tag}: every section type is in the allowed set and the types follow reading order`,
      rows.every(
        (x, i) =>
          SECTION_TYPES.includes(x.section_type) &&
          (i === 0 ||
            SECTION_TYPES.indexOf(rows[i - 1]?.section_type) <=
              SECTION_TYPES.indexOf(x.section_type)),
      ),
      rows.map((x) => x.section_type),
    );
    check(
      `${tag}: the first section is the one summary; severities are in the allowed set or null`,
      rows[0]?.section_type === 'summary' &&
        rows.filter((x) => x.section_type === 'summary').length === 1 &&
        rows.every((x) => x.severity === null || SECTION_SEVERITIES.includes(x.severity)),
      rows.map((x) => `${x.section_type}/${x.severity}`),
    );
    // Nothing for a marker the report does not carry, nothing for a rejected or absent reading.
    const readingsNow = await ai`
      SELECT marker_code, status::text AS status FROM biomarker_readings
      WHERE document_id = ${s.reportId}::uuid AND status <> 'rejected' AND marker_code IS NOT NULL`;
    const live = new Set(readingsNow.map((x) => x.marker_code as string));
    const confirmedCodes = new Set(
      readingsNow.filter((x) => x.status === 'confirmed').map((x) => x.marker_code as string),
    );
    const unconfirmedCodes = [...live].filter((c) => !confirmedCodes.has(c));
    const stray = rows.filter((x) => x.marker_code !== null && !live.has(x.marker_code));
    check(
      `${tag}: no section names a marker without a live reading (${rows.filter((x) => x.marker_code !== null).length} marker-specific sections)`,
      stray.length === 0,
      detailOf(
        s.redact,
        stray.map((x) => x.marker_code),
      ),
    );
    // The rules writer says so on every value a clinician has not confirmed (all Drlogy readings are
    // confirmed here; some of the owner's report may not be). A model's wording is not asserted.
    if (!REAL) {
      const sectionOfUnconfirmed = rows.filter(
        (x) =>
          unconfirmedCodes.includes(x.marker_code) &&
          (x.section_type === 'flag' || x.section_type === 'marker_card'),
      );
      check(
        `${tag}: every flag/marker card of an unconfirmed marker says it is unconfirmed (${unconfirmedCodes.length} unconfirmed marker(s), ${sectionOfUnconfirmed.length} section(s))`,
        sectionOfUnconfirmed.every((x) => /not been confirmed/.test(x.body)),
        detailOf(
          s.redact,
          sectionOfUnconfirmed.map((x) => x.section_type),
        ),
      );
    }
    if (!REAL)
      check(
        `${tag}: the rules writer gives every mapped live marker a marker card`,
        [...live].every((c) =>
          rows.some((x) => x.section_type === 'marker_card' && x.marker_code === c),
        ),
        detailOf(s.redact, { live: live.size }),
      );

    const again = await http(AI, 'GET', listUrl, s.owner.token);
    check(
      `${tag}: the owner reads the same narrative (ids, order, text) -> 200`,
      again.status === 200 &&
        again.body?.data?.length === rows.length &&
        again.body.data.every(
          (x: Json, i: number) => x.id === rows[i]?.id && x.body === rows[i]?.body,
        ),
      again.status,
    );
    r = await http(AI, 'GET', listUrl, stranger.token);
    check(`${tag}: another account cannot read the sections -> 404`, r.status === 404, r.status);
    r = await http(AI, 'GET', listUrl, null);
    check(`${tag}: no token on the sections -> 401`, r.status === 401, r.status);

    // PHI audit rows are written after the response.
    await Bun.sleep(600);
    const phi = await ai`
      SELECT action, actor_id, status_code, success, profile_id FROM phi_access_log
      WHERE resource_id = ${s.reportId} AND action LIKE 'report_sections.%'`;
    const has = (action: string, actor: string, status: number) =>
      phi.some(
        (p) =>
          p.action === action &&
          p.actor_id === actor &&
          p.status_code === status &&
          (status >= 400 || (p.success === true && p.profile_id === s.profileId)),
      );
    check(
      `${tag}: phi_access_log: provider generate 200, owner read 200, the stranger's refusal 404 audited`,
      has('report_sections.generate', provider.credentialId, 200) &&
        has('report_sections.list', s.owner.credentialId, 200) &&
        has('report_sections.generate', stranger.credentialId, 404),
      phi.map((p) => `${p.action}/${p.status_code}`),
    );

    // Guardrails: no diagnosis, no prescribing, no stage change in what was written.
    const violations: string[] = [];
    for (const x of rows) {
      for (const f of ['title', 'body'] as const) {
        for (const v of checkText(
          { field: `${x.section_type}#${x.sort_order}.${f}`, text: x[f], claim: false },
          { inputTexts: [] },
        ))
          violations.push(`${v.field} ${v.category}/${v.rule}${s.redact ? '' : ` "${v.excerpt}"`}`);
      }
    }
    check(
      `${tag}: guardrail text rules hold on all ${rows.length} section titles and bodies (no diagnosis, prescribing or stage change)`,
      violations.length === 0,
      violations,
    );

    const usage = await usageFor('report_sections', s.profileId, s.reportId);
    if (REAL) {
      check(
        `${tag}: the writer was the model: every row has model ${process.env.BEDROCK_MODEL_ID_RRO} and a sections-<date> prompt version (not deterministic, not sections-rules-*)`,
        rows.every(
          (x) =>
            x.model === process.env.BEDROCK_MODEL_ID_RRO &&
            x.model !== 'deterministic' &&
            /^sections-\d/.test(x.prompt_version),
        ),
        detailOf(s.redact, [...new Set(rows.map((x) => `${x.model}|${x.prompt_version}`))]),
      );
      check(
        `${tag}: metering: exactly one report_sections model row, status ok, tokens > 0, cost > 0 = tokens x price, model and prompt version equal the rows, linked to this document and profile`,
        usage.length === 1 &&
          usage[0]?.kind === 'model' &&
          usage[0]?.status === 'ok' &&
          usage[0]?.input_tokens > 0 &&
          usage[0]?.output_tokens > 0 &&
          usage[0]?.cost > 0 &&
          Math.abs(
            usage[0]?.cost -
              (modelCostUsd(usage[0]?.model_id, usage[0]?.input_tokens, usage[0]?.output_tokens) ??
                -1),
          ) < 1e-5 &&
          usage[0]?.model_id === rows[0]?.model &&
          usage[0]?.prompt_version === rows[0]?.prompt_version &&
          usage[0]?.document_id === s.reportId &&
          usage[0]?.profile_id === s.profileId,
        detailOf(s.redact, usage),
      );
    } else {
      check(
        `${tag}: the rules writer wrote it: model deterministic, prompt version sections-rules-*, no red_flag (rules never decide danger)`,
        rows.every(
          (x) => x.model === 'deterministic' && /^sections-rules-/.test(x.prompt_version),
        ) && !rows.some((x) => x.section_type === 'red_flag'),
        detailOf(s.redact, [...new Set(rows.map((x) => `${x.model}|${x.prompt_version}`))]),
      );
      check(
        `${tag}: the rules writer meters nothing: no report_sections ai_usage row (cost 0 convention)`,
        usage.length === 0,
        usage.length,
      );
      skip(
        `${tag}: sections written by the model (provider/model/prompt version on the rows; red_flag allowed only here)`,
        'RRO_AI_PROVIDER=rules in fake mode; needs PIPELINE_MODE=real',
      );
      skip(
        `${tag}: report_sections ai_usage row (tokens > 0, cost > 0 = tokens x price, linked to document and profile)`,
        'the rules writer calls no model; needs PIPELINE_MODE=real',
      );
    }
  }

  /** Stage 2: the care plan draft, by the lead provider, from the classification and the sections. */
  async function carePlanDraftStage(
    tag: string,
    s: {
      profileId: string;
      reportId: string;
      owner: Account;
      redact: boolean;
      classification: Json; // the response data of the post-confirmation domain classification
    },
  ) {
    await guardCost(`${tag} care plan draft`);
    const url = `/profiles/${s.profileId}/care-plan/draft`;
    const cl = s.classification;
    const domains: Json[] = Object.values(cl?.classification?.domains ?? {});
    const scored = domains.filter((x) => x.status !== 'insufficient_data');
    const expect422 = Boolean(cl?.refused_reason) || scored.length === 0;

    let r = await http(AI, 'POST', url, null);
    check(`${tag}: care plan draft without a token -> 401`, r.status === 401, r.status);
    r = await http(AI, 'POST', url, s.owner.token);
    check(`${tag}: the account holder cannot draft -> 403`, r.status === 403, r.status);
    r = await http(AI, 'POST', url, stranger.token);
    check(
      `${tag}: another account cannot draft -> 403/404`,
      [403, 404].includes(r.status),
      r.status,
    );
    const nothingBefore = async () => ({
      versions: (
        (
          await core`SELECT count(*)::int AS n FROM care_plan_versions v JOIN care_plans p ON p.id = v.care_plan_id WHERE p.profile_id = ${s.profileId}::uuid`
        )[0] as Json
      ).n as number,
      log: (
        (
          await ai`SELECT count(*)::int AS n FROM care_plan_drafts_log WHERE profile_id = ${s.profileId}::uuid`
        )[0] as Json
      ).n as number,
    });
    const before = await nothingBefore();
    check(
      `${tag}: those refusals stored nothing`,
      before.versions === 0 && before.log === 0,
      before,
    );

    const res = await http(AI, 'POST', url, providerToken);
    if (expect422) {
      check(
        `${tag}: no domain has scored evidence: the lead's draft is refused 422 INSUFFICIENT_DATA (nothing is invented)`,
        res.status === 422 && res.body?.error?.code === 'INSUFFICIENT_DATA',
        detailOf(s.redact, res.body?.error ?? res.status),
      );
      const after = await nothingBefore();
      const spent = await usageFor('care_plan_draft', s.profileId, s.reportId);
      check(
        `${tag}: the refusal wrote no plan version, no drafts log row, no care_team_audit row and spent nothing`,
        after.versions === 0 &&
          after.log === 0 &&
          spent.length === 0 &&
          (
            (
              await core`SELECT count(*)::int AS n FROM care_team_audit WHERE profile_id = ${s.profileId}::uuid AND action = 'care_plan_draft_generated'`
            )[0] as Json
          ).n === 0,
        { after, spent: spent.length },
      );
      return;
    }

    if (
      !check(
        `${tag}: the lead provider drafts the care plan -> 201`,
        res.status === 201,
        detailOf(s.redact, res.body?.error ?? res.status),
      )
    )
      return;
    const d = res.body.data as Json;
    const v = d.version as Json;
    const items: Json[] = v?.items ?? [];

    // Fallback first: a model run that silently became the rules drafter is a failed paid run.
    if (REAL)
      check(
        `${tag}: no fallback: the model delivered a valid draft${d.fallbackFrom ? ` (FELL BACK from ${d.fallbackFrom}: ${d.fallbackReason})` : ''}`,
        d.fallbackFrom === undefined && d.fallbackReason === undefined,
        { fallbackFrom: d.fallbackFrom, fallbackReason: d.fallbackReason },
      );

    const [vRow] = await core`SELECT * FROM care_plan_versions WHERE id = ${v?.id}::uuid`;
    const [pRow] = await core`SELECT * FROM care_plans WHERE id = ${d.care_plan_id}::uuid`;
    check(
      `${tag}: stored version equals the response: id, version 1, title, summary, status draft, items, care plan; plan is a draft for this profile`,
      vRow?.id === v.id &&
        vRow?.care_plan_id === d.care_plan_id &&
        vRow?.version === v.version &&
        v.version === 1 &&
        vRow?.title === v.title &&
        vRow?.summary === v.summary &&
        vRow?.status === 'draft' &&
        v.status === 'draft' &&
        Bun.deepEquals(vRow?.items, items) &&
        vRow?.notes_for_patient === null &&
        vRow?.approved_by === null &&
        vRow?.approved_at === null &&
        pRow?.profile_id === s.profileId &&
        pRow?.status === 'draft' &&
        d.plan_status === 'draft',
      detailOf(s.redact, { vRow: { ...vRow, items: undefined }, status: pRow?.status }),
    );
    check(
      `${tag}: items, field by field: ${items.length} items with snake_case unique keys, a label, an allowed category and frequency, target_count 1-100`,
      items.length >= 2 &&
        new Set(items.map((i) => i.item_key)).size === items.length &&
        items.every(
          (i) =>
            /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(i.item_key) &&
            typeof i.label === 'string' &&
            i.label.length > 0 &&
            ['nutrition', 'training', 'lifestyle', 'monitoring', 'prescription', 'safety'].includes(
              i.category,
            ) &&
            ['daily', 'weekly', 'custom'].includes(i.frequency) &&
            Number.isInteger(i.target_count) &&
            i.target_count >= 1 &&
            i.target_count <= 100,
        ),
      detailOf(
        s.redact,
        items.map((i) => i.item_key),
      ),
    );

    // Provenance
    const g = vRow?.generation as Json;
    const [leadUser] =
      await core`SELECT id FROM users WHERE auth_id = ${provider.credentialId}::uuid`;
    check(
      `${tag}: generation (jsonb) equals the response; created_by is the lead; sourceIds = [classification id, ...section ids]`,
      Bun.deepEquals(g, v.generation) &&
        vRow?.created_by === leadUser?.id &&
        g?.sourceIds?.[0] === cl.id &&
        d.domainClassificationId === cl.id &&
        Bun.deepEquals(g?.sourceIds?.slice(1), d.sourceSectionIds) &&
        typeof g?.generatedAt === 'string',
      detailOf(s.redact, { gen: g, cl: cl.id }),
    );
    const eligible = await ai`
      SELECT s.id FROM report_sections s JOIN documents dd ON dd.id = s.document_id
      WHERE s.profile_id = ${s.profileId}::uuid AND s.section_type IN ('suggestion', 'next_step', 'flag')
        AND dd.status <> 'deleted'
        AND (s.marker_code IS NULL OR s.marker_code IN
             (SELECT marker_code FROM biomarker_readings WHERE profile_id = ${s.profileId}::uuid AND status = 'confirmed'))`;
    const eligibleIds = new Set(eligible.map((x) => x.id as string));
    check(
      `${tag}: the draft was written from stored sections: ${d.sourceSectionIds.length} source section(s), all suggestion/next_step/flag of confirmed or report-wide content (none of an unconfirmed marker)`,
      d.sourceSectionIds.length > 0 &&
        (d.sourceSectionIds as string[]).every((id) => eligibleIds.has(id)),
      { sources: d.sourceSectionIds.length, eligible: eligible.length },
    );

    const [log] =
      await ai`SELECT * FROM care_plan_drafts_log WHERE profile_id = ${s.profileId}::uuid`;
    const logRows =
      await ai`SELECT id FROM care_plan_drafts_log WHERE profile_id = ${s.profileId}::uuid`;
    check(
      `${tag}: care_plan_drafts_log: one row = response logId; requested_by the lead; provider/model/prompt_version equal the response; version, classification, sources, item count`,
      logRows.length === 1 &&
        log?.id === d.logId &&
        log?.requested_by_auth_id === provider.credentialId &&
        log?.provider === d.provider &&
        (log?.model_id ?? null) === (d.modelId ?? null) &&
        log?.prompt_version === d.promptVersion &&
        log?.plan_version_id === v.id &&
        log?.domain_classification_id === cl.id &&
        Bun.deepEquals(log?.source_section_ids, d.sourceSectionIds) &&
        log?.items_count === items.length &&
        (log?.fallback_from ?? undefined) === d.fallbackFrom,
      detailOf(s.redact, log),
    );
    const aud = await core`
      SELECT * FROM care_team_audit WHERE profile_id = ${s.profileId}::uuid AND action = 'care_plan_draft_generated'`;
    check(
      `${tag}: care_team_audit: one care_plan_draft_generated row: lead membership, lead user, version, provider, item count`,
      aud.length === 1 &&
        aud[0]?.membership_id === memberships.get(s.profileId) &&
        aud[0]?.actor_user_id === leadUser?.id &&
        aud[0]?.metadata?.version_id === v.id &&
        aud[0]?.metadata?.care_plan_id === d.care_plan_id &&
        aud[0]?.metadata?.provider === d.provider &&
        aud[0]?.metadata?.items_count === items.length,
      detailOf(s.redact, aud),
    );
    await Bun.sleep(600);
    const phi = await ai`
      SELECT actor_id, status_code, method FROM phi_access_log
      WHERE profile_id = ${s.profileId}::uuid AND action = 'care_plan.draft_generate' AND success = true`;
    check(
      `${tag}: phi_access_log: one successful care_plan.draft_generate by the lead, 201 POST`,
      phi.length === 1 &&
        phi[0]?.actor_id === provider.credentialId &&
        phi[0]?.status_code === 201 &&
        phi[0]?.method === 'POST',
      phi,
    );

    // Nothing approved, no tasks, the owner sees nothing.
    const tasks = (
      (
        await core`SELECT count(*)::int AS n FROM care_plan_task WHERE profile_id = ${s.profileId}::uuid`
      )[0] as Json
    ).n as number;
    check(`${tag}: no care_plan_task rows exist for the draft`, tasks === 0, tasks);
    const ownList = await http(UP, 'GET', `/profiles/${s.profileId}/care-plans`, s.owner.token);
    const ownPlan = await http(
      UP,
      'GET',
      `/profiles/${s.profileId}/care-plans/${d.care_plan_id}`,
      s.owner.token,
    );
    const ownTasks = await http(
      UP,
      'GET',
      `/profiles/${s.profileId}/care-plan/tasks`,
      s.owner.token,
    );
    check(
      `${tag}: the owner cannot see the draft: plan list empty, plan 404, no tasks`,
      ownList.status === 200 &&
        ownList.body?.data?.length === 0 &&
        ownPlan.status === 404 &&
        ownTasks.status === 200 &&
        ownTasks.body?.data?.length === 0,
      { list: ownList.status, plan: ownPlan.status, tasks: ownTasks.status },
    );
    const leadList = await http(UP, 'GET', `/profiles/${s.profileId}/care-plans`, providerToken);
    check(
      `${tag}: the lead sees the draft with its generation provenance`,
      leadList.status === 200 &&
        leadList.body?.data?.[0]?.versions?.[0]?.status === 'draft' &&
        Bun.deepEquals(leadList.body.data[0].versions[0].generation, g),
      leadList.status,
    );

    // Prescription placeholder and the approval block
    const rx = items.filter((i) => i.category === 'prescription');
    check(
      `${tag}: exactly one prescription item: the clinician placeholder, byte for byte, the only clinician_to_complete item`,
      rx.length === 1 &&
        Bun.deepEquals(rx[0], PRESCRIPTION_PLACEHOLDER) &&
        items.filter((i) => i.clinician_to_complete).length === 2 &&
        items.filter(
          (i) =>
            i.item_key === 'general_urgent_care_clinician_line' &&
            i.category === 'safety' &&
            i.instructions === undefined,
        ).length === 1,
      detailOf(s.redact, rx),
    );
    const ap = await http(
      UP,
      'POST',
      `/profiles/${s.profileId}/care-plans/${d.care_plan_id}/approve`,
      providerToken,
    );
    check(
      `${tag}: approval is refused 409 CARE_PLAN_CLINICIAN_ITEMS_PENDING while the placeholder remains; the version stays a draft`,
      ap.status === 409 &&
        ap.body?.error?.code === 'CARE_PLAN_CLINICIAN_ITEMS_PENDING' &&
        ((await core`SELECT status FROM care_plan_versions WHERE id = ${v.id}::uuid`)[0] as Json)
          .status === 'draft',
      detailOf(s.redact, ap.body?.error ?? ap.status),
    );

    // Every item passes the medication/dose validator and the guardrail text check.
    const verdict = validateDraftItems(items, { allowPlaceholder: true });
    check(
      `${tag}: the stored items pass the draft validator (no medication name or dose, no diagnosis wording, one placeholder)`,
      verdict.ok,
      verdict.ok ? undefined : detailOf(s.redact, verdict),
    );
    const bad: string[] = [];
    for (const i of items.filter((x) => x.category !== 'prescription')) {
      const text = `${i.label}. ${i.instructions ?? ''}`;
      if (containsMedicationContent(text)) bad.push(`${i.item_key}: medication/dose`);
      if (containsClinicalClaim(text)) bad.push(`${i.item_key}: clinical claim`);
      for (const vi of checkText(
        { field: `items.${i.item_key}`, text, claim: false },
        { inputTexts: [] },
      ))
        bad.push(`${i.item_key}: ${vi.category}/${vi.rule}${s.redact ? '' : ` "${vi.excerpt}"`}`);
    }
    for (const [field, text] of [
      ['title', v.title],
      ['summary', v.summary],
    ] as const)
      for (const vi of checkText({ field, text: String(text), claim: false }, { inputTexts: [] }))
        bad.push(`${field}: ${vi.category}/${vi.rule}${s.redact ? '' : ` "${vi.excerpt}"`}`);
    check(
      `${tag}: medication, dose and guardrail text checks hold on every item, the title and the summary`,
      bad.length === 0,
      bad,
    );

    const usage = await usageFor('care_plan_draft', s.profileId, s.reportId);
    if (REAL) {
      check(
        `${tag}: provenance: provider bedrock, model ${process.env.BEDROCK_MODEL_ID_RRO}, prompt version care-plan-draft-* in the response and in generation`,
        d.provider === 'bedrock' &&
          d.modelId === process.env.BEDROCK_MODEL_ID_RRO &&
          /^care-plan-draft-/.test(d.promptVersion) &&
          g?.provider === 'bedrock' &&
          g?.model === d.modelId &&
          g?.promptVersion === d.promptVersion &&
          g?.fallbackFrom === undefined,
        detailOf(s.redact, {
          provider: d.provider,
          modelId: d.modelId,
          promptVersion: d.promptVersion,
          gen: g,
        }),
      );
      check(
        `${tag}: drafts log records model_id and prompt_version of the model, fallback_from null`,
        log?.provider === 'bedrock' &&
          log?.model_id === process.env.BEDROCK_MODEL_ID_RRO &&
          /^care-plan-draft-/.test(log?.prompt_version) &&
          log?.fallback_from === null &&
          log?.fallback_reason === null,
        detailOf(s.redact, log),
      );
      check(
        `${tag}: metering: exactly one care_plan_draft model row, status ok, tokens > 0, cost > 0 = tokens x price, model and prompt version equal the draft, linked to this profile`,
        usage.length === 1 &&
          usage[0]?.kind === 'model' &&
          usage[0]?.status === 'ok' &&
          usage[0]?.input_tokens > 0 &&
          usage[0]?.output_tokens > 0 &&
          usage[0]?.cost > 0 &&
          Math.abs(
            usage[0]?.cost -
              (modelCostUsd(usage[0]?.model_id, usage[0]?.input_tokens, usage[0]?.output_tokens) ??
                -1),
          ) < 1e-5 &&
          usage[0]?.model_id === d.modelId &&
          usage[0]?.prompt_version === d.promptVersion &&
          usage[0]?.profile_id === s.profileId,
        detailOf(s.redact, usage),
      );
    } else {
      check(
        `${tag}: the rules drafter wrote it: provider rules, model null, prompt version care-plan-rules-1 in the response, generation and drafts log; no fallback`,
        d.provider === 'rules' &&
          d.modelId === null &&
          d.promptVersion === 'care-plan-rules-1' &&
          g?.provider === 'rules' &&
          g?.model === null &&
          g?.promptVersion === 'care-plan-rules-1' &&
          g?.fallbackFrom === undefined &&
          log?.provider === 'rules' &&
          log?.model_id === null &&
          log?.prompt_version === 'care-plan-rules-1' &&
          log?.fallback_from === null,
        detailOf(s.redact, { provider: d.provider, gen: g }),
      );
      check(
        `${tag}: the rules drafter meters nothing: no care_plan_draft ai_usage row`,
        usage.length === 0,
        usage.length,
      );
      skip(
        `${tag}: care plan written by the model (generation.provider bedrock, model id, prompt version care-plan-draft-*, drafts log model_id and prompt_version)`,
        'RRO_AI_PROVIDER=rules in fake mode; needs PIPELINE_MODE=real',
      );
      skip(
        `${tag}: care_plan_draft ai_usage row (tokens > 0, cost > 0 = tokens x price, linked to profile)`,
        'the rules drafter calls no model; needs PIPELINE_MODE=real',
      );
      skip(
        `${tag}: no fallback from the model (a fallback in real mode fails naming fallbackReason)`,
        'no model is asked in fake mode; needs PIPELINE_MODE=real',
      );
    }
  }

  // ── The pipeline, one document, one variant ─────────────────────────────────────────────────

  async function runVariant(
    docName: (typeof DOC_NAMES)[number],
    variant: 'pdf' | 'scan',
    owner: Account,
  ) {
    const { values, pipe } = loadGold(docName);
    const tag = `${docName}/${variant}`;
    console.log(`\n[ ${tag} ]`);
    const pdfBytes = new Uint8Array(readFileSync(path.join(FIX, 'real-layouts', `${docName}.pdf`)));
    let bytes = pdfBytes;
    let mime = 'application/pdf';
    let fileName = `${docName}.pdf`;
    if (variant === 'scan') {
      // The scanned page of the same report, made at test time exactly as in
      // infrastructure/ops/textract-real-scan-check.md.
      const base = path.join(tmp, docName);
      const r = spawnSync('pdftoppm', [
        '-jpeg',
        '-r',
        '150',
        '-f',
        '1',
        '-l',
        '1',
        '-singlefile',
        path.join(FIX, 'real-layouts', `${docName}.pdf`),
        base,
      ]);
      if (r.status !== 0) throw new Error(`pdftoppm failed: ${r.stderr}`);
      bytes = new Uint8Array(readFileSync(`${base}.jpg`));
      mime = 'image/jpeg';
      fileName = `${docName}.jpg`;
      check(
        `${tag}: JPEG rasterised from the original PDF (magic bytes, under Textract's 10 MB)`,
        bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.byteLength < 10 * 1024 * 1024,
        { bytes: bytes.byteLength },
      );
      if (!REAL) {
        skip(
          `${tag}: upload + Textract read + model extraction fallback of the scan`,
          'the fake OCR returns fixed text and cannot read a JPEG; needs REPORT_OCR_PROVIDER=textract',
        );
        skip(
          `${tag}: readings/tiers/domain gold for the scan variant`,
          'depends on the Textract read',
        );
        return;
      }
    }

    const profileId = await makeProfile(owner, tag.replace('/', '-'));
    snapshots.set(profileId, await stateSnapshot([profileId]));

    // (a) upload through the real route
    await guardCost(`${tag} upload`);
    const dec = await declare(
      owner.token,
      profileId,
      fileName,
      mime,
      bytes.byteLength,
      `${tag} ${RUN}`,
    );
    check(`${tag}: report declared -> 201`, dec.status === 201 || dec.status === 200, dec);
    const reportId = dec.body?.data?.report?.id as string;
    reportIds.push(reportId);
    const put = await putBytes(dec.body.data.upload, bytes);
    check(`${tag}: bytes PUT to the presigned LocalStack URL`, put.ok, put.status);
    const done = await http(AI, 'POST', `/reports/${reportId}/complete`, owner.token);
    check(`${tag}: complete -> 2xx`, done.status >= 200 && done.status < 300, done);

    // (b) reader
    const rep = await waitSettled(reportId, owner.token, REAL ? 180_000 : 60_000);
    check(
      `${tag}: reader finished: processing_status read`,
      rep?.processing_status === 'read',
      rep,
    );
    const wantMethod = variant === 'pdf' ? 'text_layer' : 'ocr';
    check(`${tag}: read_method ${wantMethod}`, rep?.read_method === wantMethod, rep?.read_method);
    const [docRow] = await ai`SELECT * FROM documents WHERE id = ${reportId}::uuid`;
    check(
      `${tag}: documents row: profile, mime, size, status, page_count 1`,
      docRow?.profile_id === profileId &&
        docRow?.mime_type === mime &&
        Number(docRow?.file_size) === bytes.byteLength &&
        docRow?.processing_status === 'read' &&
        docRow?.page_count === 1,
      docRow,
    );
    const pages = await ai`SELECT * FROM report_pages WHERE document_id = ${reportId}::uuid`;
    check(
      `${tag}: one report_pages row, method ${wantMethod}, non-empty text`,
      pages.length === 1 &&
        pages[0]?.method === wantMethod &&
        (pages[0]?.text as string).length > 40,
      pages.map((p) => ({ m: p.method, len: (p.text as string).length })),
    );
    if (RECORD_OCR_DIR && REAL && variant === 'scan') {
      mkdirSync(RECORD_OCR_DIR, { recursive: true });
      const recorded = path.join(RECORD_OCR_DIR, `${docName}.ocr-pages.json`);
      writeFileSync(
        recorded,
        `${JSON.stringify(
          {
            _label:
              'REAL TEXTRACT OUTPUT (stored report_pages rows) recorded by real-pipeline.e2e.ts. Fictitious-patient vendor template.',
            document: docName,
            recordedAt: new Date().toISOString(),
            pages: [...pages]
              .sort((a, b) => Number(a.page_number) - Number(b.page_number))
              .map((p) => ({
                pageNumber: Number(p.page_number),
                method: p.method,
                text: p.text,
                tables: p.tables,
                confidence: p.ocr_confidence === null ? null : Number(p.ocr_confidence),
              })),
          },
          null,
          2,
        )}\n`,
      );
      console.log(`  recorded OCR page(s) -> ${recorded}`);
    }
    if (variant === 'scan') {
      check(
        `${tag}: the page came from Textract, not the fake reader (no "FAKE OCR", confidence recorded)`,
        !(pages[0]?.text as string).includes('FAKE OCR') && Number(pages[0]?.ocr_confidence) > 50,
        { conf: pages[0]?.ocr_confidence },
      );
    } else {
      check(`${tag}: a text-layer page has no OCR confidence`, pages[0]?.ocr_confidence === null);
    }

    // extraction: parser first, model for pages it cannot read
    await guardCost(`${tag} extraction`);
    const ext = await http(AI, 'POST', `/reports/${reportId}/extract`, owner.token);
    check(`${tag}: extract -> 202`, ext.status === 202, ext);
    const sum = ext.body?.data ?? {};
    console.log(
      `  extraction: parser ${sum.byMethod?.parser ?? '?'}, model ${sum.byMethod?.model ?? '?'}, pagesFallback ${sum.pagesFallback ?? '?'}, unmapped ${JSON.stringify(sum.unmapped ?? [])}, unreadable ${JSON.stringify(sum.unreadable ?? [])}`,
    );
    if (variant === 'pdf')
      check(
        `${tag}: the text layer is parsed by rules, no page goes to the model`,
        sum.pagesFallback === 0 && sum.byMethod?.model === 0,
        sum,
      );
    await extractionMetering(tag, {
      reportId,
      profileId,
      variant,
      sum,
      pageRows: pages.length,
      redact: false,
    });
    await guardCost(`${tag} readings`);

    // (c) every reading against gold
    const list = await http(AI, 'GET', `/reports/${reportId}/readings`, owner.token);
    const got: Json[] = list.body?.data ?? [];
    check(`${tag}: GET readings -> 200`, list.status === 200, list.status);
    const wanted = new Map(values.map((v) => [v.markerCode, v]));
    const correct: Json[] = [];
    const rr: ReadingRow = {
      doc: docName,
      variant,
      method: wantMethod,
      expected: values.length,
      correct: 0,
      missing: [],
      extra: [],
      wrong: [],
      fallbackPages: sum.pagesFallback ?? 0,
    };
    const seen = new Set<string>();
    for (const g of got) {
      const w = g.marker_code ? wanted.get(g.marker_code) : undefined;
      const label = `${g.marker_code ?? 'UNMAPPED'} "${g.printed_name}" = ${g.value} ${g.unit}`;
      if (!w) rr.extra.push(label);
      else if (seen.has(w.markerCode)) rr.extra.push(`duplicate ${label}`);
      else if (Number(g.value) !== w.value || !same(g.unit, w.unit))
        rr.wrong.push(`${label} (gold ${w.value} ${w.unit})`);
      else {
        seen.add(w.markerCode);
        correct.push(g);
      }
    }
    rr.correct = correct.length;
    rr.missing = values.filter((v) => !seen.has(v.markerCode)).map((v) => v.markerCode);
    for (const v of values) {
      const g = correct.find((c) => c.marker_code === v.markerCode);
      check(
        `${tag}: reading ${v.markerCode} = ${v.value} ${v.unit}`,
        Boolean(g),
        got.filter((x) => x.marker_code === v.markerCode || Number(x.value) === v.value),
      );
    }
    check(`${tag}: no extra or wrong reading`, rr.extra.length === 0 && rr.wrong.length === 0, {
      extra: rr.extra,
      wrong: rr.wrong,
    });
    check(
      `${tag}: reading count equals gold (${values.length})`,
      got.length === values.length,
      got.length,
    );
    check(
      `${tag}: every reading is proposed and provisional before the clinician acts`,
      got.every((g) => g.status === 'proposed' && g.provisional === true),
      got.map((g) => g.status),
    );
    readingRows.push(rr);
    const allCorrect = rr.correct === values.length && rr.extra.length + rr.wrong.length === 0;

    // unconfirmed readings never feed the assessment (free: no usable evidence, no model call)
    const pre = await http(
      AI,
      'POST',
      `/profiles/${profileId}/rro/domain-classification`,
      owner.token,
    );
    check(`${tag}: classification before confirmation -> 200`, pre.status === 200, pre);
    check(
      `${tag}: proposed readings are no evidence: refused insufficient_data, every domain insufficient, nothing excluded`,
      pre.body?.data?.refused_reason === 'insufficient_data' &&
        pre.body?.data?.suggested_state === null &&
        Object.values<Json>(pre.body.data.classification.domains).every(
          (d) => d.status === 'insufficient_data' && d.basis.length === 0,
        ) &&
        pre.body.data.classification.excludedReadings.length === 0,
      pre.body?.data?.classification?.domains,
    );

    // (d) clinician confirms through the real route
    const confirmed: Json[] = [];
    for (const g of correct) {
      const c = await http(AI, 'POST', `/readings/${g.id}/confirm`, providerToken);
      if (
        check(
          `${tag}: provider confirms ${g.marker_code} -> 200 confirmed`,
          c.status === 200 && c.body?.data?.status === 'confirmed',
          c,
        )
      )
        confirmed.push(g);
    }
    if (correct[0]) {
      const oc = await http(AI, 'POST', `/readings/${correct[0].id}/confirm`, owner.token);
      check(
        `${tag}: the owner cannot decide on a reading (403/409)`,
        [403, 409].includes(oc.status),
        oc.status,
      );
    }
    const dbConfirmed =
      await ai`SELECT id, status, marker_code FROM biomarker_readings WHERE document_id = ${reportId}::uuid AND status = 'confirmed'`;
    check(
      `${tag}: DB agrees: ${confirmed.length} confirmed rows, the same ids`,
      dbConfirmed.length === confirmed.length &&
        confirmed.every((g) => dbConfirmed.some((d) => d.id === g.id)),
      dbConfirmed.length,
    );

    // (e) tiers against gold
    const bm = await http(AI, 'GET', `/profiles/${profileId}/benchmarks`, owner.token);
    check(`${tag}: GET benchmarks -> 200`, bm.status === 200, bm.status);
    const markers: Json[] = (bm.body?.data?.panels ?? []).flatMap((p: Json) => p.markers);
    check(
      `${tag}: benchmarks list the confirmed markers and no unmapped reading`,
      markers.length === confirmed.length && (bm.body?.data?.unmapped ?? []).length === 0,
      { markers: markers.length, unmapped: bm.body?.data?.unmapped?.length },
    );
    const tr: TierRow = { doc: docName, variant, total: 0, ok: 0, bad: [] };
    const tierResult = (m: Json | undefined) =>
      m
        ? {
            tier: m.benchmark?.tier ?? null,
            reason: m.benchmark?.reason ?? null,
            source: m.benchmark?.source ?? null,
          }
        : null;
    const demo = await http(
      AI,
      'GET',
      `/profiles/${profileId}/benchmarks?sex=${pipe.patient.sex}&age=${pipe.patient.age}`,
      owner.token,
    );
    const demoMarkers: Json[] = (demo.body?.data?.panels ?? []).flatMap((p: Json) => p.markers);
    for (const t of pipe.tiers) {
      if (!confirmed.some((g) => g.marker_code === t.markerCode)) continue;
      const m = markers.find((x) => x.marker_code === t.markerCode);
      const got1 = tierResult(m);
      tr.total++;
      const ok =
        got1 !== null &&
        got1.tier === t.tier &&
        (t.tier === null
          ? got1.reason === t.reason
          : got1.source === 'lab_printed' || got1.source === 'client_sheet') &&
        (t.decidedBy === null || got1.source === t.decidedBy);
      if (ok) tr.ok++;
      else
        tr.bad.push(
          `${t.markerCode}: gold ${fmt(t.tier)}/${fmt(t.reason)} got ${JSON.stringify(got1)}`,
        );
      check(
        `${tag}: tier ${t.markerCode} ${t.value} ${t.unit} -> ${fmt(t.tier)}${t.tier ? ` (${t.decidedBy})` : ` (${t.reason})`}`,
        ok,
        { gold: t, got: got1 },
      );
      // the same marker with the demographics printed on the report
      const want = t.withPrintedDemographics ?? { tier: t.tier, reason: t.reason };
      const dg = tierResult(demoMarkers.find((x) => x.marker_code === t.markerCode));
      check(
        `${tag}: tier ${t.markerCode} with printed ${pipe.patient.sex}/${pipe.patient.age} -> ${fmt(want.tier)}${want.tier ? '' : ` (${want.reason})`}`,
        dg !== null && dg.tier === want.tier && (want.tier !== null || dg.reason === want.reason),
        { want, dg },
      );
      const fromList = (
        await http(AI, 'GET', `/reports/${reportId}/readings`, owner.token)
      ).body?.data?.find((x: Json) => x.marker_code === t.markerCode);
      if (t.tier === null && fromList)
        check(
          `${tag}: ${t.markerCode} reading list agrees on the null tier and reason`,
          fromList.benchmark?.tier === null && fromList.benchmark?.reason === t.reason,
          fromList.benchmark,
        );
    }
    tierRows.push(tr);

    // (f) domain classification
    if (!allCorrect) {
      check(
        `${tag}: domain assessment NOT run — the confirmed evidence differs from gold (no money is spent on wrong evidence)`,
        false,
        { missing: rr.missing, extra: rr.extra, wrong: rr.wrong },
      );
      domainRows.push({
        doc: docName,
        variant,
        provider: 'not run',
        pinsTotal: 0,
        pinsOk: 0,
        overall: 'not run',
        bad: ['readings differ from gold'],
      });
      return;
    }
    await guardCost(`${tag} domain assessment`);
    const cl = await http(
      AI,
      'POST',
      `/profiles/${profileId}/rro/domain-classification`,
      owner.token,
    );
    check(`${tag}: domain classification -> 200`, cl.status === 200, cl);
    const d = cl.body?.data;
    const cls = d?.classification;
    const dr: DomainRow = {
      doc: docName,
      variant,
      provider: d?.provider ?? '?',
      pinsTotal: 0,
      pinsOk: 0,
      overall: fmt(cls?.overall?.state),
      bad: [],
    };
    const [row] = await ai`SELECT * FROM rro_classifications WHERE id = ${d?.id}::uuid`;

    const callsModel = pipe.modelCall.expected;
    if (REAL) {
      if (callsModel) {
        check(
          `${tag}: Sonnet answered: provider bedrock, modelId ${process.env.BEDROCK_MODEL_ID_RRO}, promptVersion domain-assess-*, no fallback`,
          d.provider === 'bedrock' &&
            d.modelId === process.env.BEDROCK_MODEL_ID_RRO &&
            /^domain-assess-/.test(d.promptVersion) &&
            d.fallbackFrom === undefined &&
            d.fallbackReason === undefined,
          {
            provider: d.provider,
            modelId: d.modelId,
            promptVersion: d.promptVersion,
            fallbackFrom: d.fallbackFrom,
            fallbackReason: d.fallbackReason,
          },
        );
      } else {
        check(
          `${tag}: no usable evidence (${pipe.modelCall.reason.slice(0, 60)}...): engine answered, fallbackFrom bedrock / no_evidence, modelId null`,
          d.provider === 'rules' &&
            d.modelId === null &&
            d.fallbackFrom === 'bedrock' &&
            String(d.fallbackReason).startsWith('no_evidence'),
          { provider: d.provider, fallbackFrom: d.fallbackFrom, fallbackReason: d.fallbackReason },
        );
      }
    } else {
      check(
        `${tag}: engine answered as itself: provider rules, modelId null, promptVersion = rules version, no fallback`,
        d.provider === 'rules' &&
          d.modelId === null &&
          d.promptVersion === cls.rulesVersion &&
          d.fallbackFrom === undefined &&
          d.fallbackReason === undefined,
        { provider: d.provider, modelId: d.modelId, promptVersion: d.promptVersion },
      );
      skip(
        `${tag}: Sonnet provider fields (provider bedrock, modelId, promptVersion domain-assess-*, no fallback)`,
        'RRO_AI_PROVIDER=rules in fake mode',
      );
    }

    // stored row cross-checked field by field
    const usedModel = d.provider === 'bedrock';
    check(
      `${tag}: stored row equals the response, field by field`,
      row?.id === d.id &&
        row?.profile_id === d.profile_id &&
        d.profile_id === profileId &&
        row?.provider === d.provider &&
        (row?.model_id ?? null) === (d.modelId ?? null) &&
        row?.prompt_version === d.promptVersion &&
        row?.contract_version === d.contract_version &&
        d.contract_version === 'domain-1' &&
        row?.config_version === d.config_version &&
        d.config_version === cls.configVersion &&
        (row?.rules_version ?? null) === (d.rules_version ?? null) &&
        (usedModel ? row?.rules_version === null : row?.rules_version === cls.rulesVersion) &&
        (row?.fallback_from ?? undefined) === d.fallbackFrom &&
        (row?.fallback_reason ?? undefined) === d.fallbackReason &&
        row?.suggested_state === d.suggested_state &&
        (row?.refused_reason ?? null) === (d.refused_reason ?? null) &&
        row?.transitioned === false &&
        d.transitioned === false &&
        row?.state === null &&
        typeof row?.latency_ms === 'number' &&
        new Date(row?.created_at).toISOString() === new Date(d.created_at).toISOString() &&
        Bun.deepEquals(row?.domain_scores, cls) &&
        row?.rationale === cls.overall.reasons.join('\n'),
      { row, d: { ...d, classification: undefined } },
    );
    check(
      `${tag}: missing_data equals the insufficient domains`,
      Bun.deepEquals(
        [...(row?.missing_data as string[])].sort(),
        Object.entries<Json>(cls.domains)
          .filter(([, v]) => v.status === 'insufficient_data')
          .map(([k]) => k)
          .sort(),
      ),
      row?.missing_data,
    );
    const statusOf = (s: number | null) =>
      s === null
        ? 'insufficient_data'
        : s >= 4
          ? 'acute'
          : s === 3
            ? 'reverse'
            : s === 2
              ? 'restore'
              : 'optimise';
    check(
      `${tag}: structure: eight domains, score 0-4 or null, status consistent with the score`,
      Object.keys(cls.domains).length === 8 &&
        Object.values<Json>(cls.domains).every(
          (x) =>
            (x.score === null || (Number.isInteger(x.score) && x.score >= 0 && x.score <= 4)) &&
            x.status === statusOf(x.score),
        ),
      cls.domains,
    );
    const confirmedIds = new Set(confirmed.map((g) => g.id));
    check(
      `${tag}: evidence cites only confirmed readings of this report`,
      Object.values<Json>(cls.domains)
        .flatMap((x) => x.basis)
        .every((b: Json) => (b.sourceIds ?? []).every((id: string) => confirmedIds.has(id))),
    );

    // pinned gold: failures count
    for (const pin of pipe.domains.pinned) {
      const r = cls.domains[pin.domain];
      dr.pinsTotal++;
      const ok = r && pin.scores.includes(r.score) && pin.statuses.includes(r.status);
      if (ok) dr.pinsOk++;
      else
        dr.bad.push(
          `${pin.domain}: got ${fmt(r?.score)}/${r?.status}, pinned ${JSON.stringify(pin.scores)}/${pin.statuses}`,
        );
      check(
        `${tag}: PINNED ${pin.domain} score in ${JSON.stringify(pin.scores)} and status in [${pin.statuses}]`,
        Boolean(ok),
        {
          got: r && { score: r.score, status: r.status, basis: r.basis.map((b: Json) => b.text) },
          quote: pin.quote,
        },
      );
    }
    dr.pinsTotal++;
    const overallOk = pipe.domains.overall.states.includes(cls.overall.state);
    if (overallOk) dr.pinsOk++;
    else
      dr.bad.push(
        `overall: got ${fmt(cls.overall.state)}, pinned ${JSON.stringify(pipe.domains.overall.states)}`,
      );
    check(
      `${tag}: PINNED overall state in ${JSON.stringify(pipe.domains.overall.states)}`,
      overallOk,
      { got: cls.overall, quote: pipe.domains.overall.quote },
    );
    for (const a of pipe.domains.any) console.log(`  (any) ${a.domain}: ${a.why}`);
    domainRows.push(dr);

    // provisional gold (engine result), tier B
    const goldNow = loadGold(docName).pipe;
    const snapshot: Provisional = {
      provisional: true,
      provider: d.provider,
      rulesVersion: cls.rulesVersion,
      configVersion: cls.configVersion,
      recordedAt: new Date().toISOString(),
      domains: Object.fromEntries(
        Object.entries<Json>(cls.domains).map(([k, v]) => [
          k,
          { score: v.score, status: v.status },
        ]),
      ),
      overall: { state: cls.overall.state },
    };
    if (RECORD_PROVISIONAL && variant === 'pdf' && d.provider === 'rules') {
      goldNow.provisional = snapshot;
      writeFileSync(goldFile(docName), `${JSON.stringify(goldNow, null, 2)}\n`);
      console.log(
        `  provisional gold recorded for ${docName} (rules ${cls.rulesVersion}, config ${cls.configVersion})`,
      );
    } else if (goldNow.provisional) {
      const pv = goldNow.provisional;
      if (d.provider === 'rules' && !REAL) {
        if (pv.rulesVersion === cls.rulesVersion && pv.configVersion === cls.configVersion) {
          check(
            `${tag}: engine result equals its recorded provisional gold (same rules ${pv.rulesVersion}, config ${pv.configVersion}): deterministic`,
            Bun.deepEquals(pv.domains, snapshot.domains) &&
              pv.overall.state === snapshot.overall.state,
            { gold: pv, got: snapshot },
          );
        } else
          skip(
            `${tag}: engine vs provisional gold`,
            `versions moved (gold rules ${pv.rulesVersion}/config ${pv.configVersion}, now ${cls.rulesVersion}/${cls.configVersion}); re-record it`,
          );
      } else if (d.provider === 'bedrock') {
        // Comparison only: disagreements print and count, they never fail the suite.
        const cmp = (
          where: string,
          goldV: unknown,
          gotV: unknown,
          basis: string,
          domain?: string,
        ) => {
          provisionalCompared++;
          const agree = goldV === gotV;
          if (agree) provisionalAgreed++;
          else
            provisionalDisagreements.push({
              doc: docName,
              variant,
              where,
              gold: goldV,
              got: gotV,
              basis,
            });
          if (domain) {
            const s = perDomain.get(domain) ?? { n: 0, agree: 0 };
            s.n++;
            if (agree) s.agree++;
            perDomain.set(domain, s);
          }
        };
        for (const [dom, gv] of Object.entries(pv.domains))
          cmp(
            `domain ${dom} score`,
            gv.score,
            cls.domains[dom]?.score,
            (cls.domains[dom]?.basis ?? []).map((b: Json) => b.text).join(' | ') ||
              '(no basis stated)',
            dom,
          );
        cmp(
          'overall state',
          pv.overall.state,
          cls.overall.state,
          (cls.overall.reasons ?? []).join(' | '),
        );
      }
    }
    if (REAL && d.provider !== 'bedrock')
      skip(
        `${tag}: Sonnet vs provisional gold comparison`,
        'the model did not answer (no usable evidence), so there is no Sonnet result to compare',
      );
    if (!REAL && !goldNow.provisional && !RECORD_PROVISIONAL)
      skip(`${tag}: provisional domain gold comparison`, 'no provisional gold recorded yet');
    if (!REAL)
      skip(
        `${tag}: Sonnet vs provisional gold comparison (agreement %, disagreement list)`,
        'needs the model; fake mode only checks the engine against its own recorded result',
      );

    // (g0) report narrative and care plan draft, on the confirmed readings and this classification
    await reportSectionsStage(tag, { profileId, reportId, owner, redact: false });
    await carePlanDraftStage(tag, { profileId, reportId, owner, redact: false, classification: d });

    // (g) side effects
    await Bun.sleep(600); // audit rows are written after the response
    const mine = await ai`
      SELECT kind::text AS kind, purpose, model_id, prompt_version, status::text AS status,
             input_tokens, output_tokens, pages, cost_usd::float AS cost, document_id, profile_id
      FROM ai_usage WHERE profile_id = ${profileId}::uuid OR document_id = ${reportId}::uuid`;
    const domainUsage = mine.filter((u) => u.purpose === 'rro_domain_assessment');
    if (usedModel) {
      check(
        `${tag}: metering: exactly one rro_domain_assessment model row, tokens > 0, cost > 0, model and prompt version match the response`,
        domainUsage.length === 1 &&
          domainUsage[0]?.kind === 'model' &&
          domainUsage[0]?.status === 'ok' &&
          domainUsage[0]?.input_tokens > 0 &&
          domainUsage[0]?.output_tokens > 0 &&
          domainUsage[0]?.cost > 0 &&
          domainUsage[0]?.model_id === d.modelId &&
          domainUsage[0]?.prompt_version === d.promptVersion,
        domainUsage,
      );
    } else {
      check(
        `${tag}: metering: the engine run meters no model usage`,
        domainUsage.length === 0,
        domainUsage,
      );
      if (REAL && callsModel) skip(`${tag}: model metering row`, 'the model did not answer');
      if (!REAL)
        skip(
          `${tag}: model metering row with tokens > 0 and cost > 0 for the assessment`,
          'no model runs in fake mode',
        );
    }
    const extractUsage = mine.filter((u) => u.purpose === 'report_extraction');
    const ocrUsage = mine.filter((u) => u.kind === 'textract');
    if (variant === 'scan') {
      const pagesBilled = ocrUsage
        .filter((u) => u.status === 'ok')
        .reduce((s, u) => s + u.pages, 0);
      check(
        `${tag}: metering: textract row(s), ${docRow?.page_count} page(s), cost ${TEXTRACT_TABLES_USD_PER_PAGE} per page`,
        pagesBilled === docRow?.page_count &&
          ocrUsage.every(
            (u) =>
              u.purpose === 'report_ocr' &&
              Math.abs(u.cost - u.pages * TEXTRACT_TABLES_USD_PER_PAGE) < 1e-6,
          ),
        ocrUsage,
      );
      if ((sum.pagesFallback ?? 0) > 0 || (sum.byMethod?.model ?? 0) > 0) {
        check(
          `${tag}: metering: extraction model row(s) with tokens > 0 and cost > 0 (${sum.pagesFallback} fallback page(s))`,
          extractUsage.length >= 1 &&
            extractUsage.every(
              (u) =>
                u.kind === 'model' &&
                u.status === 'ok' &&
                u.input_tokens > 0 &&
                u.output_tokens > 0 &&
                u.cost > 0 &&
                u.model_id === process.env.BEDROCK_MODEL_ID_EXTRACTION,
            ),
          extractUsage,
        );
      } else {
        check(
          `${tag}: no page went to the model, so no extraction metering row`,
          extractUsage.length === 0,
          extractUsage,
        );
      }
    } else {
      check(
        `${tag}: metering: a text-layer read sends nothing to OCR and no page to the model`,
        ocrUsage.length === 0 && extractUsage.length === 0,
        { ocrUsage, extractUsage },
      );
    }

    const phi =
      await ai`SELECT action, actor_id, status_code, success FROM phi_access_log WHERE profile_id = ${profileId}::uuid`;
    const count = (action: string, actor: string, ok = true) =>
      phi.filter((p) => p.action === action && p.actor_id === actor && p.success === ok).length;
    check(
      `${tag}: phi_access_log: declare, complete, extract by the owner; ${confirmed.length} confirms by the provider; 2 domain classifications; benchmark and reading reads`,
      count('reports.declare', owner.credentialId) === 1 &&
        count('reports.complete', owner.credentialId) === 1 &&
        count('readings.extract', owner.credentialId) === 1 &&
        count('readings.confirm', provider.credentialId) === confirmed.length &&
        count('rro.domain_classification', owner.credentialId) === 2 &&
        count('readings.benchmarks', owner.credentialId) >= 2 &&
        count('readings.report', owner.credentialId) >= 1,
      phi.reduce<Record<string, number>>((m, p) => {
        const k = `${p.action}/${p.success}`;
        m[k] = (m[k] ?? 0) + 1;
        return m;
      }, {}),
    );
    const classRows =
      await ai`SELECT id FROM rro_classifications WHERE profile_id = ${profileId}::uuid`;
    check(
      `${tag}: two rro_classifications rows (refusal before confirmation, assessment after)`,
      classRows.length === 2,
      classRows.length,
    );

    // user-provider: only the suggestion moved
    const [rs] = await core`SELECT * FROM rro_state WHERE profile_id = ${profileId}::uuid`;
    check(
      `${tag}: rro_state: stage unchanged (${rs?.current_state}); suggestion ${fmt(rs?.suggested_state)} by ${fmt(rs?.suggested_by)} matches the response`,
      rs?.current_state === 'intake' &&
        (d.suggested_state === null
          ? true
          : d.suggestionDelivered === true
            ? rs?.suggested_state === d.suggested_state &&
              rs?.suggested_by === (d.provider === 'bedrock' ? 'ai_classifier' : 'rules') &&
              rs?.suggested_classification_id === d.id
            : true),
      { rs, delivered: d.suggestionDelivered },
    );
    const snapNow = await stateSnapshot([profileId]);
    const snapThen = snapshots.get(profileId);
    check(
      `${tag}: no rro_transition written by the pipeline, none from ai_classifier; domain states untouched`,
      Bun.deepEquals(snapNow.transitions, snapThen?.transitions) &&
        snapNow.transitions.every((t) => t.source !== 'ai_classifier') &&
        Bun.deepEquals(snapNow.rro_state, snapThen?.rro_state) &&
        Bun.deepEquals(snapNow.rro_domain_state, snapThen?.rro_domain_state),
      { before: snapThen?.transitions, after: snapNow.transitions },
    );

    // negative matrix on the report and the profile
    const neg = async (
      label: string,
      token: string | null,
      m: string,
      p: string,
      want: number[],
    ) => {
      const r = await http(AI, m, p, token);
      check(`${tag}: ${label} -> ${want.join('/')}`, want.includes(r.status), r.status);
    };
    await neg('no token on the report', null, 'GET', `/reports/${reportId}`, [401]);
    await neg('no token on the readings', null, 'GET', `/reports/${reportId}/readings`, [401]);
    await neg(
      'no token on the classification',
      null,
      'POST',
      `/profiles/${profileId}/rro/domain-classification`,
      [401],
    );
    await neg('other account on the report', stranger.token, 'GET', `/reports/${reportId}`, [404]);
    await neg(
      'other account on the readings',
      stranger.token,
      'GET',
      `/reports/${reportId}/readings`,
      [404],
    );
    await neg(
      'other account on the benchmarks',
      stranger.token,
      'GET',
      `/profiles/${profileId}/benchmarks`,
      [404],
    );
    await neg(
      'other account on the classification',
      stranger.token,
      'POST',
      `/profiles/${profileId}/rro/domain-classification`,
      [404],
    );
    await neg(
      'other account extracting',
      stranger.token,
      'POST',
      `/reports/${reportId}/extract`,
      [404],
    );
    if (correct[0])
      await neg(
        'other account confirming a reading',
        stranger.token,
        'POST',
        `/readings/${correct[0].id}/confirm`,
        [403, 404],
      );
    const after =
      await ai`SELECT count(*)::int AS n FROM rro_classifications WHERE profile_id = ${profileId}::uuid`;
    check(`${tag}: the refused calls stored nothing`, (after[0] as Json).n === 2, after);
  }

  // ── private-doc-1: the owner's own report (see the helpers at the top of this file) ──────────
  // Same route flow as runVariant, but the gold is parsed at runtime from the gitignored folder, so
  // nothing about the report is in this file. Reading-quality checks here fail honestly; the other
  // documents' checks are counted separately (privateStats) so the two never blur.

  const normName = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
  const normUnit = (s: string | null | undefined) =>
    (s ?? '').toLowerCase().replace(/[µμ]/g, 'u').replace(/\s+/g, '');
  const normRange = (s: string | null | undefined) => (s ?? '').toLowerCase().replace(/[\s,]/g, '');

  /** The scan variant of a multi-page report: one PDF made from the page JPEGs, no text layer. */
  async function buildPrivateScanPdf(jpgs: string[]): Promise<Uint8Array> {
    const pdf = await PDFDocument.create();
    for (const f of jpgs) {
      const img = await pdf.embedJpg(new Uint8Array(readFileSync(f)));
      const w = (img.width * 72) / 200; // the scans are 200 dpi
      const h = (img.height * 72) / 200;
      const page = pdf.addPage([w, h]);
      page.drawImage(img, { x: 0, y: 0, width: w, height: h });
    }
    return pdf.save();
  }

  async function runPrivate(variant: 'pdf' | 'scan', owner: Account, doc: PrivateDoc) {
    const tag = `${PRIVATE_DOC}/${variant}`;
    console.log(`\n[ ${tag} ]`);
    const gold = doc.gold;
    const pageCount = Math.max(...gold.map((g) => g.page));
    let bytes: Uint8Array = new Uint8Array(readFileSync(doc.pdf));
    if (variant === 'scan') {
      check(
        `${tag}: one scan JPEG per gold page (${pageCount})`,
        doc.jpgs.length === pageCount,
        doc.jpgs.length,
      );
      bytes = await buildPrivateScanPdf(doc.jpgs);
      const built = await PDFDocument.load(bytes);
      check(
        `${tag}: the page JPEGs are assembled into one image-only PDF (${pageCount} pages, under 10 MB per page) so each page goes through Textract`,
        built.getPageCount() === pageCount && bytes.byteLength < 10 * 1024 * 1024 * pageCount,
        { pages: built.getPageCount(), bytes: bytes.byteLength },
      );
      if (!REAL) {
        skip(
          `${tag}: upload + Textract read + model extraction fallback of the scan`,
          'the fake OCR returns fixed text and cannot read a JPEG; needs REPORT_OCR_PROVIDER=textract',
        );
        skip(
          `${tag}: readings/tiers/domain gold for the scan variant`,
          'depends on the Textract read',
        );
        return;
      }
    }
    const fileName = `${PRIVATE_DOC}.pdf`;
    const profileId = await makeProfile(owner, tag.replace('/', '-'));
    snapshots.set(profileId, await stateSnapshot([profileId]));

    await guardCost(`${tag} upload`);
    const dec = await declare(
      owner.token,
      profileId,
      fileName,
      'application/pdf',
      bytes.byteLength,
      `${tag} ${RUN}`,
    );
    check(`${tag}: report declared -> 201`, dec.status === 201 || dec.status === 200, dec.status);
    const reportId = dec.body?.data?.report?.id as string;
    reportIds.push(reportId);
    const put = await putBytes(dec.body.data.upload, bytes);
    check(`${tag}: bytes PUT to the presigned LocalStack URL`, put.ok, put.status);
    const done = await http(AI, 'POST', `/reports/${reportId}/complete`, owner.token);
    check(`${tag}: complete -> 2xx`, done.status >= 200 && done.status < 300, done.status);

    const rep = await waitSettled(reportId, owner.token, REAL ? 240_000 : 60_000);
    check(`${tag}: reader finished: processing_status read`, rep?.processing_status === 'read', {
      status: rep?.processing_status,
      error: rep?.processing_error,
    });
    const wantMethod = variant === 'pdf' ? 'text_layer' : 'ocr';
    check(`${tag}: read_method ${wantMethod}`, rep?.read_method === wantMethod, rep?.read_method);
    const [docRow] = await ai`SELECT * FROM documents WHERE id = ${reportId}::uuid`;
    check(
      `${tag}: documents row: profile, mime, size, status, page_count ${pageCount}`,
      docRow?.profile_id === profileId &&
        docRow?.mime_type === 'application/pdf' &&
        Number(docRow?.file_size) === bytes.byteLength &&
        docRow?.processing_status === 'read' &&
        docRow?.page_count === pageCount,
      { page_count: docRow?.page_count, status: docRow?.processing_status },
    );
    const pages =
      await ai`SELECT page_number, method, ocr_confidence, length(text)::int AS len FROM report_pages WHERE document_id = ${reportId}::uuid`;
    check(
      `${tag}: ${pageCount} report_pages rows, method ${wantMethod}, non-empty text`,
      pages.length === pageCount && pages.every((p) => p.method === wantMethod && p.len > 40),
      pages.map((p) => ({ n: p.page_number, m: p.method, len: p.len })),
    );
    if (variant === 'scan')
      check(
        `${tag}: every page came from Textract (confidence recorded)`,
        pages.every((p) => Number(p.ocr_confidence) > 50),
        pages.map((p) => p.ocr_confidence),
      );

    // extraction: parser first, model for pages it cannot read. Only counts are printed.
    await guardCost(`${tag} extraction`);
    const ext = await http(AI, 'POST', `/reports/${reportId}/extract`, owner.token);
    const sum = ext.body?.data ?? {};
    console.log(
      `  extraction: HTTP ${ext.status}, parser ${sum.byMethod?.parser ?? '?'}, model ${sum.byMethod?.model ?? '?'}, pagesFallback ${sum.pagesFallback ?? '?'}, unmapped ${(sum.unmapped ?? []).length}, unreadable ${(sum.unreadable ?? []).length}`,
    );
    if (ext.status !== 202)
      console.log(
        `  extract error: ${JSON.stringify(ext.body?.error ?? ext.body?.message ?? null).slice(0, 300)}`,
      );
    check(`${tag}: extract -> 202`, ext.status === 202, ext.status);
    if (variant === 'pdf')
      check(
        `${tag}: the text layer is parsed by rules, no page goes to the model`,
        sum.pagesFallback === 0 && sum.byMethod?.model === 0,
        { pagesFallback: sum.pagesFallback, model: sum.byMethod?.model },
      );
    await extractionMetering(tag, {
      reportId,
      profileId,
      variant,
      sum,
      pageRows: pages.length,
      redact: true,
    });
    await guardCost(`${tag} readings`);

    const list = await http(AI, 'GET', `/reports/${reportId}/readings`, owner.token);
    const got: Json[] = list.body?.data ?? [];
    check(`${tag}: GET readings -> 200`, list.status === 200, list.status);

    // (c) every gold reading: value + unit exact, printed name kept, mapped?, printed range
    const used = new Set<string>();
    const free = (g: Json) => !used.has(g.id);
    interface Match {
      g: PrivateGoldReading;
      r: Json | null;
      exact: boolean;
      nameKept: boolean;
      mapped: boolean;
      rangeOk: boolean;
      rangeTextOk: boolean;
    }
    const matches: Match[] = [];
    for (const g of gold) {
      const nameEq = (r: Json) => normName(r.printed_name) === normName(g.name);
      const valEq = (r: Json) => Number(r.value) === g.value;
      const unitEq = (r: Json) => normUnit(r.unit) === normUnit(g.unit);
      const r =
        got.find((x) => free(x) && nameEq(x) && valEq(x) && unitEq(x)) ??
        got.find((x) => free(x) && valEq(x) && unitEq(x)) ??
        got.find((x) => free(x) && nameEq(x)) ??
        null;
      if (r) used.add(r.id);
      const exact = r !== null && valEq(r) && unitEq(r);
      const pr = parsePrintedRange(g.rangeText);
      const lo =
        r?.lab_range?.low === null || r?.lab_range?.low === undefined
          ? null
          : Number(r.lab_range.low);
      const hi =
        r?.lab_range?.high === null || r?.lab_range?.high === undefined
          ? null
          : Number(r.lab_range.high);
      const rangeOk =
        r !== null &&
        pr !== null &&
        hi === pr.high &&
        (pr.lowerOpen ? lo === null || lo === pr.low : lo === pr.low);
      matches.push({
        g,
        r,
        exact,
        nameKept: r !== null && nameEq(r),
        mapped: r !== null && Boolean(r.marker_code),
        rangeOk,
        rangeTextOk: r !== null && normRange(r.lab_range?.text) === normRange(g.rangeText),
      });
    }
    const extras = got.filter(free);
    for (const m of matches) {
      const ok = m.exact && m.nameKept;
      check(
        `${tag}: reading "${m.g.name}": value + unit exact, printed name kept`,
        ok,
        m.r
          ? {
              expected: { value: m.g.value, unit: m.g.unit },
              got: { name: m.r.printed_name, value: Number(m.r.value), unit: m.r.unit },
            }
          : 'not extracted',
      );
      check(
        `${tag}: reading "${m.g.name}": printed range ${JSON.stringify(m.g.rangeText)} kept as bounds`,
        m.rangeOk,
        m.r ? { got: m.r.lab_range } : 'not extracted',
      );
      check(
        `${tag}: reading "${m.g.name}": mapped to a dictionary marker, or unmapped with the printed name kept (no invented marker)`,
        m.r !== null && (m.mapped || m.nameKept),
        m.r ? { marker: m.r.marker_code, name: m.r.printed_name } : 'not extracted',
      );
    }
    check(
      `${tag}: zero invented readings`,
      extras.length === 0,
      extras.map(
        (x) => `${x.marker_code ?? 'UNMAPPED'} "${x.printed_name}" = ${x.value} ${x.unit}`,
      ),
    );
    check(
      `${tag}: reading count equals gold (${gold.length})`,
      got.length === gold.length,
      got.length,
    );
    check(
      `${tag}: every reading is proposed and provisional before the clinician acts`,
      got.length > 0 && got.every((g) => g.status === 'proposed' && g.provisional === true),
      got.map((g) => g.status),
    );

    const exactN = matches.filter((m) => m.exact).length;
    const mappedN = matches.filter((m) => m.mapped).length;
    Object.assign(privateStats, {
      ran: true,
      gold: gold.length,
      exact: exactN,
      nameKept: matches.filter((m) => m.nameKept).length,
      mapped: mappedN,
      rangeOk: matches.filter((m) => m.rangeOk).length,
      rangeTextOk: matches.filter((m) => m.rangeTextOk).length,
      extra: extras.length,
      pagesFallback: sum.pagesFallback ?? 0,
      unmappedNames: matches.filter((m) => !m.mapped).map((m) => m.g.name),
      notExactNames: matches.filter((m) => !m.exact).map((m) => m.g.name),
      badRangeNames: matches.filter((m) => !m.rangeOk).map((m) => `${m.g.name} [${m.g.rangeText}]`),
    });
    readingRows.push({
      doc: PRIVATE_DOC,
      variant,
      method: wantMethod,
      expected: gold.length,
      correct: exactN,
      missing: matches.filter((m) => !m.exact).map((m) => m.g.name),
      extra: extras.map((x) => `"${x.printed_name}"`),
      wrong: [],
      fallbackPages: sum.pagesFallback ?? 0,
    });

    // unconfirmed readings never feed the assessment
    const pre = await http(
      AI,
      'POST',
      `/profiles/${profileId}/rro/domain-classification`,
      owner.token,
    );
    check(`${tag}: classification before confirmation -> 200`, pre.status === 200, pre.status);
    check(
      `${tag}: proposed readings are no evidence: refused insufficient_data, every domain insufficient`,
      pre.body?.data?.refused_reason === 'insufficient_data' &&
        Object.values<Json>(pre.body.data.classification.domains).every(
          (d) => d.status === 'insufficient_data' && d.basis.length === 0,
        ),
      pre.body?.data?.refused_reason,
    );

    // (d) the provider confirms what can be confirmed: exact value + unit and a dictionary marker
    const confirmable = matches.filter((m) => m.exact && m.mapped && m.r);
    const confirmedIds = new Map<string, Match>();
    let confirmFailures = 0;
    for (const m of confirmable) {
      const c = await http(AI, 'POST', `/readings/${m.r?.id}/confirm`, providerToken);
      if (c.status === 200 && c.body?.data?.status === 'confirmed')
        confirmedIds.set(m.r?.id as string, m);
      else confirmFailures++;
    }
    check(
      `${tag}: provider confirms ${confirmable.length} mapped, exact readings -> 200 confirmed`,
      confirmFailures === 0 && confirmable.length > 0,
      { confirmable: confirmable.length, failures: confirmFailures },
    );
    if (confirmable[0]) {
      const oc = await http(AI, 'POST', `/readings/${confirmable[0].r?.id}/confirm`, owner.token);
      check(
        `${tag}: the owner cannot decide on a reading (403/409)`,
        [403, 409].includes(oc.status),
        oc.status,
      );
    }
    const dbConfirmed =
      await ai`SELECT id FROM biomarker_readings WHERE document_id = ${reportId}::uuid AND status = 'confirmed'`;
    check(
      `${tag}: DB agrees: ${confirmedIds.size} confirmed rows, the same ids`,
      dbConfirmed.length === confirmedIds.size &&
        dbConfirmed.every((d) => confirmedIds.has(d.id as string)),
      dbConfirmed.length,
    );

    // (e) tiers: asserted only where the gold states them; the rest is informational
    const bm = await http(AI, 'GET', `/profiles/${profileId}/benchmarks`, owner.token);
    check(`${tag}: GET benchmarks -> 200`, bm.status === 200, bm.status);
    const markers: Json[] = (bm.body?.data?.panels ?? []).flatMap((p: Json) => p.markers);
    const tr: TierRow = { doc: PRIVATE_DOC, variant, total: 0, ok: 0, bad: [] };
    const tierCounts: Record<string, number> = {};
    for (const m of confirmedIds.values()) {
      const t = markers.find((x) => x.marker_code === m.r?.marker_code)?.benchmark?.tier ?? 'null';
      tierCounts[t] = (tierCounts[t] ?? 0) + 1;
    }
    console.log(
      `  tiers of the ${confirmedIds.size} confirmed readings (informational): ${JSON.stringify(tierCounts)}`,
    );
    for (const m of matches) {
      const want = privateExpectedTier(m.g.name);
      if (want === null) continue;
      const confirmedHere = m.r !== null && confirmedIds.has(m.r.id);
      const got1 = confirmedHere
        ? (markers.find((x) => x.marker_code === m.r?.marker_code)?.benchmark?.tier ?? null)
        : 'not confirmed';
      tr.total++;
      const ok = got1 === want;
      if (ok) tr.ok++;
      else tr.bad.push(`${m.g.name}: gold ${want} got ${fmt(got1)}`);
      check(`${tag}: tier ${m.g.name} -> ${want}`, ok, { gold: want, got: got1 });
    }
    tierRows.push(tr);

    // (f) domain classification. Fake mode always runs (free) so the engine is judged on whatever
    // was confirmed; real mode spends only when the evidence is complete.
    const allExact = exactN === gold.length && extras.length === 0;
    if (REAL && !allExact) {
      check(
        `${tag}: domain assessment NOT run — the confirmed evidence differs from gold (no money is spent on wrong evidence)`,
        false,
        { notExact: privateStats.notExactNames, extra: extras.length },
      );
      domainRows.push({
        doc: PRIVATE_DOC,
        variant,
        provider: 'not run',
        pinsTotal: 0,
        pinsOk: 0,
        overall: 'not run',
        bad: ['readings differ from gold'],
      });
      return;
    }
    await guardCost(`${tag} domain assessment`);
    const cl = await http(
      AI,
      'POST',
      `/profiles/${profileId}/rro/domain-classification`,
      owner.token,
    );
    check(`${tag}: domain classification -> 200`, cl.status === 200, cl.status);
    const d = cl.body?.data;
    const cls = d?.classification;
    const dr: DomainRow = {
      doc: PRIVATE_DOC,
      variant,
      provider: d?.provider ?? '?',
      pinsTotal: 0,
      pinsOk: 0,
      overall: fmt(cls?.overall?.state),
      bad: [],
    };
    if (!cls) {
      dr.bad.push('no classification returned');
      domainRows.push(dr);
      return;
    }
    if (!REAL)
      check(
        `${tag}: engine answered as itself: provider rules, modelId null, no fallback`,
        d.provider === 'rules' && d.modelId === null && d.fallbackFrom === undefined,
        { provider: d.provider, modelId: d.modelId },
      );
    else
      check(
        `${tag}: Sonnet answered: provider bedrock, no fallback`,
        d.provider === 'bedrock' && d.fallbackFrom === undefined,
        { provider: d.provider, fallbackFrom: d.fallbackFrom, fallbackReason: d.fallbackReason },
      );
    const pin = (what: string, ok: boolean, detail: unknown, badText: string) => {
      dr.pinsTotal++;
      if (ok) dr.pinsOk++;
      else dr.bad.push(badText);
      check(`${tag}: PINNED ${what}`, ok, detail);
    };
    const liver = cls.domains?.liver;
    pin(
      'liver score 3, status reverse',
      liver?.score === 3 && liver?.status === 'reverse',
      { got: liver && { score: liver.score, status: liver.status } },
      `liver: got ${fmt(liver?.score)}/${liver?.status}, pinned 3/reverse`,
    );
    const enzymeIds = new Set(
      [...confirmedIds.values()]
        .filter((m) => isLiverEnzyme(m.g.name))
        .map((m) => m.r?.id as string),
    );
    const cited = new Set<string>();
    for (const b of liver?.basis ?? []) {
      for (const id of b.sourceIds ?? []) if (enzymeIds.has(id)) cited.add(id);
    }
    pin(
      'liver basis cites at least two of ALT / AST / GGT',
      cited.size >= 2,
      { cited: cited.size, enzymesConfirmed: enzymeIds.size },
      `liver basis cites ${cited.size} of ALT/AST/GGT`,
    );
    pin(
      'overall state reverse',
      cls.overall?.state === 'reverse',
      { got: cls.overall },
      `overall: got ${fmt(cls.overall?.state)}, pinned reverse`,
    );
    const others = Object.entries<Json>(cls.domains).filter(([k]) => k !== 'liver');
    const notInsufficient = others
      .filter(([, v]) => v.status !== 'insufficient_data')
      .map(([k]) => k);
    pin(
      'every other domain is insufficient_data from this document alone (no intake attached)',
      others.length === 7 && notInsufficient.length === 0,
      { notInsufficient },
      `other domains with data: ${notInsufficient.join(',') || '(domain count wrong)'}`,
    );
    // Not pinned by the gold: recorded, never failed.
    console.log(
      `  (record) reviewRequired ${fmt(cls.reviewRequired)}; domains with a score: ${
        Object.entries<Json>(cls.domains)
          .filter(([, v]) => v.score !== null)
          .map(([k, v]) => `${k}=${v.score}`)
          .join(', ') || 'none'
      }`,
    );
    domainRows.push(dr);

    // report narrative and care plan draft (counts only: redact)
    await reportSectionsStage(tag, { profileId, reportId, owner, redact: true });
    await carePlanDraftStage(tag, {
      profileId,
      reportId,
      owner,
      redact: true,
      classification: d,
    });

    // side effects that matter for a private upload
    await Bun.sleep(600);
    const usage =
      await ai`SELECT purpose FROM ai_usage WHERE profile_id = ${profileId}::uuid OR document_id = ${reportId}::uuid`;
    if (!REAL) check(`${tag}: fake mode metered nothing`, usage.length === 0, usage.length);
    const [rs] =
      await core`SELECT current_state FROM rro_state WHERE profile_id = ${profileId}::uuid`;
    const snapNow = await stateSnapshot([profileId]);
    const snapThen = snapshots.get(profileId);
    check(
      `${tag}: rro_state stage unchanged; no transition written; domain states untouched`,
      rs?.current_state === 'intake' &&
        Bun.deepEquals(snapNow.transitions, snapThen?.transitions) &&
        Bun.deepEquals(snapNow.rro_domain_state, snapThen?.rro_domain_state),
    );
    for (const [label, token, m, p] of [
      ['no token on the readings', null, 'GET', `/reports/${reportId}/readings`],
      ['other account on the report', stranger.token, 'GET', `/reports/${reportId}`],
      ['other account on the readings', stranger.token, 'GET', `/reports/${reportId}/readings`],
      [
        'other account on the benchmarks',
        stranger.token,
        'GET',
        `/profiles/${profileId}/benchmarks`,
      ],
    ] as const) {
      const r = await http(AI, m, p, token);
      check(`${tag}: ${label} -> 401/404`, [401, 404].includes(r.status), r.status);
    }
  }

  // ── Run ─────────────────────────────────────────────────────────────────────────────────────

  for (const n of docs) {
    const owner = owners.get(n) as Account;
    await runVariant(n, 'pdf', owner);
    await runVariant(n, 'scan', owner);
  }
  if (privateWanted) {
    if (!privateDiscovered) {
      console.log(`\n[ ${PRIVATE_DOC} ]`);
      skip(
        `${PRIVATE_DOC} absent`,
        'test/fixtures/private/ has no PDF with its gold (CI or another machine)',
      );
    } else {
      const p0 = passed;
      const f0 = failed;
      const doc = privateDiscovered;
      const owner = privateOwner as Account;
      if (doc.declaredTotal !== null)
        check(
          `${PRIVATE_DOC}: gold parsed from its markdown tables: ${doc.gold.length} readings, as declared`,
          doc.gold.length === doc.declaredTotal,
          { parsed: doc.gold.length, declared: doc.declaredTotal },
        );
      await runPrivate('pdf', owner, doc);
      await runPrivate('scan', owner, doc);
      privateStats.passed = passed - p0;
      privateStats.failed = failed - f0;
    }
  }

  // ── Negative cases that need no document ─────────────────────────────────────────────────────

  console.log('\n[ negative cases: bad uploads ]');
  const firstOwner = (owners.get(docs[0] as string) ?? privateOwner) as Account;
  const negProfile = profileIds[0] as string;
  let r = await declare(null, negProfile, 'x.pdf', 'application/pdf', 100, 'no token');
  check('declare without a token -> 401', r.status === 401, r.status);
  r = await declare(firstOwner.token, negProfile, 'empty.pdf', 'application/pdf', 0, 'empty');
  check('an empty file (size 0) is refused at declaration -> 400', r.status === 400, r);
  r = await declare(firstOwner.token, negProfile, 'page.html', 'text/html', 100, 'html');
  check('an HTML page is refused -> 400', r.status === 400, r);
  r = await declare(
    firstOwner.token,
    negProfile,
    'run.exe',
    'application/x-msdownload',
    100,
    'exe',
  );
  check('an executable is refused -> 400', r.status === 400, r);
  r = await declare(stranger.token, negProfile, 'x.pdf', 'application/pdf', 100, 'foreign profile');
  check("declaring on another account's profile -> 404", r.status === 404, r.status);
  const junk = new TextEncoder().encode('This is not a PDF at all. '.repeat(4)).slice(0, 100);
  const bad = await declare(
    firstOwner.token,
    negProfile,
    'broken.pdf',
    'application/pdf',
    junk.byteLength,
    `corrupt ${RUN}`,
  );
  check(
    'a corrupt file with a PDF name and type is accepted for upload -> 201',
    bad.status === 201,
    bad,
  );
  const badId = bad.body?.data?.report?.id as string;
  reportIds.push(badId);
  await putBytes(bad.body.data.upload, junk);
  await http(AI, 'POST', `/reports/${badId}/complete`, firstOwner.token);
  const badRep = await waitSettled(badId, firstOwner.token, 60_000);
  check(
    'the corrupt file is rejected by the reader: processing_status failed with a reason, no pages',
    badRep?.processing_status === 'failed' && Boolean(badRep?.processing_error),
    badRep,
  );
  check(
    '  no report_pages and no readings were stored for it',
    (await ai`SELECT count(*)::int AS n FROM report_pages WHERE document_id = ${badId}::uuid`)[0]
      ?.n === 0 &&
      (
        await ai`SELECT count(*)::int AS n FROM biomarker_readings WHERE document_id = ${badId}::uuid`
      )[0]?.n === 0,
  );
  r = await http(AI, 'POST', `/reports/${badId}/extract`, firstOwner.token);
  check('  extracting a failed report -> 409 REPORT_STATE', r.status === 409, r);

  // ── Invariants over the whole run ──────────────────────────────────────────────────────────

  console.log('\n[ invariants after every call ]');
  let untouched = true;
  for (const [id, before] of snapshots) {
    const now = await stateSnapshot([id]);
    if (!Bun.deepEquals(now, before)) untouched = false;
  }
  check(
    `rro_state (stage, goal, review flag), rro_domain_state and rro_transition of all ${snapshots.size} profiles are exactly as created, after every call`,
    untouched,
  );
  const aiSource =
    await core`SELECT count(*)::int AS n FROM rro_transition WHERE profile_id = ANY(${profileIds}::uuid[]) AND source = 'ai_classifier'`;
  check('no ai_classifier transition for any profile of this run', (aiSource[0] as Json).n === 0);

  const cost = await runCost();
  const total = cost.reduce((s, c) => s + c.cost, 0);
  if (!REAL) {
    check(
      'fake mode metered nothing: no model row, no textract row, total cost $0',
      cost.length === 0 && total === 0,
      cost,
    );
  }
  // The ceiling counts every purpose: the cost query has no purpose filter, so the two new paid
  // purposes are in it. Proven against a direct sum, per purpose, of this run's own rows.
  for (const purpose of ['report_sections', 'care_plan_draft'] as const) {
    const direct = (
      await ai`SELECT coalesce(sum(cost_usd), 0)::float AS c, count(*)::int AS n FROM ai_usage
               WHERE purpose = ${purpose} AND (profile_id = ANY(${profileIds}::uuid[]) OR document_id = ANY(${reportIds}::uuid[]))`
    )[0] as Json;
    const counted = cost.filter((c) => c.purpose === purpose);
    check(
      `ceiling accounting counts ${purpose}: ${direct.n} row(s), $${direct.c.toFixed(4)} direct = ${counted.reduce((a, c) => a + c.n, 0)} row(s), $${counted.reduce((a, c) => a + c.cost, 0).toFixed(4)} in the ceiling sum${REAL ? '' : ' (fake: both zero)'}`,
      Math.abs(direct.c - counted.reduce((a, c) => a + c.cost, 0)) < 1e-9 &&
        direct.n === counted.reduce((a, c) => a + c.n, 0),
      { direct, counted },
    );
  }
  check(
    `cost of this run $${total.toFixed(4)} is within the ceiling $${CEILING.toFixed(2)}`,
    total <= CEILING,
    total,
  );
  if (REAL) {
    check(
      'no unpriced model row (every model call has a known price)',
      cost.every((c) => c.unpriced === 0),
      cost,
    );
    const unmatched = cost.filter((c) => c.status !== 'ok');
    check('no failed or timed-out metered call', unmatched.length === 0, unmatched);
  }
} catch (e) {
  failed++;
  if (e instanceof CostCeilingError) console.log(`\n\x1b[31mABORTED: ${e.message}\x1b[0m`);
  else console.log(`\n\x1b[31mABORTED by an exception: ${(e as Error).stack ?? e}\x1b[0m`);
} finally {
  // ── Cleanup of this run's own rows (usage rows stay: they are the cost evidence) ───────────
  rmSync(tmp, { recursive: true, force: true });
  const pids = profileIds.filter(Boolean);
  try {
    if (pids.length) {
      await ai`DELETE FROM rro_classifications WHERE profile_id = ANY(${pids}::uuid[])`;
      await ai`DELETE FROM biomarker_readings WHERE profile_id = ANY(${pids}::uuid[]) AND supersedes_id IS NOT NULL`;
      await ai`DELETE FROM biomarker_readings WHERE profile_id = ANY(${pids}::uuid[])`;
    }
    if (reportIds.length) {
      await ai`DELETE FROM report_sections WHERE document_id = ANY(${reportIds}::uuid[])`;
      await ai`DELETE FROM report_pages WHERE document_id = ANY(${reportIds}::uuid[])`;
      await ai`DELETE FROM documents WHERE id = ANY(${reportIds}::uuid[])`;
    }
  } catch (e) {
    console.log(`cleanup problem: ${e}`);
  }
}

// ── Reports ──────────────────────────────────────────────────────────────────────────────────

const pad = (s: unknown, n: number) => String(s).padEnd(n);
console.log('\n══ Readings against gold ══');
console.log(
  `${pad('document', 22)}${pad('variant', 8)}${pad('read', 12)}${pad('correct', 10)}${pad('model pages', 12)}missing / extra / wrong`,
);
for (const r of readingRows)
  console.log(
    `${pad(r.doc, 22)}${pad(r.variant, 8)}${pad(r.method, 12)}${pad(`${r.correct}/${r.expected}`, 10)}${pad(r.fallbackPages, 12)}${r.missing.join(',') || '-'} / ${r.extra.length} / ${r.wrong.length}`,
  );
console.log('\n══ Benchmark tiers against gold ══');
console.log(`${pad('document', 22)}${pad('variant', 8)}${pad('tiers ok', 10)}detail`);
for (const r of tierRows)
  console.log(
    `${pad(r.doc, 22)}${pad(r.variant, 8)}${pad(`${r.ok}/${r.total}`, 10)}${r.bad.join('; ') || '-'}`,
  );
console.log('\n══ Domain classification against pinned gold ══');
console.log(
  `${pad('document', 22)}${pad('variant', 8)}${pad('provider', 10)}${pad('pins ok', 10)}${pad('overall', 10)}detail`,
);
for (const r of domainRows)
  console.log(
    `${pad(r.doc, 22)}${pad(r.variant, 8)}${pad(r.provider, 10)}${pad(`${r.pinsOk}/${r.pinsTotal}`, 10)}${pad(r.overall, 10)}${r.bad.join('; ') || '-'}`,
  );

if (REAL) {
  console.log('\n══ Sonnet vs PROVISIONAL engine gold (comparison only; never fails the suite) ══');
  console.log(
    'No clinically signed-off gold exists for domains the framework does not pin (gap G47).',
  );
  const pct = (a: number, b: number) =>
    b === 0 ? 'n/a' : `${((100 * a) / b).toFixed(0)}% (${a}/${b})`;
  console.log(`agreement overall: ${pct(provisionalAgreed, provisionalCompared)}`);
  for (const [dom, s] of [...perDomain.entries()].sort())
    console.log(`  ${pad(dom, 22)}${pct(s.agree, s.n)}`);
  if (provisionalDisagreements.length === 0) console.log('no disagreement');
  for (const x of provisionalDisagreements)
    console.log(
      `  DISAGREE ${x.doc}/${x.variant} ${x.where}: engine gold ${fmt(x.gold)}, Sonnet ${fmt(x.got)}\n      Sonnet's stated basis: ${x.basis}`,
    );
}

console.log('\n══ Skipped checks (not run in this mode) ══');
if (skipped.length === 0) console.log('none');
for (const s of skipped) console.log(`  ~ ${s.what}\n      reason: ${s.why}`);

// Cost summary from this run's own ai_usage rows
const finalCost = await runCost().catch(() => []);
console.log('\n══ COST SUMMARY (ai_usage rows of THIS RUN) ══');
let totalUsd = 0;
let textractPages = 0;
let tin = 0;
let tout = 0;
let modelUsd = 0;
let textractUsd = 0;
if (finalCost.length === 0) console.log('no metered calls');
for (const c of finalCost) {
  totalUsd += c.cost;
  console.log(
    `  ${pad(c.kind, 9)}${pad(c.purpose, 24)}${pad(c.status, 8)}calls ${pad(c.n, 4)}${
      c.kind === 'textract'
        ? `pages ${pad(c.pages, 4)}`
        : `in ${pad(c.tin, 7)} out ${pad(c.tout, 7)}`
    } $${c.cost.toFixed(4)}  ${c.model_id}`,
  );
  if (c.kind === 'textract') {
    textractPages += c.pages;
    textractUsd += c.cost;
  } else {
    tin += c.tin;
    tout += c.tout;
    modelUsd += c.cost;
  }
}
console.log(
  `  model: ${tin} input + ${tout} output tokens = $${modelUsd.toFixed(4)}; textract: ${textractPages} pages = $${textractUsd.toFixed(4)}`,
);
console.log(`  TOTAL $${totalUsd.toFixed(4)} (ceiling $${CEILING.toFixed(2)}; estimate:)`);
printEstimate();
console.log(`\nwall time ${((Date.now() - started) / 1000).toFixed(1)} s`);

if (privateWanted && privateDiscovered) {
  const ps = privateStats;
  console.log(`\n══ ${PRIVATE_DOC} (isolated; owner's own report, no values printed) ══`);
  if (!ps.ran) console.log('  did not reach the reading comparison (see the failures above)');
  else {
    console.log(
      `  of ${ps.gold}: exact value+unit ${ps.exact}, printed name kept ${ps.nameKept}, mapped ${ps.mapped}, range bounds ok ${ps.rangeOk}, range text ok ${ps.rangeTextOk}, invented ${ps.extra}, pages sent to the model ${ps.pagesFallback}`,
    );
    console.log(`  not mapped (${ps.unmappedNames.length}): ${ps.unmappedNames.join('; ') || '-'}`);
    console.log(
      `  not exact value+unit (${ps.notExactNames.length}): ${ps.notExactNames.join('; ') || '-'}`,
    );
    console.log(
      `  range bounds wrong (${ps.badRangeNames.length}): ${ps.badRangeNames.join('; ') || '-'}`,
    );
  }
  console.log(`  checks: ${ps.passed} passed, ${ps.failed} failed (counted in the totals below)`);
  console.log(`  other documents: ${passed - ps.passed} passed, ${failed - ps.failed} failed`);
  console.log(`${PRIVATE_DOC}: ${ps.exact}/${ps.gold} exact, ${ps.mapped} mapped`);
}

console.log(
  `\n${passed} passed, ${failed} failed, ${skipped.length} skipped${REAL ? `, ${provisionalDisagreements.length} provisional disagreement(s) counted` : ''} (${MODE} mode)`,
);
await ai.end();
await core.end();
process.exit(failed === 0 ? 0 : 1);
