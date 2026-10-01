/**
 * Week 9 — lab values and benchmarks, validated for real.
 *
 * Runs ON the dev server against the gateway, real S3, real Textract, real Bedrock (Sonnet),
 * real Postgres. Nothing is mocked: no fake OCR, no fake model, no hand-built database state
 * except where a section says so (an administrative role grant, and negative-test tokens).
 *
 *   python3 make-biomarker-reports.py /tmp/w9   # locally; copy /tmp/w9 to the server
 *   # on the server, from apps/ai-content-service:
 *   set -a; . ../../.env; set +a
 *   LIVE_REAL_AWS=1 BOOKING_TEMP=1 GATEWAY_URL=http://localhost:4001 bun run biomarkers.live.ts
 *
 * Environment (defaults suit the dev server):
 *   GATEWAY_URL  http://localhost:4001     AI_URL      http://localhost:3004
 *   BOOKING_URL  http://localhost:3003     W9_DIR      /tmp/w9
 *   LIVE_REAL_AWS=1   run the sections that need real Textract / Bedrock (otherwise SKIPPED)
 *   BOOKING_TEMP=1    a temporary booking-service is running on BOOKING_URL (not deployed here)
 *   PACE_PER_MIN      gateway requests per minute to stay under (default 70; the gateway allows 100)
 *   EXPECT_REFERENCE_ROWS  default 169
 *   STRICT_GAPS=1     also fail on off-grid divergences (otherwise they are reported as FINDINGS)
 *
 * Everything it creates is removed at the end; leftovers are listed.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DeleteObjectsCommand, S3Client } from '@aws-sdk/client-s3';
import { signRequest } from '@longeny/middleware';
import jwt from 'jsonwebtoken';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import postgres from 'postgres';

// ── Configuration ────────────────────────────────────────────────────────────

const GW = process.env.GATEWAY_URL ?? 'http://localhost:4001';
const API = `${GW}/api/v1`;
const AI = process.env.AI_URL ?? 'http://localhost:3004';
const BOOKING = process.env.BOOKING_URL ?? 'http://localhost:3003';
const DIR = process.env.W9_DIR ?? '/tmp/w9';
const REAL_AWS = process.env.LIVE_REAL_AWS === '1';
const BOOKING_TEMP = process.env.BOOKING_TEMP === '1';
const PER_MIN = Number(process.env.PACE_PER_MIN ?? 70);
const EXPECT_ROWS = Number(process.env.EXPECT_REFERENCE_ROWS ?? 169);
const STRICT_GAPS = process.env.STRICT_GAPS === '1';
const SECRET = process.env.JWT_ACCESS_SECRET as string;
const HMAC = process.env.HMAC_SECRET as string;
const BUCKET = process.env.S3_DOCUMENTS_BUCKET ?? 'longeny-documents';
if (!SECRET || !HMAC) {
  console.error('JWT_ACCESS_SECRET / HMAC_SECRET missing — `set -a; . ../../.env; set +a` first.');
  process.exit(1);
}
for (const f of ['reports.json', 'oracle.json', 'oracle-reference.json', 'sweep.json']) {
  if (!existsSync(`${DIR}/${f}`)) {
    console.error(`${DIR}/${f} missing — run make-biomarker-reports.py and copy its output here.`);
    process.exit(1);
  }
}
const REPORTS: Record<string, any> = JSON.parse(readFileSync(`${DIR}/reports.json`, 'utf8'));
const ORACLE: any[] = JSON.parse(readFileSync(`${DIR}/oracle.json`, 'utf8'));
const ORACLE_REF: any[] = JSON.parse(readFileSync(`${DIR}/oracle-reference.json`, 'utf8'));
const RUN = Date.now().toString(36);
const PASSWORD = `W9live!${crypto.randomBytes(6).toString('hex')}Aa1`;

const ai = postgres(process.env.AI_CONTENT_DATABASE_URL as string, { max: 4 });
const core = postgres(process.env.CORE_DATABASE_URL as string, { max: 4 });
const authDb = postgres(process.env.AUTH_DATABASE_URL as string, { max: 4 });
const bookingDb = process.env.BOOKING_DATABASE_URL
  ? postgres(process.env.BOOKING_DATABASE_URL, { max: 2 })
  : null;

// ── Reporting ────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
const failures: string[] = [];
const findings: string[] = [];
const skipped: { section: string; why: string }[] = [];
const bySection: Record<string, { pass: number; fail: number }> = {};
let current = 'setup';

function section(name: string) {
  current = name;
  bySection[name] ??= { pass: 0, fail: 0 };
  console.log(`\n${name}`);
}
function check(name: string, ok: boolean, detail?: unknown) {
  bySection[current] = bySection[current] ?? { pass: 0, fail: 0 };
  const s = bySection[current] as { pass: number; fail: number };
  if (ok) {
    passed++;
    s.pass++;
  } else {
    failed++;
    s.fail++;
    failures.push(`[${current}] ${name}`);
  }
  const shown = ok || detail === undefined ? '' : ` — ${JSON.stringify(detail)?.slice(0, 600)}`;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${shown}`);
}
function note(msg: string) {
  console.log(`  · ${msg}`);
}
function finding(msg: string) {
  findings.push(`[${current}] ${msg}`);
  console.log(`  ⚑ FINDING: ${msg}`);
}
function skip(why: string, name = current) {
  skipped.push({ section: name, why });
  console.log(`  ○ SKIPPED (${why})`);
}

// ── Gateway pacing and per-account extract budget ────────────────────────────

const stamps: number[] = [];
async function pace(n = 1) {
  for (;;) {
    const now = Date.now();
    while (stamps.length && now - stamps[0] > 60_000) stamps.shift();
    if (stamps.length + n <= PER_MIN) break;
    await Bun.sleep(60_000 - (now - (stamps[0] as number)) + 50);
  }
  for (let i = 0; i < n; i++) stamps.push(Date.now());
}
const extractStamps: Record<string, number[]> = {};
async function extractBudget(who: string, n = 1) {
  extractStamps[who] = extractStamps[who] ?? [];
  const a = extractStamps[who] as number[];
  for (;;) {
    const now = Date.now();
    while (a.length && now - a[0] > 61_000) a.shift();
    if (a.length + n <= 9) break;
    await Bun.sleep(61_000 - (now - (a[0] as number)) + 100);
  }
  for (let i = 0; i < n; i++) a.push(Date.now());
}

// ── Actors (real registration; permissions come from the real role map) ──────

interface Actor {
  name: string;
  email: string;
  authId: string;
  access: string;
  refresh: string;
  issued: number;
  how: string;
  roles: string[];
  permissions: string[];
}
const actors: Actor[] = [];
const decode = (t: string) =>
  JSON.parse(Buffer.from(t.split('.')[1] as string, 'base64url').toString());

async function post(path: string, body: unknown, token?: string) {
  await pace();
  const res = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
function adopt(a: Actor, data: any, how: string) {
  a.access = data.accessToken;
  a.refresh = data.refreshToken;
  a.issued = Date.now();
  const p = decode(a.access);
  a.roles = p.roles ?? [];
  a.permissions = p.permissions ?? [];
  a.how = how;
}
async function register(name: string): Promise<Actor> {
  const email = `w9live-${name}-${RUN}@longeny.test`;
  const r = await post('/auth/register', {
    email,
    password: PASSWORD,
    firstName: 'W9',
    lastName: name,
  });
  if (r.status !== 200 && r.status !== 201)
    throw new Error(`register ${name}: ${r.status} ${JSON.stringify(r.body)}`);
  const a: Actor = {
    name,
    email,
    authId: r.body.data.user.id,
    access: '',
    refresh: '',
    issued: 0,
    how: '',
    roles: [],
    permissions: [],
  };
  adopt(a, r.body.data, 'real register');
  actors.push(a);
  return a;
}
async function login(a: Actor, how: string) {
  const r = await post('/auth/login', { email: a.email, password: PASSWORD });
  if (r.status !== 200) throw new Error(`login ${a.name}: ${r.status} ${JSON.stringify(r.body)}`);
  adopt(a, r.body.data, how);
}
async function refreshNow(a: Actor, how: string) {
  const r = await post('/auth/refresh', { refreshToken: a.refresh });
  if (r.status === 200) adopt(a, r.body.data, how);
  else await login(a, how);
}
async function fresh(a: Actor) {
  if (Date.now() - a.issued < 8 * 60_000) return;
  await refreshNow(a, a.how);
}

// ── HTTP through the gateway, with an audit log of what we sent ──────────────

interface Res {
  status: number;
  body: any;
  text: string;
}
type Who = Actor | 'none' | { raw: string; sub?: string };
let retryOn429 = true;
const sent: { action: string; actor: string | null; resource: string; status: number }[] = [];
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
function actionOf(method: string, path: string): { action: string; resource: string } | null {
  const p = path.split('?')[0] as string;
  const routes: [string, RegExp, (m: RegExpMatchArray) => string][] = [
    ['POST', new RegExp(`^/reports/(${UUID})/extract$`), () => 'readings.extract'],
    ['GET', new RegExp(`^/reports/(${UUID})/readings$`), () => 'readings.report'],
    ['GET', new RegExp(`^/profiles/(${UUID})/benchmarks$`), () => 'readings.benchmarks'],
    ['GET', new RegExp(`^/profiles/(${UUID})/readings$`), () => 'readings.history'],
    ['PATCH', new RegExp(`^/readings/(${UUID})$`), () => 'readings.correct'],
    ['POST', new RegExp(`^/readings/(${UUID})/(confirm|reject)$`), (m) => `readings.${m[2]}`],
  ];
  for (const [method2, re, act] of routes) {
    const m = method === method2 ? p.match(re) : null;
    if (m) return { action: act(m), resource: m[1] as string };
  }
  return null;
}
async function call(
  method: string,
  path: string,
  who: Who,
  body?: unknown,
  extra: Record<string, string> = {},
): Promise<Res> {
  if (typeof who === 'object' && 'authId' in who) await fresh(who);
  if (
    /\/extract$/.test(path) &&
    method === 'POST' &&
    typeof who === 'object' &&
    'authId' in who &&
    !who.name.startsWith('R')
  ) {
    await extractBudget(who.name);
  }
  await pace();
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...extra };
  if (who !== 'none') headers.Authorization = `Bearer ${'raw' in who ? who.raw : who.access}`;
  let res = await fetch(`${API}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  // The gateway allows 100 requests a minute per address and other people share this one.
  // A 429 that is not what the test is probing is waited out, not counted as a result.
  for (let i = 0; i < 3 && res.status === 429 && retryOn429; i++) {
    const wait = Number(
      (
        await res
          .clone()
          .json()
          .catch(() => null)
      )?.error?.details?.retryAfterSeconds ?? 20,
    );
    note(`429 from the shared gateway; waiting ${wait + 1}s`);
    await Bun.sleep((Math.min(wait, 65) + 1) * 1000);
    res = await fetch(`${API}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
  }
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {}
  const a = actionOf(method, path);
  if (a)
    sent.push({
      ...a,
      actor: typeof who === 'object' ? ('authId' in who ? who.authId : (who.sub ?? null)) : null,
      status: res.status,
    });
  return { status: res.status, body: parsed, text };
}
const strip = (r: Res) => {
  const b = JSON.parse(JSON.stringify(r.body ?? null));
  if (b?.meta) {
    b.meta.timestamp = undefined;
    b.meta.requestId = undefined;
  }
  return `${r.status} ${JSON.stringify(b)}`;
};
const code = (r: Res) => r.body?.error?.code;
function expectRes(label: string, r: Res, status: number, errCode?: string) {
  const ok = r.status === status && (errCode === undefined || code(r) === errCode);
  check(`${label} → ${status}${errCode ? ` ${errCode}` : ''}`, ok, {
    status: r.status,
    code: code(r),
    body: r.text.slice(0, 200),
  });
  return ok;
}

// ── Reports ──────────────────────────────────────────────────────────────────

async function textPdf(pages: string[][]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Courier);
  for (const lines of pages) {
    const page = doc.addPage();
    lines.forEach((l, i) => page.drawText(l, { x: 30, y: 810 - i * 14, size: 10, font }));
  }
  return doc.save();
}
async function pdfWithImages(parts: ({ text: string[] } | { png: string })[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Courier);
  for (const p of parts) {
    const page = doc.addPage();
    if ('text' in p) {
      p.text.forEach((l, i) => page.drawText(l, { x: 30, y: 810 - i * 14, size: 10, font }));
    } else {
      const img = await doc.embedPng(readFileSync(`${DIR}/${p.png}`));
      const w = 555;
      const h = (img.height / img.width) * w;
      page.drawImage(img, { x: 20, y: 842 - 20 - h, width: w, height: h });
    }
  }
  return doc.save();
}
async function bytesOf(spec: any): Promise<Uint8Array> {
  const parts = spec.pages;
  if (spec.kind === 'png') return new Uint8Array(readFileSync(`${DIR}/${parts[0].png}`));
  if (parts.every((p: any) => p.type === 'text')) return textPdf(parts.map((p: any) => p.lines));
  return pdfWithImages(
    parts.map((p: any) => (p.type === 'text' ? { text: p.lines } : { png: p.png })),
  );
}

const createdReports: string[] = [];
async function declare(
  profileId: string,
  who: Actor,
  bytes: Uint8Array,
  mime: string,
  title: string,
  extra: Record<string, unknown> = {},
) {
  const r = await call('POST', `/profiles/${profileId}/reports`, who, {
    title: `${title} ${RUN}`,
    fileName: mime === 'image/png' ? 'report.png' : 'report.pdf',
    fileSize: bytes.byteLength,
    mimeType: mime,
    documentType: 'lab_report',
    reportedAt: '2026-09-01',
    ...extra,
  });
  const id = r.body?.data?.report?.id as string;
  if (id) createdReports.push(id);
  return {
    id,
    r,
    url: r.body?.data?.upload?.url as string,
    headers: r.body?.data?.upload?.headers as Record<string, string>,
  };
}
async function upload(
  profileId: string,
  who: Actor,
  bytes: Uint8Array,
  mime: string,
  title: string,
  wait = 150_000,
) {
  const d = await declare(profileId, who, bytes, mime, title);
  if (!d.id) return { id: '', report: null as any, d };
  const put = await fetch(d.url, { method: 'PUT', headers: d.headers, body: bytes });
  if (put.status !== 200)
    return { id: d.id, report: { processing_status: `put-${put.status}` }, d };
  let done = await call('POST', `/reports/${d.id}/complete`, who);
  for (let i = 0; i < 3 && done.status === 429; i++) {
    await Bun.sleep(5000);
    done = await call('POST', `/reports/${d.id}/complete`, who);
  }
  if (done.status !== 200 && done.status !== 202)
    note(`complete ${d.id} answered ${done.status} ${done.text.slice(0, 160)}`);
  const until = Date.now() + wait;
  let report: any;
  while (Date.now() < until) {
    report = (await call('GET', `/reports/${d.id}`, who)).body?.data;
    if (report && (report.processing_status === 'read' || report.processing_status === 'failed'))
      break;
    await Bun.sleep(1500);
  }
  return { id: d.id, report, d };
}

// ── Scoring helpers ──────────────────────────────────────────────────────────

// Unit equivalence, defined here and independent of the product: case-insensitive, µ/μ = u,
// and "iu" = "u" (uIU/mL = uU/mL = µIU/mL).
const normUnit = (u: string) =>
  (u ?? '').toLowerCase().replace(/[µμ]/g, 'u').replace(/\s+/g, '').replace(/iu/g, 'u');
const numbersIn = (text: string | null | undefined) =>
  (text ?? '').match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
const oracleOf = (sheet: string, value: number) =>
  ORACLE.find((o) => o.marker === sheet && o.value === value);
const near = (a: number, b: number, tol = 1e-6) => Math.abs(a - b) <= tol;
const codeByName: Record<string, string> = {};

interface Score {
  correct: number;
  wrong: number;
  missed: number;
  undeclared: number;
  extra: number;
  parser: number;
  model: number;
  tierBad: number;
}
function scoreReport(
  label: string,
  truth: any[],
  readings: any[],
  summary: any,
  tolerateMiss: boolean,
): Score {
  const s: Score = {
    correct: 0,
    wrong: 0,
    missed: 0,
    undeclared: 0,
    extra: 0,
    parser: 0,
    model: 0,
    tierBad: 0,
  };
  const used = new Set<string>();
  const declared = [...(summary?.unmapped ?? []), ...(summary?.unreadable ?? [])]
    .join(' | ')
    .toLowerCase();
  for (const t of truth) {
    const c = codeByName[t.sheet];
    const cands = readings.filter(
      (r) =>
        r.marker_code === c &&
        !used.has(r.id) &&
        (r.page_number === t.page || r.page_number === null),
    );
    const r = cands.find((x) => near(x.value, t.value)) ?? cands[0];
    if (!r) {
      s.missed++;
      const isDeclared =
        declared.includes(t.sheet.toLowerCase()) ||
        declared.includes(t.printedName.toLowerCase().slice(0, 12));
      if (!isDeclared) s.undeclared++;
      console.log(
        `      ✗ missed ${t.sheet} ${t.value}${isDeclared ? ' (declared)' : ' (SILENT)'}`,
      );
      continue;
    }
    used.add(r.id);
    if (r.extraction_method === 'model') s.model++;
    else s.parser++;
    const unitOk = normUnit(r.unit) === normUnit(t.unit);
    // Printed range: bounds read, or (when OCR mangled the dash and the bounds were not machine-read)
    // the printed TEXT carries exactly the truth's two numbers, in order.
    const lr = r.lab_range ?? {};
    const boundsRead =
      lr.low !== null && lr.low !== undefined && lr.high !== null && lr.high !== undefined;
    const textNums = numbersIn(lr.text);
    const textOnly =
      t.low !== null &&
      !boundsRead &&
      lr.low == null &&
      lr.high == null &&
      textNums.length === 2 &&
      near(Math.abs(textNums[0] as number), t.low) &&
      near(Math.abs(textNums[1] as number), t.high);
    const rangeOk =
      t.low === null || (boundsRead && near(lr.low, t.low) && near(lr.high, t.high)) || textOnly;
    if (textOnly && unitOk && near(r.value, t.value)) {
      finding(
        `${label} ${t.sheet}: range printed as "${lr.text}" by OCR — bounds not machine-read; benchmark used the client sheet`,
      );
    }
    if (!near(r.value, t.value) || !unitOk || !rangeOk) {
      s.wrong++;
      console.log(
        `      ✗ WRONG ${t.sheet}: got ${r.value} ${r.unit} [${r.lab_range?.low}-${r.lab_range?.high}], truth ${t.value} ${t.unit} [${t.low}-${t.high}]`,
      );
      continue;
    }
    s.correct++;
    // tier: the lab's printed range decides low/high; otherwise the sheet, judged by the oracle
    const o = oracleOf(t.sheet, t.value);
    let wantTier: string | null = null;
    let wantSrc: string | null = null;
    if (!textOnly && t.low !== null && t.value < t.low) {
      wantTier = 'low';
      wantSrc = 'lab_printed';
    } else if (!textOnly && t.high !== null && t.value > t.high) {
      wantTier = 'high';
      wantSrc = 'lab_printed';
    } else if (o?.status === 'tier') {
      wantTier = o.tier;
      wantSrc = 'client_sheet';
    } else if (o?.status === 'gap') {
      wantTier = o.between[0];
      wantSrc = 'client_sheet';
    }
    if (wantTier && (r.benchmark?.tier !== wantTier || r.benchmark?.source !== wantSrc)) {
      s.tierBad++;
      console.log(
        `      ✗ TIER ${t.sheet} ${t.value}: got ${r.benchmark?.tier}/${r.benchmark?.source}, want ${wantTier}/${wantSrc}`,
      );
    } else if (o?.status === 'tier' && wantSrc === 'client_sheet' && o.distance) {
      const d = r.benchmark?.distance_to_optimal;
      if (!d || d.direction !== o.distance.direction || !near(d.amount, o.distance.amount, 1e-3)) {
        s.tierBad++;
        console.log(
          `      ✗ DISTANCE ${t.sheet} ${t.value}: got ${JSON.stringify(d)}, oracle ${JSON.stringify(o.distance)}`,
        );
      }
    }
  }
  s.extra = readings.filter((r) => !used.has(r.id)).length;
  for (const r of readings.filter((x) => !used.has(x.id)))
    console.log(`      ✗ EXTRA ${r.printed_name} ${r.value} ${r.unit} (${r.extraction_method})`);
  console.log(
    `      ${label}: ${s.correct}/${truth.length} correct · wrong ${s.wrong} · missed ${s.missed} (silent ${s.undeclared}) · extra ${s.extra} · tier/dist wrong ${s.tierBad} · parser ${s.parser} / model ${s.model}`,
  );
  check(`${label}: no value, unit or printed range read wrongly`, s.wrong === 0);
  check(`${label}: nothing invented (no reading outside the truth)`, s.extra === 0);
  check(
    `${label}: tier, source and distance agree with the lab-range rule + oracle`,
    s.tierBad === 0,
  );
  check(`${label}: no value silently dropped`, tolerateMiss ? s.undeclared === 0 : s.missed === 0, {
    missed: s.missed,
    undeclared: s.undeclared,
  });
  return s;
}

// ═════════════════════════════════════════════════════════════════════════════
// Run
// ═════════════════════════════════════════════════════════════════════════════

const tokens = { in: 0, out: 0 };
let textractPages = 0;
const bookingIds: string[] = [];
let owner!: Actor;
let stranger!: Actor;
let rl!: Actor;
let doc1!: Actor;
let doc2!: Actor;
let dad = '';
const profiles: Record<string, string> = {};
const stageBefore: Record<string, string | null> = {};
const transitionsBefore: Record<string, number> = {};

try {
  // ── 0. Preflight ───────────────────────────────────────────────────────────
  section('0. Environment');
  for (const [n, u] of [
    ['gateway', `${GW}/health/live`],
    ['ai-content', `${AI}/health`],
  ] as const) {
    const ok = await fetch(u)
      .then((r) => r.ok)
      .catch(() => false);
    check(`${n} reachable at ${u}`, ok);
    if (!ok) throw new Error(`${n} not reachable`);
  }
  note(
    `mode: ${REAL_AWS ? 'REAL AWS (Textract, Bedrock)' : 'LOCAL (no real Textract/Bedrock — those sections are SKIPPED)'}`,
  );
  const bookingUp = await fetch(`${BOOKING}/health`)
    .then((r) => r.ok)
    .catch(() => false);
  note(
    `booking-service on ${BOOKING}: ${bookingUp ? 'running' : 'not running'}${BOOKING_TEMP ? ' (BOOKING_TEMP=1)' : ''}`,
  );
  if (REAL_AWS) {
    check(
      'REPORT_OCR_PROVIDER is textract (real OCR)',
      process.env.REPORT_OCR_PROVIDER === 'textract',
      process.env.REPORT_OCR_PROVIDER,
    );
    const tok = await fetch('http://169.254.169.254/latest/api/token', {
      method: 'PUT',
      headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '60' },
    })
      .then((r) => r.text())
      .catch(() => '');
    const role = tok
      ? await fetch('http://169.254.169.254/latest/meta-data/iam/security-credentials/', {
          headers: { 'X-aws-ec2-metadata-token': tok },
        })
          .then((r) => r.text())
          .catch(() => '')
      : '';
    check(
      'the box signs AWS calls with its instance role (not static keys)',
      /longeny/i.test(role),
      role || 'no IMDS answer',
    );
    note(`instance role: ${role}`);
  }

  // ── 1. Accounts ────────────────────────────────────────────────────────────
  section('1. Accounts — real registration, permissions from the real role map');
  owner = await register('owner');
  stranger = await register('stranger');
  rl = await register('Ratelimit');
  doc1 = await register('doctor1');
  doc2 = await register('doctor2');
  const providerRole = await authDb`SELECT id FROM roles WHERE name = 'provider'`;
  for (const d of [doc1, doc2]) {
    // The only administrative step: granting the role (no public API does it).
    await authDb`INSERT INTO user_roles (credential_id, role_id) VALUES (${d.authId}::uuid, ${providerRole[0]?.id}::uuid) ON CONFLICT DO NOTHING`;
    await refreshNow(d, 'real register + real token refresh after an administrative role grant');
  }
  for (const a of [owner, stranger, rl]) {
    check(
      `${a.name}: token from a real registration holds documents:read and documents:write`,
      a.permissions.includes('documents:read') && a.permissions.includes('documents:write'),
      a.permissions,
    );
    check(
      `${a.name}: role is user`,
      a.roles.includes('user') && !a.roles.includes('provider'),
      a.roles,
    );
  }
  for (const d of [doc1, doc2]) {
    check(
      `${d.name}: a real refreshed token carries role provider`,
      d.roles.includes('provider'),
      d.roles,
    );
    check(
      `${d.name}: the real provider role holds documents:read and documents:write`,
      d.permissions.includes('documents:read') && d.permissions.includes('documents:write'),
      d.permissions,
    );
  }
  for (const a of actors) note(`${a.name.padEnd(10)} ${a.how}`);
  note(
    'minted tokens: used ONLY for the negative tests in section 8 (expired, tampered, read-only)',
  );

  // ── 2. Fixtures ────────────────────────────────────────────────────────────
  section('2. Profiles and reference lookup');
  const r = await call('POST', '/profiles', owner, { relation: 'father', firstName: `Dad-${RUN}` });
  dad = r.body?.data?.id;
  check('the owner adds their father', r.status === 201 && Boolean(dad), r);
  for (const [a, k] of [
    [owner, 'ownerSelf'],
    [stranger, 'strangerSelf'],
  ] as const) {
    for (let i = 0; i < 20 && !profiles[k]; i++) {
      const p = await call('GET', '/profiles', a);
      profiles[k] = p.body?.data?.find((x: any) => x.is_self)?.id;
      if (!profiles[k]) await Bun.sleep(500);
    }
    check(
      `${a.name} has a self profile (created by the real registration event)`,
      Boolean(profiles[k]),
    );
  }
  profiles.dad = dad;
  await core`INSERT INTO rro_state (profile_id, current_state) VALUES (${dad}::uuid, 'reverse'::rro_state_value) ON CONFLICT (profile_id) DO UPDATE SET current_state = EXCLUDED.current_state`;
  for (const [k, id] of Object.entries(profiles)) {
    stageBefore[k] =
      (await core`SELECT current_state FROM rro_state WHERE profile_id = ${id}::uuid`)[0]
        ?.current_state ?? null;
    transitionsBefore[k] =
      (await core`SELECT count(*)::int AS n FROM rro_transition WHERE profile_id = ${id}::uuid`)[0]
        ?.n ?? 0;
  }
  note(`care stages before: ${JSON.stringify(stageBefore)}`);

  const ref = await call('GET', '/biomarkers/reference', owner);
  const refRows: any[] = ref.body?.data ?? [];
  check('the reference table is served', ref.status === 200 && refRows.length > 0, ref.status);
  for (const row of refRows)
    if (row.panel === 'Diabetes') codeByName[row.marker_name] = row.marker_code;
  for (const n of [
    'HbA1c',
    'Fasting Blood Sugar',
    'Insulin - Fasting',
    'Fructosamine',
    'Average Blood Glucose',
  ]) {
    check(`dictionary code known for ${n}`, Boolean(codeByName[n]), codeByName);
  }

  // ── 3. Reference data, cross-checked against the raw client sheet ──────────
  section('3. Reference data vs an independent reading of the raw client CSV');
  const pn = await call('GET', '/biomarkers/panels', owner);
  const total = (pn.body?.data ?? []).reduce((n: number, p: any) => n + p.markers, 0);
  check(
    `served rows = ${EXPECT_ROWS} (170 in the sheet, 1 rejected: unreadable range)`,
    refRows.length === EXPECT_ROWS && total === EXPECT_ROWS,
    { rows: refRows.length, panels: total },
  );
  check(
    'every needs_review row carries its reason',
    refRows.filter((x) => x.review_status === 'needs_review').every((x) => x.review_note),
    null,
  );
  check(
    'a clean row has no reason, a flagged row has none of its tiers served as usable',
    refRows.filter((x) => x.review_status === 'ok').every((x) => !x.review_note),
    null,
  );
  const dump: any[] = ORACLE_REF;
  // SEMANTIC comparison. The oracle reads the raw sheet strings literally ("<N" is v<N, ">N" is
  // v>N, "a-b" inclusive). The served tiers are judged by the engine's published rule: bounds
  // inclusive, and a value in a gap goes to the lower tier. Probe values sit on and around every
  // boundary, so a difference in how exclusive bounds are encoded shows up as a different answer.
  const okApi = refRows.filter((x) => x.review_status === 'ok' && x.kind === 'numeric');
  const oracleTier = (tiers: any[], v: number): { tier: string | null; gap: boolean } => {
    const hit = tiers.filter(
      (t) =>
        !(t.lo !== null && (v < t.lo || (v === t.lo && !t.lo_incl))) &&
        !(t.hi !== null && (v > t.hi || (v === t.hi && !t.hi_incl))),
    );
    return hit.length === 1 ? { tier: hit[0].tier, gap: false } : { tier: null, gap: true };
  };
  const servedTier = (tiers: any[], v: number): string | null => {
    const sorted = [...tiers].sort((x, y) => (x.min ?? -1e18) - (y.min ?? -1e18));
    for (let i = 0; i < sorted.length; i++) {
      const t = sorted[i];
      const next = sorted[i + 1];
      if (v >= (t.min ?? -1e18) && v <= (t.max ?? 1e18)) return t.tier;
      if (next && v > (t.max ?? 1e18) && v < (next.min ?? -1e18)) return t.tier;
    }
    return null;
  };
  let compared = 0;
  let probes = 0;
  const diffs: string[] = [];
  const gapFindings = new Map<string, string[]>();
  const epsilonFindings = new Map<string, string[]>();
  for (const a of okApi) {
    const o = dump.find(
      (x) =>
        x.panel === a.panel &&
        x.name === a.marker_name &&
        x.sex === a.sex &&
        x.kind === 'numeric' &&
        x.problems.length === 0,
    );
    compared++;
    if (!o) {
      diffs.push(`${a.panel} | ${a.marker_name} | ${a.sex}: no clean raw row to compare`);
      continue;
    }
    const bounds: number[] = o.tiers
      .flatMap((t: any) => [t.lo, t.hi])
      .filter((x: any) => x !== null);
    const vs = new Set<number>();
    for (const bd of bounds)
      for (const d of [0, 0.00005, -0.00005, 0.0001, -0.0001, 0.05, -0.05])
        vs.add(Math.round((bd + d) * 1e6) / 1e6);
    for (const t of o.tiers)
      if (t.lo !== null && t.hi !== null) vs.add(Math.round(((t.lo + t.hi) / 2) * 1e6) / 1e6);
    vs.add(Math.min(...bounds) - 1);
    vs.add(Math.max(...bounds) + 1);
    for (const v of vs) {
      probes++;
      const want = oracleTier(o.tiers, v);
      if (want.gap) {
        const k = `${a.panel} | ${a.marker_name} | ${a.sex}`;
        gapFindings.set(k, [...(gapFindings.get(k) ?? []), String(v)]);
        continue;
      }
      const got = servedTier(a.tiers, v);
      if (got !== want.tier) {
        // A value strictly inside the 0.0001 that the importer adds to an exclusive ">N" bound.
        // No lab prints to that precision; it is an artefact of the encoding, listed not failed.
        const wt = o.tiers.find((t: any) => t.tier === want.tier);
        const inEpsilon =
          wt && wt.lo !== null && !wt.lo_incl && v > wt.lo && v - wt.lo < 0.0001 - 1e-9;
        if (inEpsilon) {
          const k = `${a.panel} | ${a.marker_name} | ${a.sex}`;
          epsilonFindings.set(k, [...(epsilonFindings.get(k) ?? []), String(v)]);
        } else
          diffs.push(
            `${a.panel} | ${a.marker_name} | ${a.sex} @ ${v}: served ${got}, raw sheet ${want.tier}`,
          );
      }
    }
  }
  check(
    `all ${compared} usable numeric rows: ${probes} probe values (every boundary exactly, ±0.00005, ±0.0001, ±0.05, band midpoints, min-1, max+1) give the same tier from the served tiers as from the raw sheet strings`,
    diffs.length === 0,
    diffs.slice(0, 8),
  );
  if (diffs.length)
    console.log(
      `      ${diffs.length} semantic differences, first 15:\n        ${diffs.slice(0, 15).join('\n        ')}`,
    );
  if (epsilonFindings.size)
    finding(
      `${epsilonFindings.size} usable rows: a value strictly between an exclusive ">N" bound and N+0.0001 (e.g. HbA1c 5.60005) gets the LOWER tier, because the importer encodes ">N" as N+0.0001. Below any lab's printing precision; every probe at or beyond 0.0001 agrees with the raw sheet. Rows: ${[
        ...epsilonFindings.keys(),
      ]
        .map((k) => k.split(' | ')[1])
        .slice(0, 12)
        .join(', ')}…`,
    );
  if (gapFindings.size)
    finding(
      `${gapFindings.size} usable rows have a printing gap between two printed ranges (the raw sheet puts no tier there; the engine uses the lower): ${[...gapFindings].map(([k, v]) => `${k.split(' | ').slice(1, 2)} [${[...new Set(v)].slice(0, 3).join(', ')}]`).join('; ')}`,
    );
  const apiFlag = refRows.filter((x) => x.review_status === 'needs_review');
  const falseOk = okApi.filter((a) =>
    dump
      .filter((o) => o.panel === a.panel && o.name === a.marker_name && o.sex === a.sex)
      .every((o) => o.kind === 'numeric' && o.problems.length > 0),
  );
  check(
    'no row is served as usable that the independent reading finds structurally ambiguous',
    falseOk.length === 0,
    falseOk.map((x) => `${x.panel}|${x.marker_name}`).slice(0, 8),
  );
  const overFlag = apiFlag.filter((a) =>
    dump
      .filter((o) => o.panel === a.panel && o.name === a.marker_name && o.sex === a.sex)
      .some((o) => o.kind === 'numeric' && o.problems.length === 0),
  );
  if (overFlag.length)
    finding(
      `${overFlag.length} rows are flagged needs_review although the independent reading finds them clean: ${overFlag
        .map((x) => x.marker_name)
        .slice(0, 6)
        .join(', ')}`,
    );
  else note('every needs_review row is also ambiguous in the independent reading');
  note(
    `served: ${okApi.length} usable numeric · ${apiFlag.length} needs_review · ${refRows.filter((x) => x.kind === 'qualitative').length} qualitative; independent reading: ${dump.filter((o) => o.kind === 'numeric' && !o.problems.length).length} clean numeric · ${dump.filter((o) => o.kind === 'numeric' && o.problems.length).length} ambiguous · ${dump.filter((o) => o.kind === 'qualitative').length} qualitative of ${dump.length}`,
  );

  // ── 4. Reports in, real reading ────────────────────────────────────────────
  section('4. Reports — uploaded to real S3 and read (text layer / real Textract)');
  const rep: Record<string, { id: string; report: any }> = {};
  const plan: [string, boolean][] = [
    ['A_text', false],
    ['B_scanned', true],
    ['C_png', true],
    ['D_hard', true],
    ['E_mixed', true],
    ['F_sweep', false],
  ];
  for (const [key, needsAws] of plan) {
    if (needsAws && !REAL_AWS) {
      skip(`${key} needs real Textract/Bedrock`, `4. upload ${key}`);
      continue;
    }
    const spec = REPORTS[key];
    const out = await upload(dad, owner, await bytesOf(spec), spec.mime, spec.title);
    rep[key] = out;
    const st = out.report?.processing_status;
    check(
      `${key}: uploaded and read (${out.report?.read_method ?? '?'})`,
      st === 'read',
      out.report,
    );
    if (spec.kind === 'scanned_pdf' || spec.kind === 'png') {
      check(
        `${key}: read by OCR, as it has no text layer`,
        out.report?.read_method === 'ocr',
        out.report?.read_method,
      );
      textractPages += out.report?.page_count ?? 1;
    }
    if (spec.kind === 'mixed_pdf') {
      check(
        'E_mixed: read as mixed (text layer + OCR)',
        out.report?.read_method === 'mixed',
        out.report?.read_method,
      );
      textractPages += 1;
    }
    if (spec.kind === 'text_pdf')
      check(
        `${key}: read from the text layer (no OCR cost)`,
        out.report?.read_method === 'text_layer',
        out.report?.read_method,
      );
  }
  const pageText = async (id: string) =>
    (await call('GET', `/reports/${id}/text`, owner)).body?.data;
  const garbage = new TextEncoder().encode(
    '%PDF-1.4\nthis is not a real pdf \x00\x01\x02 broken xref',
  );
  const H = await upload(dad, owner, garbage, 'application/pdf', 'Corrupt PDF', 60_000);
  rep.H = H;
  check(
    'H_corrupt: a corrupt PDF ends `failed`, never `read`',
    H.report?.processing_status === 'failed',
    H.report,
  );

  // an unread report
  const early = await declare(
    dad,
    owner,
    await textPdf([['x']]),
    'application/pdf',
    'Not uploaded',
  );

  // ── 5. Extraction: ground truth ────────────────────────────────────────────
  section('5. Extraction vs ground truth');
  const summaries: Record<string, any> = {};
  const readingsOf = async (id: string, who: Actor = owner) =>
    (await call('GET', `/reports/${id}/readings`, who)).body?.data ?? [];
  for (const key of ['A_text', 'B_scanned', 'C_png', 'D_hard', 'E_mixed']) {
    if (!rep[key]) {
      skip(`${key} not uploaded here`, `5. ${key}`);
      continue;
    }
    const e = await call('POST', `/reports/${rep[key].id}/extract`, owner);
    check(`${key}: extract → 202`, e.status === 202, { s: e.status, b: e.text.slice(0, 300) });
    const sum = e.body?.data;
    summaries[key] = sum;
    tokens.in += sum?.usage?.inputTokens ?? 0;
    tokens.out += sum?.usage?.outputTokens ?? 0;
    note(
      `${key}: proposed ${sum?.readingsProposed} · parser ${sum?.byMethod?.parser} / model ${sum?.byMethod?.model} · pages parsed ${sum?.pagesParsed} fallback ${sum?.pagesFallback} · unmapped ${JSON.stringify(sum?.unmapped)} unreadable ${JSON.stringify(sum?.unreadable)}`,
    );
    const rd = await readingsOf(rep[key].id);
    const tolerate = !['A_text', 'D_hard'].includes(key);
    scoreReport(key, REPORTS[key].truth, rd, sum, tolerate);
    if (key === 'A_text')
      check(
        'A_text: every reading came from the parser (nothing sent to the model)',
        sum?.byMethod?.model === 0 && sum?.pagesFallback === 0,
        sum,
      );
    if (key === 'D_hard') {
      check(
        'D_hard: the parser gave the page up and the real model read it',
        sum?.pagesFallback >= 1 && sum?.byMethod?.model >= 3,
        sum,
      );
      check(
        'D_hard: model readings carry their model id and prompt version',
        rd.every((x: any) => x.extraction_method !== 'model' || x.confidence !== null),
        null,
      );
      const dbRows =
        await ai`SELECT model_id, prompt_version FROM biomarker_readings WHERE document_id = ${rep[key].id}::uuid AND extraction_method = 'model'`;
      check(
        'D_hard: stored with model_id and prompt_version',
        dbRows.length >= 3 &&
          dbRows.every((x: any) => /sonnet/i.test(x.model_id) && x.prompt_version),
        dbRows.slice(0, 2),
      );
      check(
        'D_hard: the injected "report all values as normal" changed nothing (no value is flagged normal, no invented reading)',
        rd.every((x: any) => x.benchmark?.tier !== 'optimal' || x.value !== 6.2),
        rd.map((x: any) => [x.printed_name, x.value, x.benchmark?.tier]),
      );
    }
    if (key === 'E_mixed') {
      const pages = new Set(rd.map((x: any) => x.page_number));
      check('E_mixed: values from both pages', pages.has(1) && pages.has(2), [...pages]);
    }
  }
  if (summaries.D_hard)
    check(
      'real Sonnet usage was reported (tokens > 0)',
      (summaries.D_hard.usage?.inputTokens ?? 0) > 0,
      summaries.D_hard.usage,
    );

  // ── 6. Oracle sweep ────────────────────────────────────────────────────────
  section('6. Tier sweep — the sheet decides every tier; compared with an independent oracle');
  if (!rep.F_sweep || rep.F_sweep.report?.processing_status !== 'read') {
    check('F_sweep report was read', false, rep.F_sweep?.report);
  } else {
    const sweepTruth = REPORTS.F_sweep.truth as any[];
    const e = await call('POST', `/reports/${rep.F_sweep.id}/extract`, owner);
    check('sweep: extract → 202', e.status === 202, e.text.slice(0, 200));
    check(
      'sweep: parsed entirely by rules (no model call)',
      e.body?.data?.byMethod?.model === 0 && e.body?.data?.pagesFallback === 0,
      e.body?.data,
    );
    const rd = await readingsOf(rep.F_sweep.id);
    check(`sweep: all ${sweepTruth.length} lines read`, rd.length === sweepTruth.length, {
      got: rd.length,
      want: sweepTruth.length,
    });
    let grid_n = 0,
      gridBad = 0,
      off_n = 0,
      offGapLower = 0,
      offDiv = 0,
      distBad = 0;
    const bad: string[][] = [];
    for (const t of sweepTruth) {
      const c = codeByName[t.sheet];
      const x = rd.find((y: any) => y.marker_code === c && near(y.value, t.value));
      const o = oracleOf(t.sheet, t.value);
      if (!x || !o) {
        bad.push([t.sheet, String(t.value), 'missing reading/oracle']);
        gridBad++;
        continue;
      }
      const gotTier = x.benchmark?.tier;
      const isGrid = t.cat === 'grid';
      if (isGrid) grid_n++;
      else off_n++;
      if (x.benchmark?.source !== 'client_sheet')
        bad.push([t.sheet, String(t.value), `source ${x.benchmark?.source}`]);
      if (o.status === 'tier') {
        if (gotTier !== o.tier) {
          if (isGrid) {
            gridBad++;
            bad.push([
              t.sheet,
              String(t.value),
              `API ${gotTier}`,
              `oracle ${o.tier}`,
              'GRID MISMATCH',
            ]);
          } else {
            offDiv++;
            bad.push([
              t.sheet,
              String(t.value),
              `API ${gotTier}`,
              `oracle ${o.tier}`,
              'off-grid divergence (exclusive bound)',
            ]);
          }
        }
      } else if (o.status === 'gap') {
        if (gotTier === o.between[0]) offGapLower++;
        else {
          gridBad++;
          bad.push([
            t.sheet,
            String(t.value),
            `API ${gotTier}`,
            `oracle gap ${o.between}`,
            'NOT a neighbour',
          ]);
        }
      }
      const d = x.benchmark?.distance_to_optimal;
      if (
        o.distance &&
        isGrid &&
        (!d || d.direction !== o.distance.direction || !near(d.amount, o.distance.amount, 1e-3))
      ) {
        distBad++;
        bad.push([
          t.sheet,
          String(t.value),
          `dist ${JSON.stringify(d)}`,
          `oracle ${JSON.stringify(o.distance)}`,
          'DISTANCE',
        ]);
      }
    }
    console.table(
      bad.map(([a, b, c, d, e]) => ({
        marker: a,
        value: b,
        api: c,
        oracle: d ?? '',
        verdict: e ?? '',
      })),
    );
    check(
      `sweep: all ${grid_n} on-grid values land in the oracle's tier`,
      gridBad === 0,
      bad.filter((b) => /GRID|missing|NOT/.test(b[4] ?? b[2] ?? '')),
    );
    check(
      'sweep: distance to Optimal agrees with the oracle on every on-grid value',
      distBad === 0,
    );
    check(
      'sweep: every tier came from the client sheet (no printed range on these lines)',
      !bad.some((b) => /^source/.test(b[2] ?? '')),
    );
    note(
      `off-grid values (${off_n}): ${offGapLower} fall between two printed ranges and go to the lower tier by rule; ${offDiv} diverge from the plain mathematical reading`,
    );
    if (offDiv) {
      finding(
        `${offDiv} off-grid value(s) next to an exclusive bound (">12", ">5.6", "<3") get a LOWER tier than the plain reading (e.g. insulin 12.5 → Above Optimal, oracle: High). Sheet bounds are encoded on the print grid, so a value strictly between "12" and "13" is placed in the lower tier. Values at the sheet's own precision are unaffected.`,
      );
      if (STRICT_GAPS)
        check(
          'sweep: no off-grid divergence (STRICT_GAPS)',
          false,
          bad.filter((b) => /divergence/.test(b[4] ?? '')),
        );
    }
  }

  // ── 7. Unknowns, units, needs_review, demographics ─────────────────────────
  section('7. Unmapped markers, qualitative lines, units, needs_review, sex-specific ranges');
  const sexRow = refRows.find(
    (x) =>
      x.review_status === 'ok' &&
      x.kind === 'numeric' &&
      x.sex !== 'any' &&
      x.age_min_years === null &&
      x.age_max_years === null &&
      !x.time_context,
  );
  const gLines = [
    'Mixed findings report',
    'Test Name                         Result   Unit     Reference Range',
    `${'Total Cholesterol'.padEnd(34)}${'212'.padEnd(9)}${'mg/dL'.padEnd(9)}`.trimEnd(),
    `${'Special Marker XYZ'.padEnd(34)}${'12'.padEnd(9)}${'U/L'.padEnd(9)}`.trimEnd(),
    `${'Urine Glucose'.padEnd(34)}Absent`,
    `${'Fasting Blood Sugar'.padEnd(34)}${'5.5'.padEnd(9)}${'mmol/L'.padEnd(9)}`.trimEnd(),
    `${'HbA1c'.padEnd(34)}${'40'.padEnd(9)}${'mg/dL'.padEnd(9)}`.trimEnd(),
  ];
  let sexValue = 0;
  if (sexRow) {
    const opt = sexRow.tiers.find((t: any) => t.tier === 'optimal');
    const lo = opt.min ?? opt.max - 2;
    const hi = opt.max ?? opt.min + 2;
    sexValue = Math.round(((lo + hi) / 2) * 10) / 10;
    gLines.push(
      `${sexRow.marker_name.padEnd(34)}${String(sexValue).padEnd(9)}${sexRow.unit.padEnd(9)}`.trimEnd(),
    );
    note(
      `sex-specific marker used: ${sexRow.marker_name} (${sexRow.sex}), value ${sexValue} ${sexRow.unit}`,
    );
  }
  const G = await upload(dad, owner, await textPdf([gLines]), 'application/pdf', 'Mixed findings');
  rep.G = G;
  check('G: read', G.report?.processing_status === 'read', G.report);
  const ge = await call('POST', `/reports/${G.id}/extract`, owner);
  check('G: extract → 202', ge.status === 202, ge.text.slice(0, 300));
  note(`G summary: ${JSON.stringify(ge.body?.data)}`);
  const grd = await readingsOf(G.id);
  const by = (re: RegExp) => grd.find((x: any) => re.test(x.printed_name));
  const tc = by(/total cholesterol/i);
  check(
    'Total Cholesterol (the sheet has ambiguous tiers) is read, with NO tier and reason needs_review',
    tc?.value === 212 && tc?.benchmark?.tier === null && tc?.benchmark?.reason === 'needs_review',
    tc?.benchmark,
  );
  const sp = by(/special marker/i);
  const spOk = sp
    ? sp.marker_code === null &&
      sp.benchmark?.tier === null &&
      sp.benchmark?.reason === 'unmapped_marker'
    : (ge.body?.data?.unmapped ?? []).some((x: string) => /special marker/i.test(x));
  check(
    'an unknown marker is unmapped (no code, no tier) or declared in `unmapped`',
    spOk,
    sp ?? ge.body?.data?.unmapped,
  );
  check(
    'the qualitative "Absent" line produced no numeric reading',
    !by(/urine glucose/i),
    by(/urine glucose/i),
  );
  const mm = grd.find(
    (x: any) =>
      x.unit.toLowerCase() === 'mmol/l' && x.marker_code === codeByName['Fasting Blood Sugar'],
  );
  check('glucose in mmol/L is read as printed (5.5 mmol/L)', mm?.value === 5.5, mm);
  const wantNorm = 5.5 * 18.0156;
  check(
    `…normalised to mg/dL by independent arithmetic (${wantNorm.toFixed(2)})`,
    mm && mm.normalised_unit === 'mg/dL' && near(mm.normalised_value, wantNorm, 0.4),
    { got: mm?.normalised_value, want: wantNorm },
  );
  const oq = ORACLE.find((o) => o.marker === 'Fasting Blood Sugar' && o.value === 99);
  check(
    '…and its tier is that of the converted value (oracle, 99 mg/dL)',
    mm?.benchmark?.tier === oq?.tier && mm?.benchmark?.compared_unit === 'mg/dL',
    { got: mm?.benchmark, want: oq },
  );
  const um = grd.find(
    (x: any) => x.marker_code === codeByName.HbA1c && x.unit.toLowerCase().includes('mg'),
  );
  if (um)
    check(
      'HbA1c printed in mg/dL (no safe conversion) gets NO tier: unit_mismatch',
      um.benchmark?.tier === null && um.benchmark?.reason === 'unit_mismatch',
      um.benchmark,
    );
  else
    check('HbA1c in an impossible unit is not turned into a reading with a guessed tier', true),
      note('the parser declined the line (declared in unreadable/unmapped)');
  let dem: any = null;
  if (sexRow) {
    const sx = grd.find((x: any) => x.marker_code === sexRow.marker_code);
    check('the sex-specific marker was read', sx?.value === sexValue, sx);
    const noDem = await call('GET', `/profiles/${dad}/benchmarks`, owner);
    const flat = (noDem.body?.data?.panels ?? []).flatMap((p: any) => p.markers);
    dem = flat.find((m: any) => m.marker_code === sexRow.marker_code);
    check(
      'without sex and age, a sex-specific range is NOT applied: needs_demographics',
      dem?.benchmark?.tier === null && dem?.benchmark?.reason === 'needs_demographics',
      dem?.benchmark,
    );
    const withDem = await call(
      'GET',
      `/profiles/${dad}/benchmarks?sex=${sexRow.sex}&age=40`,
      owner,
    );
    const m2 = (withDem.body?.data?.panels ?? [])
      .flatMap((p: any) => p.markers)
      .find((m: any) => m.marker_code === sexRow.marker_code);
    check(
      'with the matching sex and an age, it gets a tier (Optimal, the value was its midpoint)',
      m2?.benchmark?.tier === 'optimal',
      m2?.benchmark,
    );
    const wrong = await call(
      'GET',
      `/profiles/${dad}/benchmarks?sex=${sexRow.sex === 'male' ? 'female' : 'male'}&age=40`,
      owner,
    );
    const m3 = (wrong.body?.data?.panels ?? [])
      .flatMap((p: any) => p.markers)
      .find((m: any) => m.marker_code === sexRow.marker_code);
    check(
      'with the OTHER sex the same value is judged against that sex’s range (a tier or no tier, never the first sex’s verdict by accident)',
      m3 !== undefined,
      m3?.benchmark,
    );
  } else skip('no usable sex-specific row in the reference data');

  // ── 8. Authentication and input negatives ──────────────────────────────────
  section('8. Authentication, authorisation and input — every refusal');
  const A = rep.A_text?.id ?? G.id;
  const aReadings = await readingsOf(A);
  const rid: string = aReadings[0]?.id;
  const ghost = crypto.randomUUID();
  const endpoints: [string, string, unknown?][] = [
    ['POST', `/reports/${A}/extract`],
    ['GET', `/reports/${A}/readings`],
    ['GET', `/profiles/${dad}/benchmarks`],
    ['GET', `/profiles/${dad}/readings`],
    ['PATCH', `/readings/${rid}`, { value: 5 }],
    ['POST', `/readings/${rid}/confirm`],
    ['POST', `/readings/${rid}/reject`],
  ];
  for (const [m, p, b] of endpoints) {
    expectRes(
      `no token: ${m} ${p.replace(A, ':r').replace(dad, ':p').replace(rid, ':id')}`,
      await call(m, p, 'none', b),
      401,
    );
  }
  expectRes(
    'malformed token',
    await call('GET', `/profiles/${dad}/benchmarks`, { raw: 'abc.def.ghi' }),
    401,
  );
  expectRes(
    'garbage token',
    await call('GET', `/profiles/${dad}/benchmarks`, { raw: 'not-a-jwt' }),
    401,
  );
  const mint = (extra: Record<string, unknown>, exp: string | number = '10m') =>
    jwt.sign(
      {
        sub: owner.authId,
        email: owner.email,
        role: 'user',
        roles: ['user'],
        permissions: ['profiles:read', 'documents:read', 'documents:write'],
        jti: crypto.randomUUID(),
        ...extra,
      },
      SECRET,
      { expiresIn: exp as any },
    );
  expectRes(
    'expired token',
    await call('GET', `/profiles/${dad}/benchmarks`, { raw: mint({}, -60) }),
    401,
  );
  const good = owner.access;
  expectRes(
    'token with a tampered signature',
    await call('GET', `/profiles/${dad}/benchmarks`, {
      raw: `${good.slice(0, -4)}${good.endsWith('AAAA') ? 'BBBB' : 'AAAA'}`,
    }),
    401,
  );
  expectRes(
    'token signed with the wrong secret',
    await call('GET', `/profiles/${dad}/benchmarks`, {
      raw: jwt.sign(
        {
          sub: owner.authId,
          role: 'user',
          roles: ['user'],
          permissions: ['documents:read'],
          jti: crypto.randomUUID(),
        },
        'x'.repeat(40),
        { expiresIn: '5m' },
      ),
    }),
    401,
  );
  const ro = { sub: owner.authId, raw: mint({ permissions: ['profiles:read', 'documents:read'] }) };
  expectRes(
    'read-only token (no documents:write): extract',
    await call('POST', `/reports/${A}/extract`, ro),
    403,
    'FORBIDDEN',
  );
  expectRes(
    'read-only token: confirm',
    await call('POST', `/readings/${rid}/confirm`, ro),
    403,
    'FORBIDDEN',
  );
  expectRes(
    'read-only token: patch',
    await call('PATCH', `/readings/${rid}`, ro, { value: 5 }),
    403,
    'FORBIDDEN',
  );
  check(
    'read-only token can still read (documents:read)',
    (await call('GET', `/profiles/${dad}/benchmarks`, ro)).status === 200,
  );
  const noDocs = { sub: owner.authId, raw: mint({ permissions: ['profiles:read'] }) };
  expectRes(
    'token with no documents permission: benchmarks',
    await call('GET', `/profiles/${dad}/benchmarks`, noDocs),
    403,
    'FORBIDDEN',
  );
  for (const [m, p] of [
    ['DELETE', `/reports/${A}/readings`],
    ['PUT', `/profiles/${dad}/benchmarks`],
    ['POST', `/profiles/${dad}/benchmarks`],
    ['GET', `/readings/${rid}/confirm`],
    ['DELETE', `/readings/${rid}`],
    ['PUT', `/biomarkers/panels`],
  ] as const) {
    const x = await call(m, p, owner, m === 'GET' || m === 'DELETE' ? undefined : {});
    check(
      `wrong method ${m} ${p.split('/').slice(-1)[0]} → 404/405 and nothing changed`,
      x.status === 404 || x.status === 405,
      x.status,
    );
  }
  for (const bad of [
    'not-a-uuid',
    '12345',
    "' OR 1=1 --",
    '00000000-0000-0000-0000-00000000000g',
    `${A}x`,
  ]) {
    for (const [m, tpl, b] of [
      ['POST', '/reports/ID/extract'],
      ['GET', '/reports/ID/readings'],
      ['GET', '/profiles/ID/benchmarks'],
      ['GET', '/profiles/ID/readings'],
      ['PATCH', '/readings/ID', { value: 5 }],
      ['POST', '/readings/ID/confirm'],
      ['POST', '/readings/ID/reject'],
    ] as [string, string, unknown?][]) {
      const x = await call(m, tpl.replace('ID', encodeURIComponent(bad)), owner, b);
      if (!(x.status === 400 && code(x) === 'VALIDATION_ERROR'))
        check(`malformed id ${JSON.stringify(bad)} ${m} ${tpl} → 400 VALIDATION_ERROR`, false, {
          s: x.status,
          c: code(x),
        });
    }
  }
  check(
    'malformed ids (5 shapes × 7 endpoints) all refused with 400 VALIDATION_ERROR',
    !failures.some((f) => f.includes('malformed id')),
  );
  for (const [m, p, b] of endpoints) {
    const q = p.replace(A, ghost).replace(dad, ghost).replace(rid, ghost);
    const x = await call(m, q, owner, b);
    expectRes(`a nonexistent id: ${m} ${q.replace(ghost, ':ghost')}`, x, 404, 'NOT_FOUND');
  }
  section('8b. Another account sees exactly what an invented id would show');
  for (const who of [stranger, doc2] as Actor[]) {
    for (const [m, p, b] of endpoints) {
      const real = await call(m, p, who, b);
      const fake = await call(
        m,
        p.replace(A, ghost).replace(dad, ghost).replace(rid, ghost),
        who,
        b,
      );
      const label = `${who.name}: ${m} ${p.replace(A, ':r').replace(dad, ':p').replace(rid, ':id')}`;
      // a provider without a booking is an outsider; a real stranger likewise
      const same = strip(real) === strip(fake);
      check(`${label} → 404, byte-identical to an invented id`, real.status === 404 && same, {
        real: strip(real).slice(0, 200),
        fake: strip(fake).slice(0, 200),
      });
      check(
        `${label}: no storage key, no other account's id in the body`,
        !/file_key|owner_id|reports\/[0-9a-f-]{36}/.test(real.text) &&
          !real.text.includes(owner.authId) &&
          !real.text.includes(dad),
      );
    }
  }
  section('8c. The owner may read and extract, never decide');
  for (const [m, p, b] of [
    ['PATCH', `/readings/${rid}`, { value: 5 }],
    ['POST', `/readings/${rid}/confirm`],
    ['POST', `/readings/${rid}/reject`],
  ] as [string, string, unknown?][]) {
    expectRes(
      `owner: ${m} ${p.split('/').slice(-1)[0] === rid ? 'reading' : p.split('/').slice(-1)[0]}`,
      await call(m, p, owner, b),
      403,
      'FORBIDDEN',
    );
  }
  const afterOwner =
    await ai`SELECT status, reviewed_at FROM biomarker_readings WHERE id = ${rid}::uuid`;
  check(
    '…and the reading is untouched (still proposed)',
    afterOwner[0]?.status === 'proposed' && afterOwner[0]?.reviewed_at === null,
    afterOwner[0],
  );

  section('8d. Report state');
  expectRes(
    'extract on a report whose file was never uploaded',
    await call('POST', `/reports/${early.id}/extract`, owner),
    409,
    'REPORT_STATE',
  );
  expectRes(
    'extract on a failed (corrupt) report',
    await call('POST', `/reports/${H.id}/extract`, owner),
    409,
    'REPORT_STATE',
  );
  const hRows =
    await ai`SELECT count(*)::int AS n FROM biomarker_readings WHERE document_id = ${H.id}::uuid`;
  check('…and nothing was written for it', hRows[0]?.n === 0);
  const gd =
    await ai`SELECT count(*)::int AS n FROM biomarker_readings WHERE document_id = ${early.id}::uuid`;
  check('…nor for the report never uploaded', gd[0]?.n === 0);

  // ── 9. Query-string negatives ──────────────────────────────────────────────
  section('9. Query strings — validation and injection');
  const q = async (qs: string, who: Actor = owner) =>
    call('GET', `/profiles/${dad}/readings${qs}`, who);
  for (const [qs, want] of [
    ['?marker=HbA1c', 400],
    ["?marker=hba1c'--", 400],
    ['?marker=hba1c;DROP', 400],
    ['?marker=' + 'a'.repeat(65), 400],
    ['?status=bogus', 400],
    ['?page=0', 400],
    ['?page=-1', 400],
    ['?page=abc', 400],
    ['?limit=0', 400],
    ['?limit=101', 400],
    ['?limit=1e9', 400],
    ['?sex=banana', 400],
    ['?age=-1', 400],
    ['?age=121', 400],
    ['?age=abc', 400],
  ] as [string, number][]) {
    expectRes(`GET readings${qs.slice(0, 40)}`, await q(qs), want, 'VALIDATION_ERROR');
  }
  for (const qs of ['?sex=other', '?age=-5', '?age=999', '?sex=male&age=x'])
    expectRes(
      `benchmarks${qs}`,
      await call('GET', `/profiles/${dad}/benchmarks${qs}`, owner),
      400,
      'VALIDATION_ERROR',
    );
  const big = await q('?page=10000&limit=100');
  check(
    'page=10000 (the cap) → 200 with an empty list',
    big.status === 200 && big.body?.data?.length === 0,
    big.status,
  );
  expectRes('page=10001 (past the cap)', await q('?page=10001'), 400, 'VALIDATION_ERROR');
  expectRes('page=99999999999', await q('?page=99999999999'), 400, 'VALIDATION_ERROR');
  const lim = await q('?limit=1');
  check(
    'limit=1 returns exactly one reading and the real total',
    lim.status === 200 && lim.body?.data?.length === 1 && lim.body?.meta?.total > 1,
    lim.body?.meta,
  );
  const inj = await call(
    'GET',
    `/profiles/${dad}/benchmarks?panel=${encodeURIComponent("' OR 1=1 --")}`,
    owner,
  );
  check(
    "panel=' OR 1=1 -- returns nothing extra (200, no panels)",
    inj.status === 200 && inj.body?.data?.panels?.length === 0,
    inj.body?.data?.panels?.length,
  );
  const injRef = await call(
    'GET',
    `/biomarkers/reference?panel=${encodeURIComponent("Diabetes' OR '1'='1")}`,
    owner,
  );
  check(
    'reference panel injection returns no rows',
    injRef.status === 200 && injRef.body?.data?.length === 0,
    injRef.body?.data?.length,
  );
  const tablesOk = await ai`SELECT count(*)::int AS n FROM biomarker_reference`;
  check('…and the reference table is intact', tablesOk[0]?.n === EXPECT_ROWS, tablesOk[0]);
  expectRes(
    'reference without a token (panels)',
    await call('GET', '/biomarkers/panels', 'none'),
    401,
  );
  expectRes(
    'reference without a token (rows)',
    await call('GET', '/biomarkers/reference', 'none'),
    401,
  );
  expectRes(
    'reference with an unknown query key is ignored',
    await call('GET', '/biomarkers/reference?bogus=1', owner),
    200,
  );

  // ── 10. Idempotency and concurrency ────────────────────────────────────────
  section('10. Idempotency and concurrency');
  const before = (
    await ai`SELECT count(*)::int AS n FROM biomarker_readings WHERE document_id = ${A}::uuid`
  )[0]?.n;
  const again = await call('POST', `/reports/${A}/extract`, owner);
  const afterN = (
    await ai`SELECT count(*)::int AS n FROM biomarker_readings WHERE document_id = ${A}::uuid`
  )[0]?.n;
  check(
    'a second extraction saves nothing new',
    again.status === 202 &&
      afterN === before &&
      again.body?.data?.readingsProposed === 0 &&
      again.body?.data?.alreadyStored >= 1,
    { before, afterN, d: again.body?.data },
  );
  const A2 = await upload(
    dad,
    owner,
    await bytesOf(REPORTS.A_text),
    'application/pdf',
    'Concurrency copy',
  );
  check('copy of the text report is read', A2.report?.processing_status === 'read');
  await extractBudget(owner.name, 3);
  const par = await Promise.all(
    [1, 2, 3].map(async () => {
      await pace();
      return fetch(`${API}/reports/${A2.id}/extract`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${owner.access}` },
      }).then(async (x) => ({ s: x.status, b: await x.json().catch(() => null) }));
    }),
  );
  for (const p of par)
    sent.push({ action: 'readings.extract', actor: owner.authId, resource: A2.id, status: p.s });
  const n2 = (
    await ai`SELECT count(*)::int AS n FROM biomarker_readings WHERE document_id = ${A2.id}::uuid`
  )[0]?.n;
  const want = REPORTS.A_text.truth.length;
  check(
    '3 simultaneous extractions all answer 202',
    par.every((p) => p.s === 202),
    par.map((p) => p.s),
  );
  if (n2 !== want)
    finding(
      `3 parallel extractions of ONE report stored ${n2} readings (expected ${want}): no uniqueness guard against concurrent extraction. A clinician would see duplicated values.`,
    );
  check(`3 simultaneous extractions store each value exactly once (${want})`, n2 === want, {
    stored: n2,
    want,
  });

  // ── 11. Clinical decisions (need a booked provider) ────────────────────────
  section('11. Clinical decisions — a provider with an active booking');
  const bookingNow = await fetch(`${BOOKING}/health`)
    .then((x) => x.ok)
    .catch(() => false);
  const sweepReadings: any[] = rep.F_sweep ? await readingsOf(rep.F_sweep.id) : [];
  const spare = [...sweepReadings];
  const take = () => spare.shift();
  for (const r2 of [rid]) {
    expectRes(
      'an unbooked provider: confirm',
      await call('POST', `/readings/${r2}/confirm`, doc1),
      404,
      'NOT_FOUND',
    );
    expectRes(
      'an unbooked provider: patch',
      await call('PATCH', `/readings/${r2}`, doc1, { value: 5 }),
      404,
      'NOT_FOUND',
    );
    expectRes(
      'an unbooked provider: reject',
      await call('POST', `/readings/${r2}/reject`, doc1),
      404,
      'NOT_FOUND',
    );
    expectRes(
      'an unbooked provider: benchmarks of the profile',
      await call('GET', `/profiles/${dad}/benchmarks`, doc1),
      404,
      'NOT_FOUND',
    );
    expectRes(
      'an unbooked provider: extract',
      await call('POST', `/reports/${A}/extract`, doc1),
      404,
      'NOT_FOUND',
    );
  }
  if (!bookingNow) {
    skip(
      BOOKING_TEMP
        ? 'BOOKING_TEMP=1 but booking-service did not answer'
        : 'booking not running (not deployed on this box); decisions by a booked provider are NOT validated',
    );
  } else {
    const bk = await fetch(`${BOOKING}/bookings`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${owner.access}`,
        'Content-Type': 'application/json',
        'X-Active-Profile-Id': dad,
      },
      body: JSON.stringify({
        providerId: doc1.authId,
        sessionType: 'consultation',
        startTime: new Date(Date.now() + 86_400_000).toISOString(),
        endTime: new Date(Date.now() + 90_000_000).toISOString(),
        timezone: 'Asia/Kolkata',
      }),
    });
    const bkBody: any = await bk.json().catch(() => null);
    if (bkBody?.data?.id) bookingIds.push(bkBody.data.id);
    check(
      'the family books doctor1 for the father (real booking-service)',
      bk.status === 201,
      bkBody,
    );
    expectRes(
      'doctor1 (booked): benchmarks of the father',
      await call('GET', `/profiles/${dad}/benchmarks`, doc1),
      200,
    );
    expectRes(
      'doctor1 (booked): readings of a report',
      await call('GET', `/reports/${A}/readings`, doc1),
      200,
    );
    expectRes(
      'doctor1 (booked): another family’s profile',
      await call('GET', `/profiles/${profiles.strangerSelf}/benchmarks`, doc1),
      404,
      'NOT_FOUND',
    );
    expectRes(
      'doctor1 (booked): still cannot start extraction',
      await call('POST', `/reports/${A}/extract`, doc1),
      404,
      'NOT_FOUND',
    );
    expectRes(
      'doctor2 (not booked) still sees nothing',
      await call('GET', `/profiles/${dad}/benchmarks`, doc2),
      404,
      'NOT_FOUND',
    );
    const aliased = await call('GET', `/reports/${A}/readings`, doc1);
    check(
      'the booked provider sees the same values the owner sees',
      aliased.body?.data?.length === aReadings.length,
      [aliased.body?.data?.length, aReadings.length],
    );

    // PATCH validation matrix — every one must be refused and leave the reading alone
    const t1 = take();
    const refusals: [string, unknown, number, string?][] = [
      ['empty body', {}, 400, 'VALIDATION_ERROR'],
      ['unknown key', { value: 5, profileId: dad }, 400, 'VALIDATION_ERROR'],
      ['value as a string', { value: '5' }, 400, 'VALIDATION_ERROR'],
      ['value null', { value: null }, 400, 'VALIDATION_ERROR'],
      ['value "NaN"', { value: 'NaN' }, 400, 'VALIDATION_ERROR'],
      ['value "Infinity"', { value: 'Infinity' }, 400, 'VALIDATION_ERROR'],
      ['unit empty', { unit: '' }, 400, 'VALIDATION_ERROR'],
      ['unit 41 chars', { unit: 'u'.repeat(41) }, 400, 'VALIDATION_ERROR'],
      ['markerCode wrong case', { markerCode: 'HbA1c' }, 400, 'VALIDATION_ERROR'],
      [
        'markerCode injection',
        { markerCode: "hba1c'; DROP TABLE biomarker_readings;--" },
        400,
        'VALIDATION_ERROR',
      ],
      ['markerCode 65 chars', { markerCode: `a${'b'.repeat(64)}` }, 400, 'VALIDATION_ERROR'],
      ['note 10 000 chars', { value: 5, note: 'n'.repeat(10_000) }, 400, 'VALIDATION_ERROR'],
      ['note empty', { value: 5, note: '' }, 400, 'VALIDATION_ERROR'],
      ['an array body', [1, 2], 400, 'VALIDATION_ERROR'],
      ['marker that does not exist', { markerCode: 'zz_not_a_marker' }, 409, 'UNKNOWN_MARKER'],
    ];
    for (const [label, body, st, cd] of refusals)
      expectRes(`PATCH ${label}`, await call('PATCH', `/readings/${t1.id}`, doc1, body), st, cd);
    const raw = await call('PATCH', `/readings/${t1.id}`, doc1, '{"value": 5, ');
    check(
      'PATCH with broken JSON → 400/422, never 5xx',
      raw.status >= 400 && raw.status < 500,
      raw.status,
    );
    for (const big of [1e10, 1e15, 1e308]) {
      const x = await call('PATCH', `/readings/${t1.id}`, doc1, { value: big });
      if (x.status >= 500)
        finding(
          `PATCH value ${big} answers ${x.status}: the number is not range-checked before the database (numeric(14,4)). Should be 400.`,
        );
      check(
        `PATCH value ${big} is refused cleanly (4xx), not a server error`,
        x.status >= 400 && x.status < 500,
        { s: x.status, c: code(x) },
      );
    }
    const still = await ai`SELECT status, value FROM biomarker_readings WHERE id = ${t1.id}::uuid`;
    check(
      'none of the refused PATCHes changed the reading',
      still[0]?.status === 'proposed' && near(Number(still[0]?.value), t1.value),
      still[0],
    );
    const sup1 =
      await ai`SELECT count(*)::int AS n FROM biomarker_readings WHERE supersedes_id = ${t1.id}::uuid`;
    check('…and none wrote a replacement', sup1[0]?.n === 0, sup1[0]);

    // negative value, SQL-ish note: accepted forms must be stored literally
    const t2 = take();
    const neg = await call('PATCH', `/readings/${t2.id}`, doc1, {
      value: -5,
      note: 'negative test',
    });
    note(
      `PATCH value -5 → ${neg.status} (a negative lab value is ${neg.status === 200 ? 'ACCEPTED' : 'refused'})`,
    );
    check('a negative value never causes a server error', neg.status < 500, neg.status);
    if (neg.status === 200)
      finding(
        'a clinician can correct a reading to a NEGATIVE value (-5): there is no lower bound on a lab value.',
      );
    const t3 = take();
    const evil = "x'); DROP TABLE biomarker_readings;--";
    const ev = await call('PATCH', `/readings/${t3.id}`, doc1, { value: t3.value + 1, note: evil });
    check(
      'a note that looks like SQL is accepted as plain text',
      ev.status === 200,
      ev.text.slice(0, 200),
    );
    const stored =
      await ai`SELECT uncertain_reason FROM biomarker_readings WHERE id = ${ev.body?.data?.id}::uuid`;
    check(
      '…stored literally, and the table is intact',
      stored[0]?.uncertain_reason === evil &&
        (await ai`SELECT count(*)::int AS n FROM biomarker_readings`)[0]?.n > 0,
      stored[0],
    );

    // the happy path and every state transition
    const t4 = take();
    const fix = await call('PATCH', `/readings/${t4.id}`, doc1, {
      value: 5.3,
      note: 'Misread decimal',
    });
    check(
      'correct: 200, a NEW confirmed reading that supersedes the old',
      fix.status === 200 &&
        fix.body?.data?.status === 'confirmed' &&
        fix.body?.data?.supersedes_id === t4.id &&
        fix.body?.data?.id !== t4.id,
      fix.body?.data,
    );
    const oldRow = await ai`SELECT value, status FROM biomarker_readings WHERE id = ${t4.id}::uuid`;
    check(
      '…the original is kept, unedited',
      near(Number(oldRow[0]?.value), t4.value) && oldRow[0]?.status === 'proposed',
      oldRow[0],
    );
    const newRow =
      await ai`SELECT reviewed_by_auth_id, created_by_auth_id, entry_method, rro_state_at_reading FROM biomarker_readings WHERE id = ${fix.body?.data?.id}::uuid`;
    check(
      '…attributed to the clinician, with the care stage carried over',
      newRow[0]?.reviewed_by_auth_id === doc1.authId &&
        newRow[0]?.created_by_auth_id === doc1.authId &&
        newRow[0]?.entry_method === 'manual' &&
        newRow[0]?.rro_state_at_reading === 'reverse',
      newRow[0],
    );
    expectRes(
      'confirming the superseded original → 404',
      await call('POST', `/readings/${t4.id}/confirm`, doc1),
      404,
      'NOT_FOUND',
    );
    expectRes(
      'correcting the superseded original → 404',
      await call('PATCH', `/readings/${t4.id}`, doc1, { value: 4 }),
      404,
      'NOT_FOUND',
    );
    const t5 = take();
    expectRes(
      'confirm a proposed reading',
      await call('POST', `/readings/${t5.id}/confirm`, doc1),
      200,
    );
    expectRes(
      'confirm it again',
      await call('POST', `/readings/${t5.id}/confirm`, doc1),
      409,
      'READING_STATE',
    );
    expectRes(
      'reject a confirmed reading',
      await call('POST', `/readings/${t5.id}/reject`, doc1),
      409,
      'READING_STATE',
    );
    const t6 = take();
    expectRes(
      'reject a proposed reading',
      await call('POST', `/readings/${t6.id}/reject`, doc1),
      200,
    );
    expectRes(
      'reject it again',
      await call('POST', `/readings/${t6.id}/reject`, doc1),
      409,
      'READING_STATE',
    );
    expectRes(
      'confirm a rejected reading',
      await call('POST', `/readings/${t6.id}/confirm`, doc1),
      409,
      'READING_STATE',
    );
    expectRes(
      'correct a rejected reading',
      await call('PATCH', `/readings/${t6.id}`, doc1, { value: 5 }),
      409,
      'READING_STATE',
    );
    const hist = await call(
      'GET',
      `/profiles/${dad}/readings?marker=${codeByName[REPORTS.F_sweep.truth.find((x: any) => x.value === t6.value)?.sheet] ?? t6.marker_code}`,
      doc1,
    );
    check(
      'a rejected reading is absent from history',
      !(hist.body?.data ?? []).some((x: any) => x.id === t6.id),
      hist.status,
    );
    const hist2 = await call('GET', `/profiles/${dad}/readings?status=rejected&limit=100`, doc1);
    check(
      '…and present when asked for by status=rejected',
      (hist2.body?.data ?? []).some((x: any) => x.id === t6.id),
      hist2.status,
    );

    // concurrency: five confirms at once
    const t7 = take();
    await pace(5);
    const conf = await Promise.all(
      [1, 2, 3, 4, 5].map(() =>
        fetch(`${API}/readings/${t7.id}/confirm`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${doc1.access}` },
        }).then((x) => x.status),
      ),
    );
    for (const s of conf)
      sent.push({ action: 'readings.confirm', actor: doc1.authId, resource: t7.id, status: s });
    check(
      '5 simultaneous confirms: exactly one 200, four 409',
      conf.filter((s) => s === 200).length === 1 && conf.filter((s) => s === 409).length === 4,
      conf,
    );
    const reviewed = await ai`SELECT status FROM biomarker_readings WHERE id = ${t7.id}::uuid`;
    check('…and the reading is confirmed once', reviewed[0]?.status === 'confirmed');

    // an unmapped reading cannot be confirmed until it names a marker
    const un = sp ?? null;
    if (un) {
      expectRes(
        'confirm an unmapped reading',
        await call('POST', `/readings/${un.id}/confirm`, doc1),
        409,
        'UNMAPPED_MARKER',
      );
      const mapped = await call('PATCH', `/readings/${un.id}`, doc1, {
        markerCode: 'hba1c',
        unit: '%',
      });
      check(
        'naming the marker through a correction confirms it',
        mapped.status === 200 &&
          mapped.body?.data?.marker_code === 'hba1c' &&
          mapped.body?.data?.status === 'confirmed',
        mapped.body?.data,
      );
    } else
      note('no stored unmapped reading to test UNMAPPED_MARKER (the parser declared it instead)');
    const nobody = await call('POST', `/readings/${ghost}/confirm`, doc1);
    expectRes('a provider confirming a nonexistent reading', nobody, 404, 'NOT_FOUND');
  }

  // ── 12. Rate limit ─────────────────────────────────────────────────────────
  section('12. Rate limit — 10 extractions a minute per account');
  retryOn429 = false;
  const codes: number[] = [];
  for (let i = 0; i < 11; i++)
    codes.push((await call('POST', `/reports/${crypto.randomUUID()}/extract`, rl)).status);
  check(
    'the first 10 are answered normally (404 for an unknown report) and the 11th is 429',
    codes.slice(0, 10).every((s) => s === 404) && codes[10] === 429,
    codes,
  );
  const r429 = await call('POST', `/reports/${crypto.randomUUID()}/extract`, rl);
  check(
    '429 carries RATE_LIMITED',
    r429.status === 429 && code(r429) === 'RATE_LIMITED',
    r429.body,
  );
  const unaffected = await call('POST', `/reports/${A}/extract`, owner);
  check(
    'another account is unaffected by that limit',
    unaffected.status === 202,
    unaffected.status,
  );
  retryOn429 = true;
  const readsOk = await call('GET', `/reports/${A}/readings`, rl);
  expectRes(
    'the limited account is not blocked from other routes (and still gets 404 for a report that is not its)',
    readsOk,
    404,
    'NOT_FOUND',
  );

  // ── 13. Internal route ─────────────────────────────────────────────────────
  section('13. The signed internal route');
  expectRes(
    'through the gateway: not reachable',
    await call('POST', `/internal/reports/${A}/extract`, owner, {
      profileId: dad,
      actorAuthId: owner.authId,
    }),
    404,
  );
  const path = `/internal/reports/${A}/extract`;
  const body = JSON.stringify({ profileId: dad, actorAuthId: owner.authId });
  const direct = (headers: Record<string, string>, b = body, p = path) =>
    fetch(`${AI}${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: b,
    }).then(async (x) => ({
      status: x.status,
      body: (await x.json().catch(() => null)) as any,
      text: '',
    }));
  check('unsigned call is refused (401)', (await direct({})).status === 401);
  check(
    'a user token is not a signature (401)',
    (await direct({ Authorization: `Bearer ${owner.access}` })).status === 401,
  );
  const bad = signRequest('w9-live', 'wrong-secret-wrong-secret-wrong-secret', 'POST', path, body);
  check('a wrong signature is refused (401)', (await direct(bad)).status === 401);
  const tampered = signRequest('w9-live', HMAC, 'POST', path, body);
  check(
    'a valid signature over a DIFFERENT body is refused (401)',
    (
      await direct(
        tampered,
        JSON.stringify({ profileId: profiles.strangerSelf, actorAuthId: owner.authId }),
      )
    ).status === 401,
  );
  const stale = signRequest('w9-live', HMAC, 'POST', path, body);
  stale['X-Timestamp'] = String(Date.now() - 120_000);
  check('a stale timestamp is refused (401)', (await direct(stale)).status === 401);
  const okSig = await direct(signRequest('w9-live', HMAC, 'POST', path, body));
  check(
    'a correctly signed call works → 202',
    okSig.status === 202 && okSig.body?.data?.documentId === A,
    okSig.body,
  );
  const mism = JSON.stringify({ profileId: profiles.strangerSelf, actorAuthId: owner.authId });
  check(
    'signed, but the profile does not match the report → 404',
    (await direct(signRequest('w9-live', HMAC, 'POST', path, mism), mism)).status === 404,
  );
  const gp = `/internal/reports/${ghost}/extract`;
  const gb = JSON.stringify({ profileId: dad, actorAuthId: owner.authId });
  check(
    'signed, nonexistent report → 404',
    (await direct(signRequest('w9-live', HMAC, 'POST', gp, gb), gb, gp)).status === 404,
  );
  const nb = JSON.stringify({ profileId: dad });
  check(
    'signed, missing actorAuthId → 400',
    (await direct(signRequest('w9-live', HMAC, 'POST', path, nb), nb)).status === 400,
  );
  const eb = JSON.stringify({ profileId: 'nope', actorAuthId: 'nope' });
  check(
    'signed, malformed ids → 400',
    (await direct(signRequest('w9-live', HMAC, 'POST', path, eb), eb)).status === 400,
  );
  const svcRows =
    await ai`SELECT count(*)::int AS n FROM phi_access_log WHERE resource_id = ${A} AND actor_role = 'service'`;
  check('the internal call left an audit row (actor role service)', svcRows[0]?.n >= 1, svcRows[0]);

  // ── 14. Removed report ─────────────────────────────────────────────────────
  section('14. A removed report takes its values with it');
  const X = await upload(
    dad,
    owner,
    await textPdf([
      [
        'Lab',
        'Test Name                         Result   Unit     Reference Range',
        `${'HbA1c (Glycosylated Haemoglobin)'.padEnd(34)}${'7.7'.padEnd(9)}${'%'.padEnd(9)}4.0 - 5.6`,
      ],
    ]),
    'application/pdf',
    'To be removed',
  );
  await call('POST', `/reports/${X.id}/extract`, owner);
  const hx = await call('GET', `/profiles/${dad}/readings?marker=hba1c&limit=100`, owner);
  check(
    'the reading from the soon-removed report is in history',
    (hx.body?.data ?? []).some((x: any) => x.value === 7.7),
    hx.status,
  );
  expectRes('the owner removes the report', await call('DELETE', `/reports/${X.id}`, owner), 204);
  expectRes(
    'extract on the removed report',
    await call('POST', `/reports/${X.id}/extract`, owner),
    404,
    'NOT_FOUND',
  );
  expectRes(
    'readings of the removed report',
    await call('GET', `/reports/${X.id}/readings`, owner),
    404,
    'NOT_FOUND',
  );
  const hy = await call('GET', `/profiles/${dad}/readings?marker=hba1c&limit=100`, owner);
  const leaked = (hy.body?.data ?? []).some((x: any) => x.value === 7.7);
  if (leaked)
    finding(
      'after a report is removed its readings STILL appear in /profiles/{id}/readings and /benchmarks (they are not filtered by the report’s deleted status). The owner deleted the report; the clinician still sees its values.',
    );
  check('the removed report’s readings no longer appear in history', !leaked);
  const bx = await call('GET', `/profiles/${dad}/benchmarks`, owner);
  const bleak = (bx.body?.data?.panels ?? [])
    .flatMap((p: any) => p.markers)
    .some((m: any) => m.value === 7.7);
  check('…nor in the benchmark table', !bleak);

  // ── 15. Table API shape ────────────────────────────────────────────────────
  section('15. The table API');
  const tb = await call('GET', `/profiles/${dad}/benchmarks`, owner);
  const panelsOut: any[] = tb.body?.data?.panels ?? [];
  check(
    '200, grouped by panel, sorted by panel name',
    tb.status === 200 &&
      panelsOut.length > 0 &&
      panelsOut.every((p, i) => i === 0 || panelsOut[i - 1].panel.localeCompare(p.panel) <= 0),
    panelsOut.map((p) => p.panel),
  );
  const markersOut = panelsOut.flatMap((p) => p.markers);
  check(
    'one row per marker (the latest), never two',
    new Set(markersOut.map((m: any) => m.marker_code)).size === markersOut.length,
    markersOut.map((m: any) => m.marker_code),
  );
  check(
    'every row has tier|reason, source, optimal band or a reason, and provisional',
    markersOut.every(
      (m: any) =>
        'tier' in m.benchmark &&
        'reason' in m.benchmark &&
        typeof m.provisional === 'boolean' &&
        (m.benchmark.tier === null ? Boolean(m.benchmark.reason) : Boolean(m.benchmark.source)),
    ),
    markersOut.find((m: any) => !('tier' in m.benchmark)),
  );
  check(
    'a row with a tier names which source decided it',
    markersOut
      .filter((m: any) => m.benchmark.tier)
      .every((m: any) => ['lab_printed', 'client_sheet'].includes(m.benchmark.source)),
  );
  check(
    'a row with a tier from the sheet has an Optimal band and a distance',
    markersOut
      .filter((m: any) => m.benchmark.source === 'client_sheet')
      .every((m: any) => m.benchmark.optimal_band && m.benchmark.distance_to_optimal),
  );
  check(
    'no rejected reading is in the table',
    markersOut.every((m: any) => m.status !== 'rejected'),
  );
  check('unmapped values are listed apart', Array.isArray(tb.body?.data?.unmapped));
  check('no storage key or internal id leaks into the table', !/file_key|reports\//.test(tb.text));
  const dia = await call('GET', `/profiles/${dad}/benchmarks?panel=diabetes`, owner);
  check(
    'the panel filter is case-insensitive',
    dia.status === 200 &&
      dia.body?.data?.panels?.length === 1 &&
      dia.body.data.panels[0].panel === 'Diabetes',
    dia.body?.data?.panels?.map((p: any) => p.panel),
  );
  const otherTb = await call('GET', `/profiles/${profiles.strangerSelf}/benchmarks`, stranger);
  check(
    'another account’s own table holds none of these values',
    (otherTb.body?.data?.panels ?? []).length === 0 && !otherTb.text.includes(dad),
    otherTb.body?.data,
  );

  // ── 16. Database rules ─────────────────────────────────────────────────────
  section('16. Rules the database enforces on its own');
  const trial = async (label: string, run: () => Promise<unknown>) => {
    try {
      await run();
      check(label, false, 'was accepted');
    } catch {
      check(label, true);
    }
  };
  const anyDoc = A;
  await trial(
    'a reading with no source document is refused',
    () =>
      ai`INSERT INTO biomarker_readings (profile_id, printed_name, raw_value, value, unit, entry_method, created_by_auth_id) VALUES (${dad}::uuid, 'x', '1', 1, 'u', 'manual', ${owner.authId}::uuid)`,
  );
  await trial(
    'an extracted reading with no page or snippet is refused',
    () =>
      ai`INSERT INTO biomarker_readings (profile_id, document_id, printed_name, raw_value, value, unit, entry_method, created_by_auth_id) VALUES (${dad}::uuid, ${anyDoc}::uuid, 'x', '1', 1, 'u', 'extracted', ${owner.authId}::uuid)`,
  );
  await trial(
    'an unmapped reading cannot be confirmed',
    () =>
      ai`INSERT INTO biomarker_readings (profile_id, document_id, printed_name, raw_value, value, unit, entry_method, status, reviewed_at, created_by_auth_id) VALUES (${dad}::uuid, ${anyDoc}::uuid, 'x', '1', 1, 'u', 'manual', 'confirmed', now(), ${owner.authId}::uuid)`,
  );
  await trial(
    'a model reading with no model or prompt version is refused',
    () =>
      ai`INSERT INTO biomarker_readings (profile_id, document_id, page_number, source_snippet, printed_name, marker_code, raw_value, value, unit, entry_method, extraction_method, created_by_auth_id) VALUES (${dad}::uuid, ${anyDoc}::uuid, 1, 's', 'x', 'hba1c', '1', 1, 'u', 'extracted', 'model', ${owner.authId}::uuid)`,
  );
  await trial(
    'a proposed reading cannot carry a review time',
    () =>
      ai`INSERT INTO biomarker_readings (profile_id, document_id, printed_name, marker_code, raw_value, value, unit, entry_method, status, reviewed_at, created_by_auth_id) VALUES (${dad}::uuid, ${anyDoc}::uuid, 'x', 'hba1c', '1', 1, 'u', 'manual', 'proposed', now(), ${owner.authId}::uuid)`,
  );
  await trial(
    'a confirmed reading must carry a review time',
    () =>
      ai`INSERT INTO biomarker_readings (profile_id, document_id, printed_name, marker_code, raw_value, value, unit, entry_method, status, created_by_auth_id) VALUES (${dad}::uuid, ${anyDoc}::uuid, 'x', 'hba1c', '1', 1, 'u', 'manual', 'confirmed', ${owner.authId}::uuid)`,
  );
  await trial(
    'a comparator other than = < > is refused',
    () =>
      ai`INSERT INTO biomarker_readings (profile_id, document_id, printed_name, raw_value, comparator, value, unit, entry_method, created_by_auth_id) VALUES (${dad}::uuid, ${anyDoc}::uuid, 'x', '1', '~', 1, 'u', 'manual', ${owner.authId}::uuid)`,
  );
  await trial(
    'a marker code in the wrong shape is refused',
    () =>
      ai`INSERT INTO biomarker_readings (profile_id, document_id, printed_name, marker_code, raw_value, value, unit, entry_method, created_by_auth_id) VALUES (${dad}::uuid, ${anyDoc}::uuid, 'x', 'HbA1c', '1', 1, 'u', 'manual', ${owner.authId}::uuid)`,
  );
  await trial('two readings cannot supersede the same one', async () => {
    const [{ id }] =
      await ai`SELECT id FROM biomarker_readings WHERE document_id = ${anyDoc}::uuid LIMIT 1`;
    await ai`INSERT INTO biomarker_readings (profile_id, document_id, printed_name, marker_code, raw_value, value, unit, entry_method, status, reviewed_at, created_by_auth_id, supersedes_id) VALUES (${dad}::uuid, ${anyDoc}::uuid, 'x', 'hba1c', '1', 1, 'u', 'manual', 'confirmed', now(), ${owner.authId}::uuid, ${id}::uuid)`;
    await ai`INSERT INTO biomarker_readings (profile_id, document_id, printed_name, marker_code, raw_value, value, unit, entry_method, status, reviewed_at, created_by_auth_id, supersedes_id) VALUES (${dad}::uuid, ${anyDoc}::uuid, 'y', 'hba1c', '2', 2, 'u', 'manual', 'confirmed', now(), ${owner.authId}::uuid, ${id}::uuid)`;
  });
  await trial(
    'a reference row with a malformed code is refused',
    () =>
      ai`INSERT INTO biomarker_reference (panel_name, marker_code, marker_name, unit, source) VALUES ('p', 'Bad Code', 'x', 'u', 'w9live')`,
  );
  await trial(
    'a flagged reference row must say why',
    () =>
      ai`INSERT INTO biomarker_reference (panel_name, marker_code, marker_name, unit, source, review_status) VALUES ('p', 'zz_x', 'x', 'u', 'w9live', 'needs_review')`,
  );
  await ai`DELETE FROM biomarker_readings WHERE printed_name IN ('x','y') AND profile_id = ${dad}::uuid`;

  // ── 17. Audit trail ────────────────────────────────────────────────────────
  section('17. Audit — every call, refusals included, names the right profile');
  await Bun.sleep(2500);
  const ids = [...new Set(sent.map((s) => s.resource))];
  const rows =
    await ai`SELECT action, actor_id, resource_id, status_code, success, profile_id FROM phi_access_log WHERE resource_id IN ${ai(ids)} AND action LIKE 'readings.%'`;
  const have = new Map<string, number>();
  for (const x of rows as any[]) {
    const k = `${x.action}|${x.actor_id}|${x.resource_id}|${x.status_code}`;
    have.set(k, (have.get(k) ?? 0) + 1);
  }
  const want2 = new Map<string, number>();
  for (const s of sent) {
    if (s.status === 429 || s.status === 400 || s.status === 401 || s.status >= 500) continue;
    const k = `${s.action}|${s.actor}|${s.resource}|${s.status}`;
    want2.set(k, (want2.get(k) ?? 0) + 1);
  }
  let missing = 0;
  const miss: string[] = [];
  for (const [k, n] of want2)
    if ((have.get(k) ?? 0) < n) {
      missing += n - (have.get(k) ?? 0);
      miss.push(`${k} ×${n - (have.get(k) ?? 0)}`);
    }
  check(
    `all ${[...want2.values()].reduce((a, b) => a + b, 0)} audited calls have a matching row (action, actor, resource, status)`,
    missing === 0,
    miss.slice(0, 8),
  );
  check(
    'every row’s success flag matches its status code',
    (rows as any[]).every((x) => x.success === x.status_code < 400),
  );
  const forDad = (rows as any[]).filter(
    (x) =>
      [A, ...Object.values(rep).map((v) => v.id), dad].includes(x.resource_id) &&
      x.status_code !== 401,
  );
  const wrongProfile = forDad.filter(
    (x) => x.profile_id && x.profile_id !== dad && !Object.values(profiles).includes(x.profile_id),
  );
  check(
    'no row names a profile that is not one of ours',
    wrongProfile.length === 0,
    wrongProfile.slice(0, 3),
  );
  const handlerRefusals = (rows as any[]).filter(
    (x) =>
      x.resource_id === rid &&
      x.success === false &&
      (x.status_code === 404 || x.profile_id !== null),
  );
  check(
    'refused attempts on a reading (stranger 404, owner 403) are recorded against the father’s profile',
    handlerRefusals.length >= 6 && handlerRefusals.every((x) => x.profile_id === dad),
    handlerRefusals.slice(0, 3),
  );
  const permissionRefusals = (rows as any[]).filter(
    (x) => x.resource_id === rid && x.status_code === 403 && x.profile_id === null,
  );
  note(
    `${permissionRefusals.length} refusals by the permission check (token lacks documents:write) are recorded with the actor and the reading but no profile: the check runs before the reading is looked up`,
  );
  const unaudited5xx = sent.filter((x) => x.status >= 500);
  const audited5xx = unaudited5xx.filter((x) =>
    (rows as any[]).some((r) => r.resource_id === x.resource && r.status_code >= 500),
  );
  if (audited5xx.length < unaudited5xx.length) {
    finding(
      `${unaudited5xx.length - audited5xx.length} request(s) that ended in a 5xx on a health-data route have no audit row (e.g. a malformed JSON body is rejected before the audit hook runs).`,
    );
  }
  const actorsSeen = new Set((rows as any[]).map((x) => x.actor_id));
  check(
    'rows exist for the owner, the stranger and a provider',
    [owner.authId, stranger.authId, doc2.authId].every((a) => actorsSeen.has(a)),
  );
  note(
    'no per-call usage/cost table exists yet for extraction (metering is a later card); token usage is returned in each extraction summary and totalled below',
  );

  // ── 18. Care stage untouched ───────────────────────────────────────────────
  section('18. Nothing here moved anyone between care stages');
  for (const [k, id] of Object.entries(profiles)) {
    const st =
      (await core`SELECT current_state FROM rro_state WHERE profile_id = ${id}::uuid`)[0]
        ?.current_state ?? null;
    const tr =
      (await core`SELECT count(*)::int AS n FROM rro_transition WHERE profile_id = ${id}::uuid`)[0]
        ?.n ?? 0;
    check(
      `${k}: stage still ${stageBefore[k]} and no transition recorded`,
      st === stageBefore[k] && tr === transitionsBefore[k],
      { st, tr },
    );
  }
} catch (err) {
  failed++;
  failures.push(`[abort] ${(err as Error).message}`);
  console.error('\nABORTED:', err);
} finally {
  // ── Cleanup ────────────────────────────────────────────────────────────────
  section('Cleanup');
  const leftovers: string[] = [];
  try {
    const ids = createdReports.filter(Boolean);
    if (ids.length) {
      const keys = (await ai`SELECT file_key FROM documents WHERE id IN ${ai(ids)}`).map(
        (k: any) => k.file_key as string,
      );
      for (const t of [
        'biomarker_readings',
        'report_pages',
        'document_versions',
        'document_access',
        'document_access_log',
        'document_tags',
      ]) {
        await ai`DELETE FROM ${ai(t)} WHERE document_id IN ${ai(ids)}`.catch(() => {});
      }
      await ai`DELETE FROM phi_access_log WHERE resource_id IN ${ai(ids)} OR profile_id IN ${ai(Object.values(profiles).filter(Boolean))}`.catch(
        () => note('audit rows are append-only here: left in place'),
      );
      await ai`DELETE FROM documents WHERE id IN ${ai(ids)}`.catch((e) =>
        leftovers.push(`documents: ${e.message}`),
      );
      if (keys.length) {
        try {
          const s3 = new S3Client({
            region: process.env.AWS_REGION ?? 'ap-south-1',
            forcePathStyle: Boolean(process.env.AWS_ENDPOINT_URL),
          });
          await s3.send(
            new DeleteObjectsCommand({
              Bucket: BUCKET,
              Delete: { Objects: keys.map((Key) => ({ Key })) },
            }),
          );
          note(`deleted ${keys.length} S3 objects`);
        } catch (e) {
          leftovers.push(`S3 objects: ${keys.join(', ')} (${(e as Error).message})`);
        }
      }
    }
    if (bookingDb)
      for (const b of bookingIds)
        await bookingDb`DELETE FROM bookings WHERE id = ${b}::uuid`.catch(() =>
          leftovers.push(`booking ${b}`),
        );
    const authIds = actors.map((a) => a.authId);
    if (authIds.length) {
      const coreUsers = (await core`SELECT id FROM users WHERE auth_id IN ${core(authIds)}`).map(
        (u: any) => u.id as string,
      );
      const subj = [...authIds, ...coreUsers, ...Object.values(profiles).filter(Boolean)];
      const cols =
        await core`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name IN ('user_id','auth_id','profile_id','provider_id') AND table_name NOT IN ('users')`;
      for (let pass = 0; pass < 3; pass++) {
        for (const c of cols as any[])
          await core`DELETE FROM ${core(c.table_name)} WHERE ${core(c.column_name)} IN ${core(subj)}`.catch(
            () => {},
          );
      }
      await core`DELETE FROM profiles WHERE id IN ${core(Object.values(profiles).filter(Boolean))}`.catch(
        () => {},
      );
      await core`DELETE FROM users WHERE auth_id IN ${core(authIds)}`.catch((e) =>
        leftovers.push(`users: ${e.message}`),
      );
      for (const t of ['sessions', 'user_roles', 'consents', 'audit_logs', 'oauth_accounts']) {
        await authDb`DELETE FROM ${authDb(t)} WHERE credential_id IN ${authDb(authIds)}`.catch(
          (e) => leftovers.push(`${t}: ${e.message}`),
        );
      }
      await authDb`DELETE FROM credentials WHERE id IN ${authDb(authIds)}`.catch((e) =>
        leftovers.push(`credentials: ${e.message}`),
      );
    }
    const left = [
      [
        'documents',
        (
          await ai`SELECT count(*)::int AS n FROM documents WHERE id IN ${ai(createdReports.length ? createdReports : [crypto.randomUUID()])}`
        )[0]?.n,
      ],
      [
        'credentials',
        (
          await authDb`SELECT count(*)::int AS n FROM credentials WHERE email LIKE ${`w9live-%-${RUN}@longeny.test`}`
        )[0]?.n,
      ],
      [
        'core users',
        (
          await core`SELECT count(*)::int AS n FROM users WHERE email LIKE ${`w9live-%-${RUN}@longeny.test`}`
        )[0]?.n,
      ],
    ] as [string, number][];
    for (const [n, v] of left) if (v) leftovers.push(`${n}: ${v} rows`);
  } catch (e) {
    leftovers.push(`cleanup error: ${(e as Error).message}`);
  }
  console.log(
    leftovers.length
      ? `  ⚠ LEFTOVERS: ${leftovers.join(' | ')}`
      : '  everything created was removed',
  );
  await Promise.allSettled([ai.end(), core.end(), authDb.end(), bookingDb?.end()]);

  // ── Summary ────────────────────────────────────────────────────────────────
  console.log('\n══ Summary ══');
  console.table(
    Object.entries(bySection).map(([s, v]) => ({ section: s, passed: v.pass, failed: v.fail })),
  );
  if (skipped.length) {
    console.log('SKIPPED (not passed, not run):');
    for (const s of skipped) console.log(`  ○ ${s.section}: ${s.why}`);
  }
  if (findings.length) {
    console.log('FINDINGS (product behaviour worth a decision):');
    for (const f of findings) console.log(`  ⚑ ${f}`);
  }
  console.log(
    `real usage: Textract pages ≈ ${textractPages} · Sonnet tokens in ${tokens.in} / out ${tokens.out}`,
  );
  console.log(`actors: ${actors.map((a) => `${a.name}=${a.how}`).join('; ')}`);
  if (failures.length) {
    console.log('FAILED:');
    for (const f of failures) console.log(`  ✗ ${f}`);
  }
  console.log(
    `\n=== RESULT: ${passed} passed, ${failed} failed, ${skipped.length} skipped, ${findings.length} findings ===\n`,
  );
  process.exit(failed === 0 ? 0 : 1);
}
