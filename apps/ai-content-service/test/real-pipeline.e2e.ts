/**
 * Real-pipeline acceptance (P-W11-6), prep/testing/README.md "Real pipeline acceptance".
 *
 * The five ORIGINAL Drlogy lab reports (test/fixtures/real-layouts/*.pdf) go through the whole
 * product path with real login tokens and real routes, and every reading, tier, domain score and
 * overall status is asserted against hand-written gold:
 *
 *   register/login -> profile -> care team (provider lead) -> upload the PDF (text layer) and a
 *   JPEG rasterised from the same page (Textract) -> reader -> parser + model fallback ->
 *   readings == gold -> clinician confirms -> benchmarks == gold tiers -> domain classification
 *   == gold pins -> side-effect rows (usage metering, PHI audit, rro_classifications, documents,
 *   report_pages, user-provider rro_state untouched) -> negative cases.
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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import postgres from 'postgres';
import { TEXTRACT_TABLES_USD_PER_PAGE, modelCostUsd } from '../src/services/usage/pricing.js';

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
const MODEL_ASSESSMENTS_EXPECTED = 8;
const MODEL_ASSESSMENTS_MAX = 10;
const ASSESS_IN = 3900;
const ASSESS_OUT = 1500;
const EXTRACT_PAGES_MAX = 5;
const EXTRACT_IN = 4000;
const EXTRACT_OUT = 1200;
const SAFETY = 2;

export function costEstimate() {
  const assess = modelCostUsd(SONNET_ID, ASSESS_IN, ASSESS_OUT) ?? 0;
  const extract = modelCostUsd(SONNET_ID, EXTRACT_IN, EXTRACT_OUT) ?? 0;
  const textract = DOC_NAMES.length * TEXTRACT_TABLES_USD_PER_PAGE;
  const expected = textract + MODEL_ASSESSMENTS_EXPECTED * assess + EXTRACT_PAGES_MAX * extract;
  const maximum =
    textract + SAFETY * (MODEL_ASSESSMENTS_MAX * assess + EXTRACT_PAGES_MAX * extract);
  return { assess, extract, textract, expected, maximum };
}

function printEstimate() {
  const e = costEstimate();
  const usd = (n: number) => `$${n.toFixed(4)}`;
  console.log('Cost estimate for one real-pipeline run (prices: src/services/usage/pricing.ts)');
  console.log(
    `  Textract    ${DOC_NAMES.length} scans x $${TEXTRACT_TABLES_USD_PER_PAGE}/page            = ${usd(e.textract)}`,
  );
  console.log(
    `  Assessment  ${MODEL_ASSESSMENTS_EXPECTED} calls x (${ASSESS_IN} in x $3/M + ${ASSESS_OUT} out x $15/M) = ${MODEL_ASSESSMENTS_EXPECTED} x ${usd(e.assess)} = ${usd(MODEL_ASSESSMENTS_EXPECTED * e.assess)}`,
  );
  console.log(
    `  Extraction  up to ${EXTRACT_PAGES_MAX} scan pages x (${EXTRACT_IN} in + ${EXTRACT_OUT} out)   = ${EXTRACT_PAGES_MAX} x ${usd(e.extract)} = ${usd(EXTRACT_PAGES_MAX * e.extract)}`,
  );
  console.log(`  EXPECTED total                                    ${usd(e.expected)}`);
  console.log(
    `  MAXIMUM  (${MODEL_ASSESSMENTS_MAX} assessments, tokens x${SAFETY})                 ${usd(e.maximum)}`,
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
if (docs.length === 0) fatal(`PIPELINE_ONLY matched no document: ${ONLY.join(',')}`);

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
    WHERE profile_id = ANY(${profileIds}::uuid[]) OR document_id = ANY(${reportIds}::uuid[])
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
  console.log(`\n[ setup through real routes — ${MODE} mode, ${docs.length} document(s) ]`);
  const owners = new Map<string, Account>();
  for (const n of docs) owners.set(n, await register(`owner-${n.replace('drlogy-', '')}`));
  const stranger = await register('stranger');
  const provider = await register('provider');
  const admin2 = await register('admin2');
  check(
    'accounts registered, tokens come from /auth/login',
    [...owners.values(), stranger, provider, admin2].every((a) => a.token.split('.').length === 3),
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
    if (!REAL && variant === 'pdf')
      skip(
        `${tag}: textract page rows and extraction-model token/cost rows`,
        'text-layer PDF in fake mode: no OCR, no model; covered by the scan variant in real mode',
      );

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

  // ── Run ─────────────────────────────────────────────────────────────────────────────────────

  for (const n of docs) {
    const owner = owners.get(n) as Account;
    await runVariant(n, 'pdf', owner);
    await runVariant(n, 'scan', owner);
  }

  // ── Negative cases that need no document ─────────────────────────────────────────────────────

  console.log('\n[ negative cases: bad uploads ]');
  const firstOwner = owners.get(docs[0] as string) as Account;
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

console.log(
  `\n${passed} passed, ${failed} failed, ${skipped.length} skipped${REAL ? `, ${provisionalDisagreements.length} provisional disagreement(s) counted` : ''} (${MODE} mode)`,
);
await ai.end();
await core.end();
process.exit(failed === 0 ? 0 : 1);
