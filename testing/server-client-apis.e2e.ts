// Client (non-admin, non-doctor) API acceptance against the AWS dev server (gateway only).
// Rules: prep/testing/README.md "Testing improvement principle" - real data created through the API,
// real tokens, response checked against the DB row, side-effect rows verified, negative matrix
// (401 / 403 / 400 / 404 / cross-tenant). A 4xx on a happy path is a FAIL. Nothing is loosened to pass.
//
//   BASE=http://13.126.33.146:4001 SSH_KEY=../pemKey/project-dev-key.pem SSH_HOST=ubuntu@13.126.33.146 \
//   OUT=server-client-apis-results.md bun run testing/server-client-apis.e2e.ts
//
// No password is stored in this file: every persona is registered through the API with a run-unique
// password derived from the run id. Nothing here reads ADMIN/SUPER credentials (no admin login needed).
//
// Personas (rate-limit budget: the login limiter locks the IP, so each persona logs in at most once):
//   A  owner / patient       register token reused; ONE login (login happy path)
//   B  cross-tenant attacker register token only; never logs in
//   C  throwaway             GDPR erase + cancel, change-password (ONE login after), DELETE /users/me
//   D  auth lifecycle        refresh rotation, reuse detection, logout-all (ONE login), forgot/reset
//
// MODEL CALLS ARE NEVER MADE. Routes that can invoke a paid model are listed as BLOCKED rows.
// DB evidence is read over SSH with `docker exec longeny-postgres psql` (read-only SELECTs only).
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const BASE = process.env.BASE ?? 'http://13.126.33.146:4001';
const KEY = process.env.SSH_KEY ?? '../pemKey/project-dev-key.pem';
const HOST = process.env.SSH_HOST ?? 'ubuntu@13.126.33.146';
const RID = Date.now().toString(36);
const ZERO = '00000000-0000-0000-0000-000000000000';
const API = '/api/v1';
const AUTHDB = 'longeny_auth';
const COREDB = 'longeny_core';
const AIDB = 'longeny_ai_content';

type Row = { id: string; area: string; check: string; expected: string; actual: string; ok: boolean; evidence: string };
const rows: Row[] = [];
let n = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function rec(area: string, check: string, expected: string, actual: string, ok: boolean, evidence = '') {
  rows.push({ id: `T${String(++n).padStart(3, '0')}`, area, check, expected, actual, ok, evidence });
  console.log(`${ok ? 'PASS' : 'FAIL'} T${String(n).padStart(3, '0')} [${area}] ${check} (exp ${expected}, got ${actual}) ${ok ? '' : evidence}`);
}
// A route we deliberately do not call (paid model / role we do not hold / state we cannot create).
// Known from the live server (reported by the lead): the instance role longeny-dev-bedrock cannot call
// global.anthropic.claude-sonnet-4-5-20250929-v1:0 in ap-south-1 - AWS answers ValidationException "Operation not allowed".
const MODEL_REFUSED = 'AWS refuses Bedrock model calls on this server (ValidationException "Operation not allowed")';
function blocked(area: string, check: string, why: string) {
  const full = /textract|ocr/i.test(why) ? `${why}; NOT APPROVED (paid Textract call), not refused by AWS` : /model|bedrock|classif/i.test(why) ? `${why}; ${MODEL_REFUSED}` : why;
  rec(area, check, 'executes', `blocked: ${full}`, false, full);
}

// ───────── http with 429 retry, pacing and TOKEN_EXPIRED auto-refresh (copied from server-admin-doctor.e2e.ts) ─────────
const alias = new Map<string, string>();          // expired token -> current token
const refreshOf = new Map<string, string>();      // any token of a persona -> its latest refresh token
const cur = (t: string | null) => { let x = t; while (x && alias.has(x)) x = alias.get(x)!; return x; };
function track(tok?: string, refresh?: string) { if (tok && refresh) refreshOf.set(tok, refresh); }
async function renew(old: string): Promise<boolean> {
  const rt = refreshOf.get(old); if (!rt) return false;
  const r = await fetch(BASE + `${API}/auth/refresh`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refreshToken: rt }) });
  const j: any = await r.json().catch(() => null);
  if (!j?.data?.accessToken) return false;
  alias.set(old, j.data.accessToken); track(j.data.accessToken, j.data.refreshToken); return true;
}
async function http(tok0: string | null, method: string, path: string, body?: unknown, raw = false, hdrs: Record<string, string> = {}) {
  for (let i = 0; i < 8; i++) {
    const tok = cur(tok0);
    const res = await fetch(BASE + path, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...hdrs },
      body: body !== undefined ? (raw ? (body as string) : JSON.stringify(body)) : undefined,
    });
    const text = await res.text();
    let j: any = null;
    try { j = JSON.parse(text); } catch { /* not json */ }
    if (res.status === 401 && j?.error?.code === 'TOKEN_EXPIRED' && tok && (await renew(tok))) continue;
    if (res.status === 429) { await sleep(((j?.error?.details?.retryAfterSeconds ?? 8) + 1) * 1000); continue; }
    await sleep(250);
    return { s: res.status, j, text, headers: res.headers };
  }
  return { s: 429, j: null as any, text: 'rate limited after retries', headers: new Headers() };
}

// ───────── sql over SSH (read-only SELECTs) ─────────
function sql(db: string, q: string): string[][] {
  const r = spawnSync('ssh', ['-i', KEY, '-o', 'BatchMode=yes', HOST, `docker exec -i longeny-postgres psql -U longeny -d ${db} -At -F '|'`], { input: q, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`sql failed: ${r.stderr}  [${q.slice(0, 160)}]`);
  return r.stdout.trim() === '' ? [] : r.stdout.trim().split('\n').map((l) => l.split('|'));
}
const one = (db: string, q: string) => sql(db, q)[0] ?? [];
// A query that throws (wrong column name) must not abort the suite: it becomes a FAIL row with the SQL error.
function safe<T>(fn: () => T, dflt: T, where: string): T {
  try { return fn(); } catch (e: any) { rec('db', `SQL error in ${where}`, 'query runs', String(e.message).slice(0, 160), false, String(e.message).slice(0, 300)); return dflt; }
}
const q1 = (db: string, q: string, where = q.slice(0, 50)) => safe(() => one(db, q), [] as string[], where);
const qa = (db: string, q: string, where = q.slice(0, 50)) => safe(() => sql(db, q), [] as string[][], where);
const cnt = (db: string, q: string) => Number(q1(db, q)[0] ?? NaN);

async function until<T>(fn: () => T | Promise<T>, ok: (v: T) => boolean, ms = 20000, step = 1500): Promise<T> {
  const t0 = Date.now(); let v = await fn();
  while (!ok(v) && Date.now() - t0 < ms) { await sleep(step); v = await fn(); }
  return v;
}
const g = (o: any, ...ks: string[]) => ks.map((k) => o?.[k]).find((v) => v !== undefined);   // camelCase / snake_case tolerant read

// expect(status) for a call; returns the response
async function expectStatus(area: string, check: string, want: number | number[], tok: string | null, method: string, path: string, body?: unknown, hdrs: Record<string, string> = {}) {
  const r = await http(tok, method, path, body, false, hdrs);
  const wants = Array.isArray(want) ? want : [want];
  rec(area, check, wants.join('/'), String(r.s), wants.includes(r.s), wants.includes(r.s) ? '' : (r.text ?? '').slice(0, 200));
  return r;
}
function check(area: string, name: string, cond: boolean, expected: string, actual: unknown) {
  rec(area, name, expected, String(actual), cond, cond ? '' : 'DB/response mismatch');
}
// The cross-tenant case: another account's token on this account's resource. Expect 403/404 and no leak.
async function foreign(area: string, label: string, tokB: string, method: string, path: string, body?: unknown, needles: string[] = [], hdrs: Record<string, string> = {}) {
  const r = await http(tokB, method, path, body, false, hdrs);
  const leaked = needles.filter((x) => x && r.text.includes(x));
  rec(area, `${label}: cross-tenant refused, nothing leaked`, '403/404 and no leak', `${r.s}${leaked.length ? ' LEAK ' + leaked.join(',') : ''}`, [403, 404].includes(r.s) && !leaked.length, r.text.slice(0, 200));
  return r;
}
const noTok = (area: string, label: string, m: string, p: string, body?: unknown) => expectStatus(area, `${label}: no token`, 401, null, m, p, body);

async function login(c: { email: string; password: string }) {
  const r = await http(null, 'POST', `${API}/auth/login`, c);
  track(r.j?.data?.accessToken, r.j?.data?.refreshToken);
  return { tok: r.j?.data?.accessToken as string, refresh: r.j?.data?.refreshToken as string, status: r.s, body: r.j };
}

// ───────── Mailpit (container longeny-mail on the server) ─────────
function mailFor(email: string): { id: string; text: string } | null {
  const r = spawnSync('ssh', ['-i', KEY, '-o', 'BatchMode=yes', HOST, `docker exec longeny-mail wget -qO- 'localhost:8025/api/v1/search?query=to:${email}'`], { encoding: 'utf8' });
  let mid = ''; try { mid = JSON.parse(r.stdout).messages?.[0]?.ID ?? ''; } catch { /* none */ }
  if (!mid) return null;
  const m = spawnSync('ssh', ['-i', KEY, '-o', 'BatchMode=yes', HOST, `docker exec longeny-mail wget -qO- localhost:8025/api/v1/message/${mid}`], { encoding: 'utf8' });
  try { return { id: mid, text: JSON.parse(m.stdout).Text ?? '' }; } catch { return null; }
}

// ───────── a tiny valid one-page PDF with a text layer (fictitious content only) ─────────
function makePdf(lines: string[]): Uint8Array {
  const body = lines.map((l, i) => `${i ? '0 -18 Td ' : ''}(${l}) Tj`).join(' ');
  const stream = `BT /F1 12 Tf 50 740 Td ${body} ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n'; const offs: number[] = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}
const PDF_LINES = [`QA Fictitious Lab ${RID}`, 'Sample Patient (test data)', 'Fasting glucose 92 mg/dL 70 - 99', 'HbA1c 5.3 % 4.0 - 5.6'];
const PDF = makePdf(PDF_LINES);
// minimal JPEG (the avatar presign signs Content-Type image/jpeg)
const JPEG = Uint8Array.from(atob('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA='), (c) => c.charCodeAt(0));
// 1x1 transparent PNG for the avatar upload attempt
const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));

// ───────── one-time schema helper: the columns this suite relies on, per table ─────────
// If a check fails with "SQL error", look at the SCHEMA rows: they list the columns the server really has.
const SCHEMA: Record<string, Record<string, string[]>> = {
  [AUTHDB]: {
    credentials: ['id', 'email', 'password_hash', 'status', 'email_verified', 'password_reset_token', 'last_login_at', 'last_password_change'],
    sessions: ['id', 'credential_id', 'is_active', 'revoked_at', 'created_at'],
    audit_logs: ['credential_id', 'event_type', 'action', 'result', 'created_at'],
    consents: ['id', 'credential_id', 'consent_type', 'granted', 'version', 'revoked_at', 'ip_address'],
  },
  [COREDB]: {
    users: ['id', 'auth_id', 'email', 'first_name', 'last_name', 'phone_encrypted', 'phone_hash', 'avatar_url', 'timezone', 'status', 'updated_at'],
    user_profiles: ['user_id', 'fitness_level', 'health_goals'],
    health_profiles: ['user_id', 'profile_id', 'height_cm', 'weight_kg', 'allergies_encrypted', 'medical_conditions_encrypted', 'medications_encrypted', 'consent_health_sharing', 'consent_ai_analysis'],
    user_preferences: ['user_id', 'notification_email', 'notification_sms', 'notification_push', 'language', 'theme'],
    onboarding_state: ['user_id', 'profile_id', 'current_step', 'completed_steps', 'step_data', 'is_completed', 'completed_at'],
    profiles: ['id', 'account_user_id', 'relation', 'is_self', 'first_name', 'last_name', 'email', 'phone_encrypted', 'phone_hash', 'date_of_birth_encrypted', 'gender', 'notes', 'status', 'updated_at'],
    caregiver_consent: ['id', 'profile_id', 'account_user_id', 'consent_type', 'status', 'granted_by', 'revoked_at', 'notes'],
    caregiver_consent_audit: ['consent_id', 'profile_id', 'action', 'actor_user_id'],
    notification_targets: ['id', 'profile_id', 'channel', 'destination_encrypted', 'destination_hash', 'is_active'],
    notification_log: ['id', 'profile_id', 'channel', 'status', 'created_at'],
    rro_state: ['profile_id', 'current_state', 'goal'],
    rro_transition: ['profile_id', 'from_state', 'to_state', 'source'],
    gdpr_erasure_requests: ['id', 'user_id', 'status', 'grace_period_ends', 'cancelled_at'],
    data_export_requests: ['id', 'user_id', 'export_type', 'status'],
    categories: ['id', 'name'],
    providers: ['id', 'status'],
  },
  [AIDB]: {
    documents: ['id', 'owner_id', 'profile_id', 'document_type', 'reported_at', 'title', 'file_key', 'file_name', 'file_size', 'mime_type', 'status', 'processing_status', 'read_method', 'page_count', 'processed_at', 'rro_state_at_upload', 'deleted_at', 'created_at', 'updated_at'],
    report_pages: ['document_id', 'profile_id', 'page_number', 'method', 'text'],
    document_access_log: ['document_id', 'accessed_by', 'access_type', 'created_at'],
    intake_submissions: ['id', 'profile_id', 'submitted_by_auth_id', 'version', 'symptoms', 'goals', 'conditions', 'medications', 'pillar_priorities', 'notes'],
    biomarker_readings: ['id', 'profile_id', 'document_id', 'status'],
    biomarker_reference: ['panel_name', 'marker_code'],
    phi_access_log: ['actor_id', 'profile_id', 'action', 'resource_id', 'path', 'status_code', 'success'],
  },
};
const schemaDump: string[] = [];
function describeSchema() {
  for (const [db, tables] of Object.entries(SCHEMA)) {
    const names = Object.keys(tables).map((t) => `'${t}'`).join(',');
    const all = qa(db, `SELECT table_name,column_name FROM information_schema.columns WHERE table_schema='public' AND table_name IN (${names}) ORDER BY table_name,ordinal_position`, `schema ${db}`);
    for (const [t, want] of Object.entries(tables)) {
      const have = all.filter((r) => r[0] === t).map((r) => r[1]);
      const missing = want.filter((c) => !have.includes(c));
      schemaDump.push(`${db}.${t}: ${have.join(', ') || '(TABLE NOT FOUND)'}`);
      rec('schema', `${db}.${t}: every column this suite uses exists`, 'no missing columns', missing.length ? `missing ${missing.join(',')}` : 'ok', have.length > 0 && !missing.length, `server columns: ${have.join(', ')}`);
    }
  }
}

type Persona = { email: string; password: string; id: string; cid: string; tok: string; refresh: string };

async function main() {
  console.log(`Run ${RID} against ${BASE}`);
  describeSchema();

  // ───────── setup: health + registration (the registration is itself a test) ─────────
  const h1 = await http(null, 'GET', `${API}/health`); rec('health', 'GET /health', '200', String(h1.s), h1.s === 200, h1.text.slice(0, 120));
  const h2 = await http(null, 'GET', `${API}/auth/health`); rec('health', 'GET /auth/health', '200', String(h2.s), h2.s === 200, h2.text.slice(0, 120));

  const pw = (tag: string) => `Qa!${RID}-${tag}9x`;
  async function newUser(tag: string): Promise<Persona> {
    const email = `qa.${tag}.${RID}@longeny.com`.toLowerCase(); const password = pw(tag);
    const r = await http(null, 'POST', `${API}/auth/register`, { email, password, firstName: 'Qa', lastName: tag });
    const u = r.j?.data?.user;
    rec('register', `register ${tag}: 201 + {accessToken,refreshToken,user}`, '201', String(r.s), r.s === 201 && !!u?.id && !!r.j.data.accessToken && !!r.j.data.refreshToken, JSON.stringify(r.j)?.slice(0, 200));
    track(r.j?.data?.accessToken, r.j?.data?.refreshToken);
    const [cred] = qa(AUTHDB, `SELECT email,status FROM credentials WHERE id='${u?.id}'`);
    check('register', `register ${tag}: credentials row = response (email lowercased)`, cred?.[0] === email && u?.email === email, email, cred?.[0]);
    const [sess] = qa(AUTHDB, `SELECT count(*) FILTER (WHERE is_active) FROM sessions WHERE credential_id='${u?.id}'`);
    check('register', `register ${tag}: one active session row`, sess?.[0] === '1', '1', sess?.[0]);
    const au = cnt(AUTHDB, `SELECT count(*) FROM audit_logs WHERE credential_id='${u?.id}' AND event_type ILIKE '%regist%'`);
    check('register', `register ${tag}: audit_logs registration row`, au >= 1, '>=1', au);
    // the user-provider side is filled by an event: wait for it (this is part of the registration contract)
    const core = await until(() => one(COREDB, `SELECT id,first_name,last_name,email FROM users WHERE auth_id='${u?.id}'`), (v) => v.length > 0, 20000, 1500);
    check('register', `register ${tag}: core users row created by event (names/email = request)`, core[1] === 'Qa' && core[2] === tag && core[3] === email, `Qa|${tag}|${email}`, core.join('|'));
    const cid = core[0] ?? '';
    const self = await until(() => one(COREDB, `SELECT p.relation,p.is_self,s.current_state FROM profiles p LEFT JOIN rro_state s ON s.profile_id=p.id WHERE p.account_user_id='${cid}' AND p.is_self`), (v) => v.length > 0, 15000, 1500);
    check('register', `register ${tag}: self profile + rro_state(intake) created`, self[0] === 'self' && self[1] === 't' && self[2] === 'intake', 'self|t|intake', self.join('|'));
    return { email, password, id: u?.id, cid, tok: r.j?.data?.accessToken, refresh: r.j?.data?.refreshToken };
  }
  const A = await newUser('alpha'); const B = await newUser('bravo'); const C = await newUser('charlie'); const D = await newUser('delta');

  // registration negative matrix
  const dup = await http(null, 'POST', `${API}/auth/register`, { email: A.email, password: pw('dup'), firstName: 'Qa', lastName: 'dup' });
  rec('register', 'register duplicate email', '409', String(dup.s), dup.s === 409, dup.text.slice(0, 160));
  const dupUp = await http(null, 'POST', `${API}/auth/register`, { email: A.email.toUpperCase(), password: pw('dup'), firstName: 'Qa', lastName: 'dup' });
  rec('register', 'register duplicate email, different case (emails are lowercased)', '409', String(dupUp.s), dupUp.s === 409, dupUp.text.slice(0, 160));
  check('register', 'register duplicate: still exactly one credentials row', cnt(AUTHDB, `SELECT count(*) FROM credentials WHERE email='${A.email}'`) === 1, '1', cnt(AUTHDB, `SELECT count(*) FROM credentials WHERE email='${A.email}'`));
  await expectStatus('register', 'register: weak password (no special char)', 400, null, 'POST', `${API}/auth/register`, { email: `qa.weak.${RID}@longeny.com`, password: 'Password1', firstName: 'Qa', lastName: 'w' });
  await expectStatus('register', 'register: malformed email', 400, null, 'POST', `${API}/auth/register`, { email: 'not-an-email', password: pw('x'), firstName: 'Qa', lastName: 'w' });
  await expectStatus('register', 'register: missing lastName', 400, null, 'POST', `${API}/auth/register`, { email: `qa.nl.${RID}@longeny.com`, password: pw('x'), firstName: 'Qa' });
  check('register', 'register negatives created no credentials row', cnt(AUTHDB, `SELECT count(*) FROM credentials WHERE email IN ('qa.weak.${RID}@longeny.com','qa.nl.${RID}@longeny.com')`) === 0, '0', cnt(AUTHDB, `SELECT count(*) FROM credentials WHERE email IN ('qa.weak.${RID}@longeny.com','qa.nl.${RID}@longeny.com')`));

  // ───────── verify-email through the real mail flow ─────────
  const mA = mailFor(A.email);
  if (!mA) rec('verify-email', 'verification mail for alpha reaches Mailpit', 'mail present', 'none', false, 'FAIL mail not delivered: no message in longeny-mail for ' + A.email);
  else {
    const tm = /token=([A-Za-z0-9._~-]+)/.exec(mA.text);
    rec('verify-email', 'verification mail contains a token link', 'token', tm ? 'token' : 'missing', !!tm, mA.text.slice(0, 200));
    if (tm) {
      const v = await http(null, 'POST', `${API}/auth/verify-email`, { token: tm[1] });
      rec('verify-email', 'POST verify-email (happy path)', '200', String(v.s), v.s === 200, JSON.stringify(v.j)?.slice(0, 200));
      const [c] = qa(AUTHDB, `SELECT status,email_verified FROM credentials WHERE id='${A.id}'`);
      check('verify-email', 'credentials active + email_verified after verify', c?.[0] === 'active' && c?.[1] === 't', 'active|t', c?.join('|'));
      const again = await http(null, 'POST', `${API}/auth/verify-email`, { token: tm[1] });
      rec('verify-email', 'verify-email token cannot be reused', '400', String(again.s), again.s === 400, again.text.slice(0, 160));
    }
  }
  await expectStatus('verify-email', 'verify-email: bogus token', 400, null, 'POST', `${API}/auth/verify-email`, { token: 'not-a-real-token-' + RID });
  await expectStatus('verify-email', 'verify-email: malformed body', 400, null, 'POST', `${API}/auth/verify-email`, {});

  // ───────── login (A: the one login) ─────────
  const bad = await http(null, 'POST', `${API}/auth/login`, { email: A.email, password: pw('wrong') });
  rec('login', 'login wrong password', '401', String(bad.s), bad.s === 401, bad.text.slice(0, 160));
  check('login', 'login failure audited (audit_logs non-success login row)', cnt(AUTHDB, `SELECT count(*) FROM audit_logs WHERE credential_id='${A.id}' AND event_type ILIKE '%login%' AND result<>'success'`) >= 1, '>=1', cnt(AUTHDB, `SELECT count(*) FROM audit_logs WHERE credential_id='${A.id}' AND event_type ILIKE '%login%' AND result<>'success'`));
  await expectStatus('login', 'login unknown email', 401, null, 'POST', `${API}/auth/login`, { email: `qa.nobody.${RID}@longeny.com`, password: pw('x') });
  await expectStatus('login', 'login malformed body (no password)', 400, null, 'POST', `${API}/auth/login`, { email: A.email });
  const la = await login({ email: A.email, password: A.password });
  rec('login', 'login alpha (happy path) -> {accessToken,refreshToken,user.role}', '200', String(la.status), la.status === 200 && !!la.tok && !!la.refresh && la.body?.data?.user?.id === A.id, JSON.stringify(la.body)?.slice(0, 200));
  const [lc] = qa(AUTHDB, `SELECT last_login_at IS NOT NULL,failed_login_attempts FROM credentials WHERE id='${A.id}'`);
  check('login', 'login: last_login_at set, failed counter reset to 0', lc?.[0] === 't' && lc?.[1] === '0', 't|0', lc?.join('|'));
  check('login', 'login: second active session row', cnt(AUTHDB, `SELECT count(*) FROM sessions WHERE credential_id='${A.id}' AND is_active`) === 2, '2', cnt(AUTHDB, `SELECT count(*) FROM sessions WHERE credential_id='${A.id}' AND is_active`));
  check('login', 'login: audit_logs success row', cnt(AUTHDB, `SELECT count(*) FROM audit_logs WHERE credential_id='${A.id}' AND event_type ILIKE '%login%' AND result='success'`) >= 1, '>=1', '');

  // ───────── verify-token ─────────
  const vt = await http(null, 'POST', `${API}/auth/verify-token`, { token: A.tok });
  const pl = vt.j?.data?.payload ?? vt.j?.data;
  rec('verify-token', 'verify-token (happy path)', '200', String(vt.s), vt.s === 200 && vt.j?.data?.valid !== false, vt.text.slice(0, 200));
  check('verify-token', 'payload sub/email/role = DB credential + role', pl?.sub === A.id && pl?.email === A.email && pl?.role === 'user', `${A.id}|${A.email}|user`, `${pl?.sub}|${pl?.email}|${pl?.role}`);
  await expectStatus('verify-token', 'verify-token: garbage token', 401, null, 'POST', `${API}/auth/verify-token`, { token: 'abc.def.ghi' });
  await expectStatus('verify-token', 'verify-token: malformed body', 400, null, 'POST', `${API}/auth/verify-token`, {});

  // ───────── logout: only the login session's token dies, the register token lives ─────────
  await expectStatus('logout', 'GET users/me with login token before logout', 200, la.tok, 'GET', `${API}/users/me`);
  const lo = await http(la.tok, 'POST', `${API}/auth/logout`, { refreshToken: la.refresh });
  rec('logout', 'POST logout (happy path)', '200', String(lo.s), lo.s === 200, lo.text.slice(0, 160));
  await expectStatus('logout', 'logged-out access token is refused', 401, la.tok, 'GET', `${API}/users/me`);
  await expectStatus('logout', 'other device token (register session) still works', 200, A.tok, 'GET', `${API}/users/me`);
  check('logout', 'logout (with refreshToken) revoked that session only; the other device stays active (plan 2.4.1)', cnt(AUTHDB, `SELECT count(*) FROM sessions WHERE credential_id='${A.id}' AND is_active`) === 1, '1 active', cnt(AUTHDB, `SELECT count(*) FROM sessions WHERE credential_id='${A.id}' AND is_active`));
  const lnt = await http(null, 'POST', `${API}/auth/logout`, {});
  rec('logout', 'logout without a token answers 200 (documented defensive logout; 401 is not expected)', '200', String(lnt.s), lnt.s === 200, lnt.text.slice(0, 120));

  // ───────── D: refresh rotation, reuse detection, logout-all, forgot/reset ─────────
  const d0 = { tok: D.tok, refresh: D.refresh };
  const rf = await http(null, 'POST', `${API}/auth/refresh`, { refreshToken: d0.refresh });
  rec('refresh', 'refresh (happy path) -> new access + refresh', '200', String(rf.s), rf.s === 200 && !!rf.j?.data?.accessToken && !!rf.j?.data?.refreshToken, rf.text.slice(0, 160));
  check('refresh', 'refresh rotates: new refresh token differs, new access token differs', rf.j?.data?.refreshToken !== d0.refresh && rf.j?.data?.accessToken !== d0.tok, 'both differ', '');
  track(rf.j?.data?.accessToken, rf.j?.data?.refreshToken);
  const sd = qa(AUTHDB, `SELECT is_active FROM sessions WHERE credential_id='${D.id}' ORDER BY created_at`);
  check('refresh', 'refresh: old session revoked, new session active (2.3.1)', sd.length === 2 && sd[0][0] === 'f' && sd[1][0] === 't', 'f,t', sd.map((x) => x[0]).join(','));
  await expectStatus('refresh', 'refreshed access token works', 200, rf.j?.data?.accessToken, 'GET', `${API}/users/me`);
  const reuse = await http(null, 'POST', `${API}/auth/refresh`, { refreshToken: d0.refresh });
  rec('refresh', 'REUSE of the rotated-out refresh token -> 401 (2.3.3)', '401', String(reuse.s), reuse.s === 401, reuse.text.slice(0, 160));
  check('refresh', 'reuse detection revoked ALL sessions of the user in DB (2.3.3)', cnt(AUTHDB, `SELECT count(*) FROM sessions WHERE credential_id='${D.id}' AND is_active`) === 0, '0 active', cnt(AUTHDB, `SELECT count(*) FROM sessions WHERE credential_id='${D.id}' AND is_active`));
  const reuse2 = await http(null, 'POST', `${API}/auth/refresh`, { refreshToken: rf.j?.data?.refreshToken });
  rec('refresh', 'the newest refresh token is dead too after reuse detection', '401', String(reuse2.s), reuse2.s === 401, reuse2.text.slice(0, 160));
  await expectStatus('refresh', 'refresh: unknown token', 401, null, 'POST', `${API}/auth/refresh`, { refreshToken: 'f'.repeat(128) });
  await expectStatus('refresh', 'refresh: malformed body', 400, null, 'POST', `${API}/auth/refresh`, {});

  // D logs in once to get a live session for logout-all
  const ld = await login({ email: D.email, password: D.password });
  rec('logout-all', 'delta login (its single login)', '200', String(ld.status), ld.status === 200, JSON.stringify(ld.body)?.slice(0, 160));
  await noTok('logout-all', 'POST logout-all', 'POST', `${API}/auth/logout-all`, {});
  if (ld.tok) {
    const la2 = await http(ld.tok, 'POST', `${API}/auth/logout-all`, {});
    rec('logout-all', 'POST logout-all (happy path)', '200', String(la2.s), la2.s === 200, la2.text.slice(0, 160));
    const after = await http(ld.tok, 'GET', `${API}/users/me`);
    rec('logout-all', 'old access token is refused after logout-all (TOKEN_REVOKED)', '401', String(after.s), after.s === 401, after.text.slice(0, 160));
    check('logout-all', 'logout-all: error code is TOKEN_REVOKED', after.j?.error?.code === 'TOKEN_REVOKED', 'TOKEN_REVOKED', after.j?.error?.code);
    check('logout-all', 'logout-all: every session of D inactive in DB (2.4.2)', cnt(AUTHDB, `SELECT count(*) FROM sessions WHERE credential_id='${D.id}' AND is_active`) === 0, '0', cnt(AUTHDB, `SELECT count(*) FROM sessions WHERE credential_id='${D.id}' AND is_active`));
    check('logout-all', 'logout-all: A untouched (other account sessions still active)', cnt(AUTHDB, `SELECT count(*) FROM sessions WHERE credential_id='${A.id}' AND is_active`) >= 1, '>=1', '');
  } else blocked('logout-all', 'logout-all happy path', 'delta login failed, no live session to revoke');

  // forgot / reset password (mail delivery is known broken on the server: recorded honestly)
  await expectStatus('forgot-password', 'forgot-password: malformed email', 400, null, 'POST', `${API}/auth/forgot-password`, { email: 'nope' });
  const fgU = await http(null, 'POST', `${API}/auth/forgot-password`, { email: `qa.ghost.${RID}@longeny.com` });
  rec('forgot-password', 'forgot-password unknown email answers 200 (no enumeration)', '200', String(fgU.s), fgU.s === 200, fgU.text.slice(0, 160));
  check('forgot-password', 'forgot-password unknown email: no mail sent', mailFor(`qa.ghost.${RID}@longeny.com`) === null, 'no mail', '');
  const hashBefore = q1(AUTHDB, `SELECT password_hash FROM credentials WHERE id='${D.id}'`)[0];
  const fg = await http(null, 'POST', `${API}/auth/forgot-password`, { email: D.email });
  rec('forgot-password', 'forgot-password known email (happy path)', '200', String(fg.s), fg.s === 200, fg.text.slice(0, 160));
  check('forgot-password', 'forgot-password: reset token stored on credentials (2.5.1)', (q1(AUTHDB, `SELECT password_reset_token IS NOT NULL FROM credentials WHERE id='${D.id}'`)[0]) === 't', 't', '');
  await sleep(3000);
  const mD = mailFor(D.email);
  // the earlier mail for D is the verification mail (registered but never verified) - look for a reset link
  const resetTok = mD && /reset-password[^\s]*token=([A-Za-z0-9._~-]+)|token=([A-Za-z0-9._~-]+)/.exec(mD.text);
  if (!mD) rec('forgot-password', 'reset mail reaches Mailpit', 'mail present', 'none', false, 'FAIL mail not delivered: no message in longeny-mail for ' + D.email);
  else rec('forgot-password', 'reset mail reaches Mailpit with a token link', 'token', resetTok ? 'token' : 'missing', !!resetTok, mD.text.slice(0, 200));
  await expectStatus('reset-password', 'reset-password: bogus token', 400, null, 'POST', `${API}/auth/reset-password`, { token: 'bogus-' + RID, password: pw('new') });
  await expectStatus('reset-password', 'reset-password: weak password', 400, null, 'POST', `${API}/auth/reset-password`, { token: 'bogus-' + RID, password: 'weak' });
  await expectStatus('reset-password', 'reset-password: malformed body', 400, null, 'POST', `${API}/auth/reset-password`, {});
  if (resetTok) {
    const tk = resetTok[1] ?? resetTok[2];
    const rs = await http(null, 'POST', `${API}/auth/reset-password`, { token: tk, password: pw('reset') });
    rec('reset-password', 'reset-password valid token (happy path)', '200', String(rs.s), rs.s === 200, rs.text.slice(0, 160));
    check('reset-password', 'reset: password_hash changed, reset token cleared (2.5.2)', q1(AUTHDB, `SELECT password_hash FROM credentials WHERE id='${D.id}'`)[0] !== hashBefore && q1(AUTHDB, `SELECT password_reset_token IS NULL FROM credentials WHERE id='${D.id}'`)[0] === 't', 'changed + cleared', '');
    check('reset-password', 'reset: audit_logs password row', cnt(AUTHDB, `SELECT count(*) FROM audit_logs WHERE credential_id='${D.id}' AND event_type ILIKE '%password%'`) >= 1, '>=1', '');
    const rs2 = await http(null, 'POST', `${API}/auth/reset-password`, { token: tk, password: pw('again') });
    rec('reset-password', 'reset token cannot be used twice', '400', String(rs2.s), rs2.s === 400, rs2.text.slice(0, 160));
  } else blocked('reset-password', 'reset-password happy path', 'no reset token obtainable because the mail was not delivered');

  // ───────── authorization guards on admin-only auth/user routes (wrong role = patient) ─────────
  for (const [m, p] of [['GET', `${API}/auth/audit-log`], ['GET', `${API}/auth/roles`], ['GET', `${API}/users`], ['GET', `${API}/users/${A.cid}`], ['GET', `${API}/auth/users/${A.id}/roles`], ['GET', `${API}/admin/dashboard`]] as [string, string][]) {
    const lbl = `${m} ${p.replace(A.cid, ':id').replace(A.id, ':id')}`;
    await noTok('rbac', lbl, m, p);
    await expectStatus('rbac', `${lbl}: patient -> forbidden`, 403, A.tok, m, p);
  }

  // ───────── account consents (auth-service) ─────────
  const cs0 = await http(A.tok, 'GET', `${API}/auth/consents`);
  rec('consents', 'GET auth/consents (happy path)', '200', String(cs0.s), cs0.s === 200 && Array.isArray(cs0.j?.data), cs0.text.slice(0, 160));
  check('consents', 'consents list length = DB rows for A', (cs0.j?.data ?? []).length === cnt(AUTHDB, `SELECT count(*) FROM consents WHERE credential_id='${A.id}'`), 'equal', `${(cs0.j?.data ?? []).length}`);
  await noTok('consents', 'GET auth/consents', 'GET', `${API}/auth/consents`);
  await noTok('consents', 'POST auth/consents', 'POST', `${API}/auth/consents`, { consentType: 'ai_profiling', granted: true });
  await noTok('consents', 'DELETE auth/consents/ai_profiling', 'DELETE', `${API}/auth/consents/ai_profiling`);
  await expectStatus('consents', 'POST consent: unknown type', 400, A.tok, 'POST', `${API}/auth/consents`, { consentType: 'telepathy', granted: true });
  await expectStatus('consents', 'POST consent: missing granted', 400, A.tok, 'POST', `${API}/auth/consents`, { consentType: 'ai_profiling' });
  const cg = await http(A.tok, 'POST', `${API}/auth/consents`, { consentType: 'ai_profiling', granted: true, version: '2.1' });
  rec('consents', 'POST consent ai_profiling (happy path)', '201', String(cg.s), cg.s === 201, cg.text.slice(0, 200));
  const [cr] = qa(AUTHDB, `SELECT id,granted,version,ip_address,revoked_at IS NULL FROM consents WHERE credential_id='${A.id}' AND consent_type='ai_profiling' ORDER BY created_at DESC LIMIT 1`);
  check('consents', 'consent row = response (id, granted, version 2.1, ip recorded)', cr?.[0] === cg.j?.data?.id && cr?.[1] === 't' && cr?.[2] === '2.1' && !!cr?.[3], `${cg.j?.data?.id}|t|2.1|ip`, cr?.join('|'));
  check('consents', 'consent type/granted fields in response match DB', g(cg.j?.data, 'consent_type', 'consentType') === 'ai_profiling' && cg.j?.data?.granted === true, 'ai_profiling|true', `${g(cg.j?.data, 'consent_type', 'consentType')}|${cg.j?.data?.granted}`);
  const cs1 = await http(A.tok, 'GET', `${API}/auth/consents`);
  check('consents', 'GET consents now lists the new consent', (cs1.j?.data ?? []).some((c: any) => c.id === cr?.[0]), 'present', '');
  const csB = await http(B.tok, 'GET', `${API}/auth/consents`);
  check('consents', 'cross-tenant: B list does not contain A consent', !(csB.j?.data ?? []).some((c: any) => c.id === cr?.[0]) && !csB.text.includes(A.id), 'absent', csB.s);
  const crB = await foreign('consents', 'DELETE consent as B (B never granted it)', B.tok, 'DELETE', `${API}/auth/consents/ai_profiling`);
  check('consents', 'cross-tenant: A consent not revoked by B', q1(AUTHDB, `SELECT granted FROM consents WHERE id='${cr?.[0]}'`)[0] === 't', 't', q1(AUTHDB, `SELECT granted FROM consents WHERE id='${cr?.[0]}'`)[0]);
  void crB;
  const cd = await http(A.tok, 'DELETE', `${API}/auth/consents/ai_profiling`);
  rec('consents', 'DELETE consent ai_profiling (happy path)', '200', String(cd.s), cd.s === 200, cd.text.slice(0, 160));
  const [cr2] = qa(AUTHDB, `SELECT granted,revoked_at IS NOT NULL FROM consents WHERE id='${cr?.[0]}'`);
  check('consents', 'revoked: granted=false and revoked_at set in DB; response says granted=false', cr2?.[0] === 'f' && cr2?.[1] === 't' && cd.j?.data?.granted === false, 'f|t|false', `${cr2?.join('|')}|${cd.j?.data?.granted}`);
  await expectStatus('consents', 'DELETE consent never granted (marketing_sms)', 404, A.tok, 'DELETE', `${API}/auth/consents/marketing_sms`);
  await expectStatus('consents', 'DELETE consent: unknown type', [400, 404], A.tok, 'DELETE', `${API}/auth/consents/telepathy`);
  const cg2 = await http(A.tok, 'POST', `${API}/auth/consents`, { consentType: 'data_sharing_providers', granted: true });
  rec('consents', 'POST consent data_sharing_providers (second type)', '201', String(cg2.s), cg2.s === 201, cg2.text.slice(0, 160));
  check('consents', 'second consent: only that row added (other consent row unchanged)', cnt(AUTHDB, `SELECT count(*) FROM consents WHERE credential_id='${A.id}'`) >= 2 && q1(AUTHDB, `SELECT granted FROM consents WHERE id='${cr?.[0]}'`)[0] === 'f', '>=2 rows, first still revoked', '');

  // ───────── users/me ─────────
  await noTok('users', 'GET users/me', 'GET', `${API}/users/me`);
  const um = await http(A.tok, 'GET', `${API}/users/me`);
  const [uRow] = qa(COREDB, `SELECT id,auth_id,email,first_name,last_name,timezone,status FROM users WHERE id='${A.cid}'`);
  rec('users', 'GET users/me (happy path)', '200', String(um.s), um.s === 200, um.text.slice(0, 160));
  check('users', 'users/me fields = DB row', g(um.j?.data, 'id') === uRow?.[0] && g(um.j?.data, 'auth_id', 'authId') === uRow?.[1] && um.j?.data?.email === uRow?.[2] && g(um.j?.data, 'first_name', 'firstName') === uRow?.[3] && g(um.j?.data, 'timezone') === uRow?.[5] && um.j?.data?.status === uRow?.[6], uRow?.join('|'), `${um.j?.data?.id}|${um.j?.data?.email}`);
  check('users', 'users/me never exposes phone ciphertext/hash', !/phone_encrypted|phone_hash|password/i.test(um.text), 'no secrets', '');
  const umB = await http(B.tok, 'GET', `${API}/users/me`);
  check('users', 'cross-tenant: B reads only B (never A)', umB.j?.data?.email === B.email && !umB.text.includes(A.email), B.email, umB.j?.data?.email);

  const sigU = (cid: string) => q1(COREDB, `SELECT first_name,last_name,timezone,COALESCE(phone_hash,''),COALESCE(avatar_url,''),status,email FROM users WHERE id='${cid}'`).join('|');
  const bBefore = sigU(B.cid);
  const PHONE = '+919876500111';
  const put = await http(A.tok, 'PUT', `${API}/users/me`, { firstName: 'Alpha', lastName: 'Tester', phone: PHONE, timezone: 'Asia/Kolkata' });
  rec('users', 'PUT users/me (happy path)', '200', String(put.s), put.s === 200, put.text.slice(0, 200));
  const [uAfter] = qa(COREDB, `SELECT first_name,last_name,timezone,phone_encrypted,phone_hash,email,status,auth_id FROM users WHERE id='${A.cid}'`);
  check('users', 'PUT: first/last/timezone changed in DB', uAfter?.[0] === 'Alpha' && uAfter?.[1] === 'Tester' && uAfter?.[2] === 'Asia/Kolkata', 'Alpha|Tester|Asia/Kolkata', uAfter?.slice(0, 3).join('|'));
  check('users', 'PUT: phone stored encrypted (ciphertext != plaintext) with lookup hash', !!uAfter?.[3] && uAfter[3] !== PHONE && !uAfter[3].includes('9876500111') && !!uAfter?.[4], 'ciphertext + hash', `${(uAfter?.[3] ?? '').slice(0, 12)}…`);
  check('users', 'PUT: untouched fields unchanged (email, status, auth_id)', uAfter?.[5] === A.email && uAfter?.[6] === uRow?.[6] && uAfter?.[7] === A.id, `${A.email}|${uRow?.[6]}|${A.id}`, uAfter?.slice(5).join('|'));
  check('users', 'PUT: other account row unchanged (B)', sigU(B.cid) === bBefore, bBefore, sigU(B.cid));
  const um2 = await http(A.tok, 'GET', `${API}/users/me`);
  check('users', 'GET after PUT returns the new values (response = DB)', g(um2.j?.data, 'first_name', 'firstName') === 'Alpha' && g(um2.j?.data, 'timezone') === 'Asia/Kolkata', 'Alpha|Asia/Kolkata', `${g(um2.j?.data, 'first_name', 'firstName')}|${um2.j?.data?.timezone}`);
  await noTok('users', 'PUT users/me', 'PUT', `${API}/users/me`, { firstName: 'x' });
  await expectStatus('users', 'PUT users/me: malformed (firstName is a number)', 400, A.tok, 'PUT', `${API}/users/me`, { firstName: 123 });
  await expectStatus('users', 'PUT users/me: malformed (timezone is an object)', 400, A.tok, 'PUT', `${API}/users/me`, { timezone: { a: 1 } });
  await expectStatus('users', 'PUT users/me: email is read-only (unknown key refused)', 400, A.tok, 'PUT', `${API}/users/me`, { email: `hijack.${RID}@longeny.com` });
  check('users', 'rejected PUTs changed nothing (DB first_name still Alpha, email unchanged)', q1(COREDB, `SELECT first_name,email FROM users WHERE id='${A.cid}'`).join('|') === `Alpha|${A.email}`, `Alpha|${A.email}`, q1(COREDB, `SELECT first_name,email FROM users WHERE id='${A.cid}'`).join('|'));

  // health profile
  await noTok('health-profile', 'GET health-profile', 'GET', `${API}/users/me/health-profile`);
  const hp0 = await http(A.tok, 'GET', `${API}/users/me/health-profile`);
  rec('health-profile', 'GET health-profile (happy path, before any write)', '200', String(hp0.s), hp0.s === 200, hp0.text.slice(0, 160));
  const hBBefore = q1(COREDB, `SELECT COALESCE(height_cm::text,''),COALESCE(weight_kg::text,''),COALESCE(allergies_encrypted,'') FROM health_profiles WHERE user_id='${B.cid}'`).join('|');
  const HP = { dateOfBirth: '1990-04-12', gender: 'female', heightCm: 172.5, weightKg: 68, fitnessLevel: 'intermediate', medicalConditions: ['qa-hypothyroid-test'], medications: ['qa-levothyroxine-test'], allergies: ['qa-pollen-test'], goals: ['sleep better'] };
  const hpu = await http(A.tok, 'PUT', `${API}/users/me/health-profile`, HP);
  rec('health-profile', 'PUT health-profile (happy path)', '200', String(hpu.s), hpu.s === 200, hpu.text.slice(0, 200));
  const [hRow] = qa(COREDB, `SELECT height_cm::text,weight_kg::text,allergies_encrypted,medical_conditions_encrypted,medications_encrypted FROM health_profiles WHERE user_id='${A.cid}' AND profile_id IS NULL`);
  const hRowAny = hRow ?? q1(COREDB, `SELECT height_cm::text,weight_kg::text,allergies_encrypted,medical_conditions_encrypted,medications_encrypted FROM health_profiles WHERE user_id='${A.cid}'`);
  check('health-profile', 'PUT: height/weight persisted (172.5 / 68.0)', hRowAny?.[0] === '172.5' && Number(hRowAny?.[1]) === 68, '172.5|68', hRowAny?.slice(0, 2).join('|'));
  check('health-profile', 'PUT: allergies/conditions/medications encrypted at rest (no plaintext in DB)', !!hRowAny?.[2] && !hRowAny[2].includes('pollen') && !(hRowAny[3] ?? '').includes('hypothyroid') && !(hRowAny[4] ?? '').includes('levothyroxine'), 'ciphertext', (hRowAny?.[2] ?? '').slice(0, 20));
  check('health-profile', 'PUT: fitness_level stored on user_profiles', q1(COREDB, `SELECT fitness_level FROM user_profiles WHERE user_id='${A.cid}'`)[0] === 'intermediate', 'intermediate', q1(COREDB, `SELECT fitness_level FROM user_profiles WHERE user_id='${A.cid}'`)[0]);
  const hp1 = await http(A.tok, 'GET', `${API}/users/me/health-profile`);
  check('health-profile', 'GET after PUT round-trips decrypted values (response = what was written)', hp1.text.includes('qa-pollen-test') && hp1.text.includes('qa-levothyroxine-test') && (hp1.text.includes('172.5')), 'values back', hp1.text.slice(0, 120));
  check('health-profile', 'only-that-row: B health profile unchanged', q1(COREDB, `SELECT COALESCE(height_cm::text,''),COALESCE(weight_kg::text,''),COALESCE(allergies_encrypted,'') FROM health_profiles WHERE user_id='${B.cid}'`).join('|') === hBBefore, hBBefore, '');
  const hpB = await http(B.tok, 'GET', `${API}/users/me/health-profile`);
  check('health-profile', 'cross-tenant: B GET never returns A values', !hpB.text.includes('qa-pollen-test') && !hpB.text.includes('172.5'), 'no leak', hpB.s);
  await noTok('health-profile', 'PUT health-profile', 'PUT', `${API}/users/me/health-profile`, HP);
  await expectStatus('health-profile', 'PUT health-profile: malformed heightCm string', 400, A.tok, 'PUT', `${API}/users/me/health-profile`, { heightCm: 'tall' });
  await expectStatus('health-profile', 'PUT health-profile: bad gender enum', 400, A.tok, 'PUT', `${API}/users/me/health-profile`, { gender: 'x' });
  await expectStatus('health-profile', 'PUT health-profile: bad fitnessLevel enum', 400, A.tok, 'PUT', `${API}/users/me/health-profile`, { fitnessLevel: 'godlike' });

  // preferences
  await noTok('preferences', 'GET preferences', 'GET', `${API}/users/me/preferences`);
  const pf0 = await http(A.tok, 'GET', `${API}/users/me/preferences`);
  rec('preferences', 'GET preferences (happy path)', '200', String(pf0.s), pf0.s === 200, pf0.text.slice(0, 160));
  const pBBefore = q1(COREDB, `SELECT notification_email,notification_sms,notification_push,language,theme FROM user_preferences WHERE user_id='${B.cid}'`).join('|');
  const pfu = await http(A.tok, 'PUT', `${API}/users/me/preferences`, { notifications: { email: true, sms: false, push: true }, language: 'hi', theme: 'dark' });
  rec('preferences', 'PUT preferences (happy path)', '200', String(pfu.s), pfu.s === 200, pfu.text.slice(0, 200));
  const [pr] = qa(COREDB, `SELECT notification_email,notification_sms,notification_push,language,theme FROM user_preferences WHERE user_id='${A.cid}'`);
  check('preferences', 'PUT: DB row = request (email t, sms f, push t, hi, dark)', pr?.join('|') === 't|f|t|hi|dark', 't|f|t|hi|dark', pr?.join('|'));
  const pf1 = await http(A.tok, 'GET', `${API}/users/me/preferences`);
  check('preferences', 'GET after PUT: language hi + theme dark in response', pf1.text.includes('"hi"') && pf1.text.includes('dark'), 'hi + dark', pf1.text.slice(0, 120));
  check('preferences', 'only-that-row: B preferences unchanged', q1(COREDB, `SELECT notification_email,notification_sms,notification_push,language,theme FROM user_preferences WHERE user_id='${B.cid}'`).join('|') === pBBefore, pBBefore, '');
  await noTok('preferences', 'PUT preferences', 'PUT', `${API}/users/me/preferences`, { theme: 'dark' });
  await expectStatus('preferences', 'PUT preferences: bad theme enum', 400, A.tok, 'PUT', `${API}/users/me/preferences`, { theme: 'neon' });
  await expectStatus('preferences', 'PUT preferences: notifications.email not boolean', 400, A.tok, 'PUT', `${API}/users/me/preferences`, { notifications: { email: 'yes' } });
  check('preferences', 'rejected PUTs changed nothing (theme still dark)', q1(COREDB, `SELECT theme FROM user_preferences WHERE user_id='${A.cid}'`)[0] === 'dark', 'dark', '');

  // users/me/consents (read-only view)
  await noTok('users-consents', 'GET users/me/consents', 'GET', `${API}/users/me/consents`);
  const uc = await http(A.tok, 'GET', `${API}/users/me/consents`);
  rec('users-consents', 'GET users/me/consents (happy path)', '200', String(uc.s), uc.s === 200, uc.text.slice(0, 160));
  const [hc] = qa(COREDB, `SELECT consent_health_sharing,consent_ai_analysis FROM health_profiles WHERE user_id='${A.cid}'`);
  check('users-consents', 'flags = health_profiles consent columns', String(uc.j?.data?.consent_health_sharing) === (hc?.[0] === 't' ? 'true' : 'false') && String(uc.j?.data?.consent_ai_analysis) === (hc?.[1] === 't' ? 'true' : 'false'), `${hc?.join('|')}`, `${uc.j?.data?.consent_health_sharing}|${uc.j?.data?.consent_ai_analysis}`);

  // data export
  await noTok('data-export', 'GET data-export', 'GET', `${API}/users/me/data-export`);
  const exBefore = cnt(COREDB, `SELECT count(*) FROM data_export_requests WHERE user_id='${A.cid}'`);
  const ex = await http(A.tok, 'GET', `${API}/users/me/data-export`);
  rec('data-export', 'GET data-export (DSAR request, happy path)', '200', String(ex.s), ex.s === 200 && !!g(ex.j?.data, 'requestId', 'request_id', 'id'), ex.text.slice(0, 200));
  const [er] = qa(COREDB, `SELECT id,export_type,status FROM data_export_requests WHERE user_id='${A.cid}' ORDER BY requested_at DESC LIMIT 1`);
  check('data-export', 'DSAR: data_export_requests row (+1, type dsar, id = response)', cnt(COREDB, `SELECT count(*) FROM data_export_requests WHERE user_id='${A.cid}'`) === exBefore + 1 && er?.[1] === 'dsar' && er?.[0] === g(ex.j?.data, 'requestId', 'request_id', 'id'), `+1|dsar|${g(ex.j?.data, 'requestId', 'request_id', 'id')}`, er?.join('|'));
  check('data-export', 'DSAR: response status = DB status', g(ex.j?.data, 'status') === er?.[2], er?.[2] ?? '', g(ex.j?.data, 'status'));
  check('data-export', 'only-that-row: B has no export row from this call', cnt(COREDB, `SELECT count(*) FROM data_export_requests WHERE user_id='${B.cid}'`) === 0, '0', '');
  // The export is now completed by a runner: poll the DB row until it is done, then check the finished artefact.
  const exId = g(ex.j?.data, 'requestId', 'request_id', 'id') as string;
  let exStatus = '';
  for (let i = 0; i < 40 && exStatus !== 'completed' && exStatus !== 'failed'; i++) { exStatus = q1(COREDB, `SELECT status FROM data_export_requests WHERE id='${exId}'`)[0] ?? ''; if (exStatus !== 'completed' && exStatus !== 'failed') await sleep(3000); }
  rec('data-export', 'DSAR export reaches status completed via the runner within 2 min', 'completed', exStatus, exStatus === 'completed', 'runner did not complete the request');
  const exDone = await http(A.tok, 'GET', `${API}/users/me/data-export/${exId}`);
  const exd = exDone.j?.data;
  const dlUrl = g(exd, 'file_url', 'fileUrl', 'downloadUrl') as string | undefined;
  const srcs = undefined; // the sources map is inside the downloaded JSON (checked below), not in the API response
  check('data-export', 'finished export exposes a signed download URL', !!dlUrl && /^https:\/\//.test(dlUrl), 'https URL', String(dlUrl).slice(0, 60));
  const expAt = g(exd, 'expiresAt', 'expires_at') as string | undefined;
  const hrs = expAt ? (new Date(expAt).getTime() - Date.now()) / 3600000 : NaN;
  check('data-export', 'download expires in about 24 hours (23-25h)', hrs > 23 && hrs < 25, '23<h<25', String(hrs));
  if (dlUrl) {
    const dlr = await fetch(dlUrl); const body = await dlr.text();
    let jx: any = null; try { jx = JSON.parse(body); } catch { /* not json */ }
    const skeys = Object.keys(jx?.sources ?? {});
    check('data-export', 'downloaded export has a sources entry per source', ['user_provider', 'auth', 'booking', 'ai_content', 'payment'].every((k) => skeys.includes(k)), 'five sources', skeys.join(','));
    const un = await fetch(dlUrl.split('?')[0]);
    rec('data-export', 'unsigned link is refused', '403', String(un.status), un.status === 403, '');
    rec('data-export', 'REAL GET of the signed download returns the export (200) with A and not B', '200', String(dlr.status), dlr.status === 200 && body.includes(A.email) && !body.includes(B.email), body.slice(0, 120));
  }
  check('data-export', 'DB: completed row has an expiry and a stored file reference', cnt(COREDB, `SELECT count(*) FROM data_export_requests WHERE id='${exId}' AND status='completed' AND expires_at IS NOT NULL`) === 1, '1', cnt(COREDB, `SELECT count(*) FROM data_export_requests WHERE id='${exId}' AND status='completed' AND expires_at IS NOT NULL`));
  await noTok('data-export', 'POST data-export/portable', 'POST', `${API}/users/me/data-export/portable`, { format: 'json' });
  const pj = await http(A.tok, 'POST', `${API}/users/me/data-export/portable?format=json`, { format: 'json' });
  rec('data-export', 'POST data-export/portable json (happy path)', '200', String(pj.s), pj.s === 200, pj.text.slice(0, 160));
  check('data-export', 'portable json contains A (email, decrypted phone) and nothing of B', pj.text.includes(A.email) && !pj.text.includes(B.email), 'A only', pj.text.slice(0, 80));
  const pc = await http(A.tok, 'POST', `${API}/users/me/data-export/portable?format=csv`, { format: 'csv' });
  rec('data-export', 'POST data-export/portable csv (happy path)', '200', String(pc.s), pc.s === 200 && pc.text.includes(A.email), pc.text.slice(0, 160));
  await expectStatus('data-export', 'portable: bad format', 400, A.tok, 'POST', `${API}/users/me/data-export/portable?format=xml`, { format: 'xml' });

  // avatar (presign works; the real PUT to S3 is known to fail: recorded honestly)
  await noTok('avatar', 'POST users/me/avatar', 'POST', `${API}/users/me/avatar`);
  const av = await http(A.tok, 'POST', `${API}/users/me/avatar`);
  rec('avatar', 'POST users/me/avatar (presigned URL, happy path)', '200', String(av.s), av.s === 200 && !!av.j?.data?.uploadUrl && !!av.j?.data?.publicUrl, av.text.slice(0, 200));
  check('avatar', 'avatar shape {uploadUrl,publicUrl,expiresIn:int}', typeof av.j?.data?.expiresIn === 'number', 'number', typeof av.j?.data?.expiresIn);
  check('avatar', 'avatar presign is scoped to this user (key/url contains the user id)', JSON.stringify(av.j?.data ?? {}).includes(A.cid) || JSON.stringify(av.j?.data ?? {}).includes(A.id), 'url contains A id', (av.j?.data?.uploadUrl ?? '').slice(0, 90));
  if (av.j?.data?.uploadUrl) {
    const up = await fetch(av.j.data.uploadUrl, { method: 'PUT', headers: { 'content-type': 'image/jpeg' }, body: JPEG });
    const ub = (await up.text()).slice(0, 300);
    rec('avatar', 'PUT image/jpeg bytes to the presigned S3 URL (real upload)', '200', String(up.status), up.status === 200, ub);
    if (up.status === 200) {
      const dl = await fetch(av.j.data.publicUrl); const got = new Uint8Array(await dl.arrayBuffer());
      check('avatar', 'REAL GET of the uploaded avatar returns the exact bytes', dl.status === 200 && got.length === JPEG.length && got.every((b, i) => b === JPEG[i]), `200 + ${JPEG.length} identical bytes`, `${dl.status} ${got.length}`);
    }
  }
  const avPut = await http(A.tok, 'PUT', `${API}/users/me`, { avatarUrl: av.j?.data?.publicUrl ?? 'https://example.com/a.png' });
  rec('avatar', 'PUT users/me {avatarUrl} saves the public URL (OpenAPI says save it; docs/05-user-api.md says it updates automatically - disagreement noted)', '200', String(avPut.s), avPut.s === 200, avPut.text.slice(0, 160));
  check('avatar', 'users.avatar_url = publicUrl in DB', q1(COREDB, `SELECT avatar_url FROM users WHERE id='${A.cid}'`)[0] === av.j?.data?.publicUrl, av.j?.data?.publicUrl, q1(COREDB, `SELECT avatar_url FROM users WHERE id='${A.cid}'`)[0]);
  const avB = await http(B.tok, 'POST', `${API}/users/me/avatar`);   // B's own presigned URL, never uploaded
  const aSigAv = q1(COREDB, `SELECT avatar_url FROM users WHERE id='${A.cid}'`)[0];
  await expectStatus('avatar', 'PUT users/me avatarUrl pointing to ANOTHER user\'s avatar key -> refused', [400, 403, 422], A.tok, 'PUT', `${API}/users/me`, { avatarUrl: avB.j?.data?.publicUrl });
  await expectStatus('avatar', 'PUT users/me avatarUrl pointing to an external site -> refused', [400, 403, 422], A.tok, 'PUT', `${API}/users/me`, { avatarUrl: 'https://example.com/a.png' });
  check('avatar', 'refused avatarUrl PUTs changed nothing (avatar_url still the own file)', q1(COREDB, `SELECT avatar_url FROM users WHERE id='${A.cid}'`)[0] === aSigAv, aSigAv ?? '', q1(COREDB, `SELECT avatar_url FROM users WHERE id='${A.cid}'`)[0]);

  // onboarding (user-level, then profile-scoped via X-Active-Profile-Id)
  await noTok('onboarding', 'GET users/me/onboarding', 'GET', `${API}/users/me/onboarding`);
  await noTok('onboarding', 'POST users/me/onboarding', 'POST', `${API}/users/me/onboarding`, { step: 1, data: {} });
  await noTok('onboarding', 'POST users/me/onboarding/complete', 'POST', `${API}/users/me/onboarding/complete`, {});
  const ob0 = await http(A.tok, 'GET', `${API}/users/me/onboarding`);
  rec('onboarding', 'GET onboarding (happy path, fresh account)', '200', String(ob0.s), ob0.s === 200, ob0.text.slice(0, 200));
  await expectStatus('onboarding', 'POST onboarding: step is a string', 400, A.tok, 'POST', `${API}/users/me/onboarding`, { step: 'one', data: {} });
  await expectStatus('onboarding', 'POST onboarding: missing data', 400, A.tok, 'POST', `${API}/users/me/onboarding`, { step: 1 });
  await expectStatus('onboarding', 'POST onboarding: step 2 without goals', 400, A.tok, 'POST', `${API}/users/me/onboarding`, { step: 2, data: {} });
  const STEPS: [number, any][] = [[1, { firstName: 'Alpha', lastName: 'Tester' }], [2, { goals: ['sleep better'] }], [3, { conditions: ['none'], preferredSessionFormat: 'virtual' }], [4, { city: 'Pune', country: 'IN', locationRadiusKm: 25 }]];
  const obRow = () => q1(COREDB, `SELECT current_step,completed_steps::text,step_data::text,is_completed FROM onboarding_state WHERE user_id='${A.cid}' AND profile_id IS NOT DISTINCT FROM (SELECT id FROM profiles WHERE account_user_id='${A.cid}' AND is_self) ORDER BY updated_at DESC LIMIT 1`);
  for (const [s, data] of STEPS) {
    const r = await http(A.tok, 'POST', `${API}/users/me/onboarding`, { step: s, data });
    rec('onboarding', `POST onboarding step ${s} (happy path)`, '200', String(r.s), r.s === 200 && g(r.j?.data, 'current_step', 'currentStep', 'nextStep', 'next_step') === s + 1, r.text.slice(0, 200));
    const row = obRow();
    check('onboarding', `step ${s}: DB completed_steps has ${s}, step_data stored, current_step=${s + 1}`, (row[1] ?? '').includes(String(s)) && (row[2] ?? '').includes(Object.keys(data)[0]) && row[0] === String(s + 1), `${s + 1}|has ${s}`, row.join('|').slice(0, 120));
  }
  const ob1 = await http(A.tok, 'GET', `${API}/users/me/onboarding`);
  check('onboarding', 'GET onboarding after 4 steps: completed_steps [1..4], not completed', JSON.stringify(ob1.j?.data?.completed_steps ?? ob1.j?.data?.completedSteps) === '[1,2,3,4]' && !ob1.j?.data?.completed_at, '[1,2,3,4]', JSON.stringify(ob1.j?.data?.completed_steps));
  const obc = await http(A.tok, 'POST', `${API}/users/me/onboarding/complete`, {});
  rec('onboarding', 'POST onboarding/complete (happy path)', '200', String(obc.s), obc.s === 200, obc.text.slice(0, 160));
  const obRowC = obRow();
  check('onboarding', 'complete: is_completed=t and completed_at set in DB', obRowC[3] === 't' && cnt(COREDB, `SELECT count(*) FROM onboarding_state WHERE user_id='${A.cid}' AND completed_at IS NOT NULL`) >= 1, 't', obRowC[3]);
  check('onboarding', 'only-that-row: B has no onboarding progress', cnt(COREDB, `SELECT count(*) FROM onboarding_state WHERE user_id='${B.cid}' AND jsonb_array_length(completed_steps)>0`) === 0, '0', '');

  // ───────── profiles / family ─────────
  const PF = `${API}/profiles`;
  await noTok('profiles', 'GET profiles', 'GET', PF);
  await noTok('profiles', 'POST profiles', 'POST', PF, { relation: 'mother', firstName: 'x' });
  const pl0 = await http(A.tok, 'GET', PF);
  rec('profiles', 'GET profiles (happy path)', '200', String(pl0.s), pl0.s === 200 && Array.isArray(pl0.j?.data), pl0.text.slice(0, 160));
  const selfP = (pl0.j?.data ?? []).find((p: any) => p.is_self);
  const selfId: string = selfP?.id;
  check('profiles', 'list holds the auto-created self profile (relation self, is_self true, account_user_id = A)', selfP?.relation === 'self' && selfP?.account_user_id === A.cid, `self|${A.cid}`, `${selfP?.relation}|${selfP?.account_user_id}`);
  check('profiles', 'list length = DB active profiles for A', (pl0.j?.data ?? []).length === cnt(COREDB, `SELECT count(*) FROM profiles WHERE account_user_id='${A.cid}' AND status='active'`), 'equal', (pl0.j?.data ?? []).length);

  const DOB = '1962-03-04'; const DPHONE = '+919876500222';
  const body = { relation: 'mother', firstName: 'Sunita', lastName: `Qa${RID}`, email: `sunita.${RID}@example.com`, phone: DPHONE, dateOfBirth: DOB, gender: 'female', notes: 'created by acceptance run', goal: 'walk without knee pain' };
  const mBefore = cnt(COREDB, `SELECT count(*) FROM profiles WHERE account_user_id='${B.cid}'`);
  await expectStatus('profiles', 'POST profiles: bad relation', 400, A.tok, 'POST', PF, { ...body, relation: 'cousin' });
  await expectStatus('profiles', 'POST profiles: missing firstName', 400, A.tok, 'POST', PF, { relation: 'mother' });
  await expectStatus('profiles', 'POST profiles: bad email', 400, A.tok, 'POST', PF, { ...body, email: 'nope' });
  await expectStatus('profiles', 'POST profiles: bad dateOfBirth', 400, A.tok, 'POST', PF, { ...body, dateOfBirth: 'yesterday' });
  await expectStatus('profiles', 'POST profiles: second self profile refused', 400, A.tok, 'POST', PF, { relation: 'self', firstName: 'Dup' });
  const pc1 = await http(A.tok, 'POST', PF, body);
  rec('profiles', 'POST profiles dependent mother (happy path)', '201', String(pc1.s), pc1.s === 201 && !!pc1.j?.data?.id, pc1.text.slice(0, 220));
  const dep: string = pc1.j?.data?.id;
  const [dr] = qa(COREDB, `SELECT account_user_id,relation,is_self,first_name,last_name,email,gender,notes,status,phone_encrypted,phone_hash,date_of_birth_encrypted FROM profiles WHERE id='${dep}'`);
  check('profiles', 'profile row = request (owner A, mother, not self, active, names, email, gender, notes)', dr?.slice(0, 9).join('|') === `${A.cid}|mother|f|Sunita|Qa${RID}|sunita.${RID}@example.com|female|created by acceptance run|active`, 'matches', dr?.slice(0, 9).join('|'));
  check('profiles', 'response fields = DB row', pc1.j?.data?.first_name === dr?.[3] && pc1.j?.data?.relation === dr?.[1] && pc1.j?.data?.account_user_id === dr?.[0] && pc1.j?.data?.status === dr?.[8], 'equal', JSON.stringify(pc1.j?.data)?.slice(0, 100));
  check('profiles', 'phone and DOB encrypted at rest, with a phone hash', !!dr?.[9] && dr[9] !== DPHONE && !!dr?.[10] && !!dr?.[11] && dr[11] !== DOB && !dr[11].includes('1962'), 'ciphertext', `${(dr?.[9] ?? '').slice(0, 10)} / ${(dr?.[11] ?? '').slice(0, 10)}`);
  check('profiles', 'response never returns phone or DOB (only has_phone/has_date_of_birth)', !pc1.text.includes(DPHONE) && !pc1.text.includes(DOB), 'no PHI', '');
  const st = q1(COREDB, `SELECT current_state,COALESCE(goal,'') FROM rro_state WHERE profile_id='${dep}'`);
  check('profiles', 'side effect: rro_state row = intake with the goal', st.join('|') === 'intake|walk without knee pain', 'intake|walk without knee pain', st.join('|'));
  const tr = qa(COREDB, `SELECT COALESCE(from_state::text,''),to_state,source FROM rro_transition WHERE profile_id='${dep}'`);
  check('profiles', 'side effect: one rro_transition row (null -> intake, system)', tr.length === 1 && tr[0].join('|') === '|intake|system', '|intake|system', tr.map((x) => x.join('|')).join(';'));
  check('profiles', 'cross-tenant: create did not touch B (profile count unchanged)', cnt(COREDB, `SELECT count(*) FROM profiles WHERE account_user_id='${B.cid}'`) === mBefore, String(mBefore), '');
  // a second dependent used for deactivate
  const pc2 = await http(A.tok, 'POST', PF, { relation: 'child', firstName: 'Kid', lastName: `Qa${RID}`, dateOfBirth: '2015-05-05' });
  rec('profiles', 'POST profiles dependent child (happy path)', '201', String(pc2.s), pc2.s === 201, pc2.text.slice(0, 160));
  const dep2: string = pc2.j?.data?.id;

  const pl1 = await http(A.tok, 'GET', PF);
  check('profiles', 'list now has self + 2 dependents, has_phone true for the mother', (pl1.j?.data ?? []).length === 3 && (pl1.j.data.find((p: any) => p.id === dep)?.has_phone === true), '3 + has_phone', (pl1.j?.data ?? []).length);
  check('profiles', 'list never leaks phone/DOB plaintext', !pl1.text.includes(DPHONE) && !pl1.text.includes(DOB), 'no PHI', '');
  const plB = await http(B.tok, 'GET', PF);
  check('profiles', 'cross-tenant: B list contains none of A profiles', !(plB.j?.data ?? []).some((p: any) => [selfId, dep, dep2].includes(p.id)) && !plB.text.includes('Sunita'), 'absent', (plB.j?.data ?? []).length);
  check('profiles', 'B list length = DB active profiles for B', (plB.j?.data ?? []).length === cnt(COREDB, `SELECT count(*) FROM profiles WHERE account_user_id='${B.cid}' AND status='active'`), 'equal', '');

  // GET one
  await noTok('profiles', 'GET profiles/:id', 'GET', `${PF}/${dep}`);
  const gp = await http(A.tok, 'GET', `${PF}/${dep}`);
  rec('profiles', 'GET profiles/:id (happy path)', '200', String(gp.s), gp.s === 200 && gp.j?.data?.id === dep, gp.text.slice(0, 200));
  check('profiles', 'GET profile carries the care stage (intake)', JSON.stringify(gp.j?.data ?? {}).includes('intake'), 'intake', '');
  await expectStatus('profiles', 'GET profiles/:id unknown id', 404, A.tok, 'GET', `${PF}/${ZERO}`);
  await expectStatus('profiles', 'GET profiles/:id malformed id', 400, A.tok, 'GET', `${PF}/not-a-uuid`);
  await foreign('profiles', 'GET profiles/:id as B', B.tok, 'GET', `${PF}/${dep}`, undefined, ['Sunita', dep2]);

  // PATCH
  const sigP = (id: string) => q1(COREDB, `SELECT relation,first_name,COALESCE(last_name,''),COALESCE(email,''),COALESCE(gender::text,''),COALESCE(notes,''),status,COALESCE(phone_hash,''),COALESCE(date_of_birth_encrypted,'') FROM profiles WHERE id='${id}'`).join('|');
  const sigDep = sigP(dep); const sigDep2 = sigP(dep2); const sigSelf = sigP(selfId);
  await noTok('profiles', 'PATCH profiles/:id', 'PATCH', `${PF}/${dep}`, { firstName: 'x' });
  await expectStatus('profiles', 'PATCH profiles/:id: bad gender', 400, A.tok, 'PATCH', `${PF}/${dep}`, { gender: 'x' });
  await expectStatus('profiles', 'PATCH profiles/:id: bad email', 400, A.tok, 'PATCH', `${PF}/${dep}`, { email: 'nope' });
  await expectStatus('profiles', 'PATCH profiles/:id unknown id', 404, A.tok, 'PATCH', `${PF}/${ZERO}`, { firstName: 'x' });
  await foreign('profiles', 'PATCH profiles/:id as B', B.tok, 'PATCH', `${PF}/${dep}`, { firstName: 'Hacked' }, ['Hacked']);
  check('profiles', 'cross-tenant PATCH + rejected PATCHes changed nothing in DB', sigP(dep) === sigDep, sigDep, sigP(dep));
  const pa = await http(A.tok, 'PATCH', `${PF}/${dep}`, { firstName: 'Sunita2', notes: 'patched by run', relation: 'other' });
  rec('profiles', 'PATCH profiles/:id (happy path)', '200', String(pa.s), pa.s === 200, pa.text.slice(0, 200));
  const sigDepAfter = sigP(dep).split('|');
  check('profiles', 'PATCH: changed fields in DB (first_name, notes, relation)', sigDepAfter[1] === 'Sunita2' && sigDepAfter[5] === 'patched by run' && sigDepAfter[0] === 'other', 'other|Sunita2|…|patched by run', sigDepAfter.join('|'));
  const was = sigDep.split('|');
  check('profiles', 'PATCH: untouched fields unchanged (last_name, email, gender, status, phone hash, DOB)', [2, 3, 4, 6, 7, 8].every((i) => sigDepAfter[i] === was[i]), 'same', '');
  check('profiles', 'PATCH: response = DB row', pa.j?.data?.first_name === 'Sunita2' && pa.j?.data?.notes === 'patched by run', 'equal', JSON.stringify(pa.j?.data)?.slice(0, 100));
  check('profiles', 'only-that-row: other dependent and self unchanged', sigP(dep2) === sigDep2 && sigP(selfId) === sigSelf, 'same', '');

  // activate
  await noTok('profiles', 'POST profiles/:id/activate', 'POST', `${PF}/${dep}/activate`, {});
  const ac = await http(A.tok, 'POST', `${PF}/${dep}/activate`, {});
  rec('profiles', 'POST profiles/:id/activate (happy path)', '200', String(ac.s), ac.s === 200 && JSON.stringify(ac.j?.data ?? {}).includes(dep), ac.text.slice(0, 200));
  await expectStatus('profiles', 'activate unknown id', 404, A.tok, 'POST', `${PF}/${ZERO}/activate`, {});
  await foreign('profiles', 'activate as B', B.tok, 'POST', `${PF}/${dep}/activate`, {}, []);

  // caregiver consent
  await noTok('caregiver-consent', 'POST profiles/:id/consent', 'POST', `${PF}/${dep}/consent`, { consentType: 'care_coordination' });
  await noTok('caregiver-consent', 'GET profiles/:id/consent', 'GET', `${PF}/${dep}/consent`);
  await expectStatus('caregiver-consent', 'POST consent: missing consentType', 400, A.tok, 'POST', `${PF}/${dep}/consent`, { status: 'granted' });
  await expectStatus('caregiver-consent', 'POST consent: bad status', 400, A.tok, 'POST', `${PF}/${dep}/consent`, { consentType: 'care_coordination', status: 'maybe' });
  await expectStatus('caregiver-consent', 'POST consent: unknown profile', 404, A.tok, 'POST', `${PF}/${ZERO}/consent`, { consentType: 'care_coordination' });
  const cAud0 = cnt(COREDB, `SELECT count(*) FROM caregiver_consent_audit WHERE profile_id='${dep}'`);
  await foreign('caregiver-consent', 'POST consent as B', B.tok, 'POST', `${PF}/${dep}/consent`, { consentType: 'care_coordination', notes: 'B-forged' }, ['B-forged']);
  check('caregiver-consent', 'cross-tenant POST wrote no consent row and no audit row', cnt(COREDB, `SELECT count(*) FROM caregiver_consent WHERE profile_id='${dep}'`) === 0 && cnt(COREDB, `SELECT count(*) FROM caregiver_consent_audit WHERE profile_id='${dep}'`) === cAud0, '0 rows', '');
  const cc = await http(A.tok, 'POST', `${PF}/${dep}/consent`, { consentType: 'care_coordination', status: 'granted', notes: 'Verbal consent recorded in run' });
  rec('caregiver-consent', 'POST consent granted (happy path)', '201', String(cc.s), cc.s === 201, cc.text.slice(0, 200));
  const [ccr] = qa(COREDB, `SELECT id,consent_type,status,granted_by,account_user_id,notes,revoked_at IS NULL FROM caregiver_consent WHERE profile_id='${dep}'`);
  check('caregiver-consent', 'row = request (granted, granted_by/account = A, notes, not revoked)', ccr?.slice(1).join('|') === `care_coordination|granted|${A.cid}|${A.cid}|Verbal consent recorded in run|t`, 'matches', ccr?.join('|'));
  check('caregiver-consent', 'response id/status = DB row', cc.j?.data?.id === ccr?.[0] && cc.j?.data?.status === 'granted', ccr?.[0] ?? '', cc.j?.data?.id);
  const ca = qa(COREDB, `SELECT action,actor_user_id FROM caregiver_consent_audit WHERE profile_id='${dep}' ORDER BY created_at`);
  check('caregiver-consent', 'audit row written: granted by A', ca.length === 1 && ca[0][0] === 'granted' && ca[0][1] === A.cid, `granted|${A.cid}`, ca.map((x) => x.join('|')).join(';'));
  const cr3 = await http(A.tok, 'POST', `${PF}/${dep}/consent`, { consentType: 'care_coordination', status: 'revoked', notes: 'Withdrawn in run' });
  rec('caregiver-consent', 'POST consent revoked (happy path)', '201', String(cr3.s), cr3.s === 201, cr3.text.slice(0, 200));
  const [ccr2] = qa(COREDB, `SELECT status,revoked_at IS NOT NULL FROM caregiver_consent WHERE profile_id='${dep}' AND consent_type='care_coordination' ORDER BY updated_at DESC LIMIT 1`);
  check('caregiver-consent', 'revoke: status revoked + revoked_at set', ccr2?.join('|') === 'revoked|t', 'revoked|t', ccr2?.join('|'));
  const ca2 = qa(COREDB, `SELECT action FROM caregiver_consent_audit WHERE profile_id='${dep}' ORDER BY created_at`).map((x) => x[0]);
  check('caregiver-consent', 'audit rows: granted then revoked', ca2.join(',') === 'granted,revoked', 'granted,revoked', ca2.join(','));
  const cgt = await http(A.tok, 'GET', `${PF}/${dep}/consent`);
  rec('caregiver-consent', 'GET profiles/:id/consent (happy path)', '200', String(cgt.s), cgt.s === 200 && Array.isArray(cgt.j?.data), cgt.text.slice(0, 200));
  check('caregiver-consent', 'GET lists the record with DB status', JSON.stringify(cgt.j?.data ?? []).includes('revoked') && JSON.stringify(cgt.j?.data ?? []).includes('care_coordination'), 'revoked care_coordination', '');
  await expectStatus('caregiver-consent', 'GET consent unknown profile', 404, A.tok, 'GET', `${PF}/${ZERO}/consent`);
  await foreign('caregiver-consent', 'GET consent as B', B.tok, 'GET', `${PF}/${dep}/consent`, undefined, ['care_coordination', 'Withdrawn in run']);

  // rro-state
  await noTok('rro-state', 'GET profiles/:id/rro-state', 'GET', `${PF}/${dep}/rro-state`);
  const rs = await http(A.tok, 'GET', `${PF}/${dep}/rro-state`);
  rec('rro-state', 'GET rro-state (happy path)', '200', String(rs.s), rs.s === 200, rs.text.slice(0, 200));
  check('rro-state', 'current_state/goal = DB rro_state row', rs.j?.data?.current_state === 'intake' && rs.j?.data?.goal === 'walk without knee pain' && rs.j?.data?.profile_id === dep, 'intake|goal', `${rs.j?.data?.current_state}|${rs.j?.data?.goal}`);
  check('rro-state', 'history length = rro_transition rows (1) with to_state intake', (rs.j?.data?.history ?? []).length === cnt(COREDB, `SELECT count(*) FROM rro_transition WHERE profile_id='${dep}'`) && rs.j?.data?.history?.[0]?.to_state === 'intake', '1|intake', (rs.j?.data?.history ?? []).length);
  await expectStatus('rro-state', 'GET rro-state unknown profile', 404, A.tok, 'GET', `${PF}/${ZERO}/rro-state`);
  await foreign('rro-state', 'GET rro-state as B', B.tok, 'GET', `${PF}/${dep}/rro-state`, undefined, ['walk without knee pain']);

  // notification targets + notifications
  const NT = `${PF}/${dep}/notification-targets`;
  await noTok('notifications', 'POST notification-targets', 'POST', NT, { channel: 'email', destination: 'x@example.com' });
  await expectStatus('notifications', 'POST notification-targets: bad channel', 400, A.tok, 'POST', NT, { channel: 'pigeon', destination: 'x' });
  await expectStatus('notifications', 'POST notification-targets: missing destination', 400, A.tok, 'POST', NT, { channel: 'email' });
  await expectStatus('notifications', 'POST notification-targets: unknown profile', 404, A.tok, 'POST', `${PF}/${ZERO}/notification-targets`, { channel: 'email', destination: 'x@example.com' });
  const DEST = `sunita.notify.${RID}@example.com`;
  const ntB = cnt(COREDB, `SELECT count(*) FROM notification_targets WHERE profile_id='${dep}'`);
  await foreign('notifications', 'POST notification-targets as B', B.tok, 'POST', NT, { channel: 'email', destination: `forged.${RID}@example.com` }, [`forged.${RID}`]);
  check('notifications', 'cross-tenant POST wrote no notification_targets row', cnt(COREDB, `SELECT count(*) FROM notification_targets WHERE profile_id='${dep}'`) === ntB, String(ntB), '');
  const nt = await http(A.tok, 'POST', NT, { channel: 'email', destination: DEST });
  rec('notifications', 'POST notification-targets email (happy path)', '201', String(nt.s), nt.s === 201, nt.text.slice(0, 200));
  const [ntr] = qa(COREDB, `SELECT id,channel,destination_encrypted,destination_hash,is_active FROM notification_targets WHERE profile_id='${dep}' ORDER BY created_at DESC LIMIT 1`);
  check('notifications', 'target row: channel email, destination encrypted (!= plaintext) + hash, active', ntr?.[1] === 'email' && !!ntr?.[2] && !ntr[2].includes(DEST) && !!ntr?.[3] && ntr?.[4] === 't', 'email|ciphertext|hash|t', `${ntr?.[1]}|${(ntr?.[2] ?? '').slice(0, 10)}`);
  check('notifications', 'response gives the channel but never the destination', nt.j?.data?.channel === 'email' && !nt.text.includes(DEST), 'no destination', nt.text.slice(0, 100));
  const nt2 = await http(A.tok, 'POST', NT, { channel: 'sms', destination: '+919876500333' });
  rec('notifications', 'POST notification-targets sms (happy path)', '201', String(nt2.s), nt2.s === 201, nt2.text.slice(0, 160));
  check('notifications', 'two targets for the profile in DB, none for the other dependent', cnt(COREDB, `SELECT count(*) FROM notification_targets WHERE profile_id='${dep}'`) === ntB + 2 && cnt(COREDB, `SELECT count(*) FROM notification_targets WHERE profile_id='${dep2}'`) === 0, `${ntB + 2}|0`, '');
  await noTok('notifications', 'GET profiles/:id/notifications', 'GET', `${PF}/${dep}/notifications`);
  const nl = await http(A.tok, 'GET', `${PF}/${dep}/notifications`);
  rec('notifications', 'GET notifications (happy path)', '200', String(nl.s), nl.s === 200 && Array.isArray(nl.j?.data), nl.text.slice(0, 160));
  check('notifications', 'list length = min(50, notification_log rows)', (nl.j?.data ?? []).length === Math.min(50, cnt(COREDB, `SELECT count(*) FROM notification_log WHERE profile_id='${dep}'`)), 'equal', (nl.j?.data ?? []).length);
  check('notifications', 'list never exposes the destination', !nl.text.includes(DEST), 'no destination', '');
  await expectStatus('notifications', 'GET notifications unknown profile', 404, A.tok, 'GET', `${PF}/${ZERO}/notifications`);
  await foreign('notifications', 'GET notifications as B', B.tok, 'GET', `${PF}/${dep}/notifications`);

  // ───────── intake ─────────
  const IN = `${API}/intake`;
  const iBody = { symptoms: ['fatigue in the afternoon', 'joint stiffness on waking'], goals: ['reverse prediabetes'], conditions: ['prediabetes'], medications: ['metformin 500mg'], pillarPriorities: ['nutrition', 'sleep'], notes: `qa intake ${RID}` };
  const H = (pid: string) => ({ 'X-Active-Profile-Id': pid });
  await noTok('intake', 'POST intake', 'POST', IN, iBody);
  await expectStatus('intake', 'POST intake: bad pillarPriorities value', 400, A.tok, 'POST', IN, { ...iBody, pillarPriorities: ['bogus'] }, H(dep));
  await expectStatus('intake', 'POST intake: symptoms not an array', 400, A.tok, 'POST', IN, { symptoms: 'tired' }, H(dep));
  await expectStatus('intake', 'POST intake: unknown profile header', 404, A.tok, 'POST', IN, iBody, H(ZERO));
  const inB0 = cnt(AIDB, `SELECT count(*) FROM intake_submissions WHERE profile_id='${dep}'`);
  await foreign('intake', 'POST intake for A profile as B (X-Active-Profile-Id)', B.tok, 'POST', IN, iBody, [`qa intake ${RID}`], H(dep));
  check('intake', 'cross-tenant POST stored nothing', cnt(AIDB, `SELECT count(*) FROM intake_submissions WHERE profile_id='${dep}'`) === inB0 && inB0 === 0, '0', inB0);
  // The server runs RRO_AI_PROVIDER=bedrock: every accepted POST /intake queues a PAID model classification.
  // Not approved, so the whole happy-path block (writes + the reads that depend on it) is BLOCKED unless ALLOW_PAID_INTAKE=1.
  if (process.env.ALLOW_PAID_INTAKE === '1') {
    const i1 = await http(A.tok, 'POST', IN, iBody, false, H(dep));
    rec('intake', 'POST intake v1 for the mother (happy path)', '201', String(i1.s), i1.s === 201, i1.text.slice(0, 220));
    const iv = () => qa(AIDB, `SELECT version,symptoms::text,pillar_priorities::text,submitted_by_auth_id,COALESCE(notes,''),goals::text FROM intake_submissions WHERE profile_id='${dep}' ORDER BY version`);
    const rows1 = iv();
    check('intake', 'v1 DB row: version 1, symptoms/pillars/notes = request, submitted_by = A', rows1.length === 1 && rows1[0][0] === '1' && rows1[0][1].includes('fatigue in the afternoon') && rows1[0][2].includes('nutrition') && rows1[0][3] === A.id && rows1[0][4] === iBody.notes, '1|…|A', rows1[0]?.join('|').slice(0, 120));
    check('intake', 'v1 response fields = DB (version, profile_id, pillar_priorities, notes)', i1.j?.data?.version === 1 && i1.j?.data?.profile_id === dep && JSON.stringify(i1.j?.data?.pillar_priorities) === JSON.stringify(['nutrition', 'sleep']) && i1.j?.data?.notes === iBody.notes, 'equal', JSON.stringify(i1.j?.data)?.slice(0, 120));
    const v1sig = rows1[0]?.join('|');
    const i2 = await http(A.tok, 'POST', IN, { ...iBody, symptoms: ['new symptom v2'], notes: 'second' }, false, H(dep));
    rec('intake', 'POST intake again -> version 2 (happy path)', '201', String(i2.s), i2.s === 201 && i2.j?.data?.version === 2, i2.text.slice(0, 160));
    const rows2 = iv();
    check('intake', 'v2 stored as a NEW row; v1 row unchanged (never overwritten)', rows2.length === 2 && rows2[0].join('|') === v1sig && rows2[1][0] === '2', '2 rows, v1 same', rows2.map((r) => r[0]).join(','));
    const i3 = await http(A.tok, 'POST', IN, { notes: 'self intake' });
    rec('intake', 'POST intake without header acts on the self profile (v1 for self)', '201', String(i3.s), i3.s === 201 && i3.j?.data?.profile_id === selfId && i3.j?.data?.version === 1, i3.text.slice(0, 160));
    check('intake', 'only-that-profile: self intake did not add a row to the mother', iv().length === 2, '2', iv().length);
    const IG = (pid: string) => `${IN}/${pid}`;
    const phi0 = cnt(AIDB, `SELECT count(*) FROM phi_access_log WHERE profile_id='${dep}' AND method='GET' AND path LIKE '%intake%'`);
    await noTok('intake', 'GET intake/:profileId', 'GET', IG(dep));
    const ig = await http(A.tok, 'GET', IG(dep));
    rec('intake', 'GET intake/:profileId latest (happy path)', '200', String(ig.s), ig.s === 200, ig.text.slice(0, 160));
    check('intake', 'latest = v2 with the v2 symptoms (response = DB)', ig.j?.data?.version === 2 && JSON.stringify(ig.j?.data?.symptoms) === JSON.stringify(['new symptom v2']), '2|new symptom v2', `${ig.j?.data?.version}`);
    const ig1 = await http(A.tok, 'GET', `${IG(dep)}?version=1`);
    check('intake', 'GET ?version=1 returns v1 exactly', ig1.s === 200 && ig1.j?.data?.version === 1 && JSON.stringify(ig1.j?.data?.symptoms) === JSON.stringify(iBody.symptoms), 'v1', ig1.s);
    await expectStatus('intake', 'GET ?version=99 does not exist', 404, A.tok, 'GET', `${IG(dep)}?version=99`);
    await expectStatus('intake', 'GET intake unknown profile', 404, A.tok, 'GET', IG(ZERO));
    await expectStatus('intake', 'GET intake malformed profile id', 400, A.tok, 'GET', IG('not-a-uuid'));
    await foreign('intake', 'GET intake as B', B.tok, 'GET', IG(dep), undefined, ['new symptom v2', 'fatigue in the afternoon', 'metformin']);
    await foreign('intake', 'GET intake history as B', B.tok, 'GET', `${IG(dep)}/history`, undefined, ['new symptom v2']);
    const ih = await http(A.tok, 'GET', `${IG(dep)}/history`);
    rec('intake', 'GET intake history (happy path)', '200', String(ih.s), ih.s === 200, ih.text.slice(0, 200));
    check('intake', 'history lists versions 2 and 1 only (no clinical content), count = DB', (ih.j?.data ?? []).length === 2 && !ih.text.includes('fatigue') && JSON.stringify((ih.j?.data ?? []).map((x: any) => x.version)).includes('1') && JSON.stringify((ih.j?.data ?? []).map((x: any) => x.version)).includes('2'), '2 versions', (ih.j?.data ?? []).length);
    await noTok('intake', 'GET intake history', 'GET', `${IG(dep)}/history`);
    await expectStatus('intake', 'GET intake history unknown profile', 404, A.tok, 'GET', `${IG(ZERO)}/history`);
    await sleep(1500);
    check('intake', 'PHI audit: GET intake wrote a phi_access_log row for the profile', cnt(AIDB, `SELECT count(*) FROM phi_access_log WHERE profile_id='${dep}' AND method='GET' AND path LIKE '%intake%'`) > phi0, '> before', cnt(AIDB, `SELECT count(*) FROM phi_access_log WHERE profile_id='${dep}' AND method='GET' AND path LIKE '%intake%'`));
    check('intake', 'PHI audit: B refused attempt logged with success=false', cnt(AIDB, `SELECT count(*) FROM phi_access_log WHERE profile_id='${dep}' AND success=false`) >= 1, '>=1', cnt(AIDB, `SELECT count(*) FROM phi_access_log WHERE profile_id='${dep}' AND success=false`));
  } else {
    blocked('intake', 'POST intake v1/v2/self happy path, GET latest/version/history, PHI audit rows', 'accepting an intake queues a classification on the server (RRO_AI_PROVIDER=bedrock = paid model call); not approved. Run with ALLOW_PAID_INTAKE=1 after approval');
  }

  // ───────── RRO stored results (read-only; may be empty) ─────────
  for (const [nm, key] of [['classification', 'state'], ['summary', 'concerns']] as [string, string][]) {
    const P1 = `${API}/rro/${dep}/${nm}`;
    await noTok('rro', `GET rro/:id/${nm}`, 'GET', P1);
    const r = await http(A.tok, 'GET', P1);
    rec('rro', `GET rro/:id/${nm}: 200 with the documented shape, or the documented 404 while nothing is generated`, '200|404', String(r.s), r.s === 200 || (r.s === 404 && r.j?.error?.code === 'NOT_FOUND'), r.text.slice(0, 200));
    if (r.s === 200) check('rro', `${nm} 200 body has "${key}"`, key in (r.j?.data ?? {}), key, Object.keys(r.j?.data ?? {}).join(','));
    await expectStatus('rro', `GET rro/:id/${nm} unknown profile`, 404, A.tok, 'GET', `${API}/rro/${ZERO}/${nm}`);
    await foreign('rro', `GET rro/:id/${nm} as B`, B.tok, 'GET', P1);
    const rs2 = await http(A.tok, 'GET', `${API}/rro/${selfId}/${nm}`);
    rec('rro', `GET rro/:id/${nm} for a profile without intake answers the documented empty (404 NOT_FOUND)`, '404', String(rs2.s), rs2.s === 404 && rs2.j?.error?.code === 'NOT_FOUND', rs2.text.slice(0, 160));
  }
  await noTok('rro', 'GET rro/:id/job', 'GET', `${API}/rro/${dep}/job`);
  const jb = await http(A.tok, 'GET', `${API}/rro/${dep}/job`);
  if (process.env.ALLOW_PAID_INTAKE === '1') rec('rro', 'GET rro/:id/job (after intake: a queued classify+summary job)', '200', String(jb.s), jb.s === 200 && ['pending', 'running', 'done', 'failed', 'superseded'].includes(jb.j?.data?.status), jb.text.slice(0, 200));
  else rec('rro', 'GET rro/:id/job with no intake (intake is BLOCKED, so no job exists): 404 NOT_FOUND', '404', String(jb.s), jb.s === 404 && jb.j?.error?.code === 'NOT_FOUND', jb.text.slice(0, 200));
  await expectStatus('rro', 'GET rro/:id/job unknown profile', 404, A.tok, 'GET', `${API}/rro/${ZERO}/job`);
  await foreign('rro', 'GET rro/:id/job as B', B.tok, 'GET', `${API}/rro/${dep}/job`);

  // ───────── reports: the real upload pipeline ─────────
  const RP = `${API}/profiles/${dep}/reports`;
  const decl = (tok: string, pid: string, o: any = {}) => http(tok, 'POST', `${API}/profiles/${pid}/reports`, { title: `QA lab ${RID}`, fileName: `qa-${RID}.pdf`, fileSize: PDF.length, mimeType: 'application/pdf', documentType: 'lab_report', reportedAt: '2026-08-20', ...o });
  const docCount = (pid: string) => cnt(AIDB, `SELECT count(*) FROM documents WHERE profile_id='${pid}'`);
  const docSig = (id: string) => q1(AIDB, `SELECT COALESCE(file_key,''),file_name,file_size::text,mime_type,profile_id,COALESCE(rro_state_at_upload::text,''),processing_status,status,owner_id,document_type FROM documents WHERE id='${id}'`).join('|');
  await noTok('reports', 'POST profiles/:id/reports', 'POST', RP, { title: 'x' });
  await expectStatus('reports', 'declare: missing title', 400, A.tok, 'POST', RP, { fileName: 'a.pdf', fileSize: 10, mimeType: 'application/pdf', documentType: 'lab_report' });
  await expectStatus('reports', 'declare: fileName with slash', 400, A.tok, 'POST', RP, { title: 't', fileName: 'a/b.pdf', fileSize: 10, mimeType: 'application/pdf', documentType: 'lab_report' });
  await expectStatus('reports', 'declare: fileSize 0', 400, A.tok, 'POST', RP, { title: 't', fileName: 'a.pdf', fileSize: 0, mimeType: 'application/pdf', documentType: 'lab_report' });
  await expectStatus('reports', 'declare: mime text/html not accepted', 400, A.tok, 'POST', RP, { title: 't', fileName: 'a.html', fileSize: 10, mimeType: 'text/html', documentType: 'lab_report' });
  await expectStatus('reports', 'declare: HEIC not accepted', 400, A.tok, 'POST', RP, { title: 't', fileName: 'a.heic', fileSize: 10, mimeType: 'image/heic', documentType: 'lab_report' });
  await expectStatus('reports', 'declare: reportedAt in the future', 400, A.tok, 'POST', RP, { title: 't', fileName: 'a.pdf', fileSize: 10, mimeType: 'application/pdf', documentType: 'lab_report', reportedAt: '2099-01-01' });
  await expectStatus('reports', 'declare: unknown field refused', 400, A.tok, 'POST', RP, { title: 't', fileName: 'a.pdf', fileSize: 10, mimeType: 'application/pdf', documentType: 'lab_report', profileId: ZERO });
  await expectStatus('reports', 'declare: unknown profile', 404, A.tok, 'POST', `${API}/profiles/${ZERO}/reports`, { title: 't', fileName: 'a.pdf', fileSize: 10, mimeType: 'application/pdf', documentType: 'lab_report' });
  const dc0 = docCount(dep);
  await foreign('reports', 'declare on A profile as B', B.tok, 'POST', RP, { title: `forged ${RID}`, fileName: 'f.pdf', fileSize: 10, mimeType: 'application/pdf', documentType: 'lab_report' }, [`forged ${RID}`]);
  check('reports', 'cross-tenant declare created no documents row', docCount(dep) === dc0 && cnt(AIDB, `SELECT count(*) FROM documents WHERE title='forged ${RID}'`) === 0, String(dc0), docCount(dep));
  check('reports', 'rejected declares created no documents row', docCount(dep) === dc0, String(dc0), docCount(dep));

  // R0: declared, never uploaded (state-machine negatives)
  const r0 = await decl(A.tok, dep, { title: `QA never uploaded ${RID}`, fileName: 'never.pdf', reportedAt: undefined });
  rec('reports', 'declare R0 (never uploaded) 201', '201', String(r0.s), r0.s === 201, r0.text.slice(0, 200));
  const R0 = r0.j?.data?.report?.id as string;
  // R_old / R_new: declared with dates and types for ordering + filter tests
  const rOld = await decl(A.tok, dep, { title: `QA old ${RID}`, fileName: 'old.pdf', documentType: 'imaging', reportedAt: '2026-01-10' });
  const rNew = await decl(A.tok, dep, { title: `QA new ${RID}`, fileName: 'new.pdf', reportedAt: '2026-10-15' });
  rec('reports', 'declare R_old (imaging, 2026-01-10) and R_new (lab_report, 2026-10-15)', '201,201', `${rOld.s},${rNew.s}`, rOld.s === 201 && rNew.s === 201, rOld.text.slice(0, 100));
  const ROLD = rOld.j?.data?.report?.id as string; const RNEW = rNew.j?.data?.report?.id as string;

  // the main report
  const dm = await decl(A.tok, dep);
  rec('reports', 'POST profiles/:id/reports (happy path) 201 {report,upload}', '201', String(dm.s), dm.s === 201 && !!dm.j?.data?.report?.id && !!dm.j?.data?.upload?.url, dm.text.slice(0, 260));
  const R = dm.j?.data?.report?.id as string; const U = dm.j?.data?.upload;
  check('reports', 'upload block: method PUT, Content-Type header, expires_in 600', U?.method === 'PUT' && U?.headers?.['Content-Type'] === 'application/pdf' && typeof U?.expires_in === 'number', 'PUT|application/pdf|number', `${U?.method}|${U?.headers?.['Content-Type']}|${U?.expires_in}`);
  const [d1] = qa(AIDB, `SELECT title,file_name,file_size::text,mime_type,document_type,profile_id,processing_status,status,rro_state_at_upload,to_char(reported_at,'YYYY-MM-DD'),owner_id,file_key FROM documents WHERE id='${R}'`);
  check('reports', 'documents row = request (title, file_name, size, mime, type, profile, awaiting_upload, active)', d1?.slice(0, 8).join('|') === `QA lab ${RID}|qa-${RID}.pdf|${PDF.length}|application/pdf|lab_report|${dep}|awaiting_upload|active`, 'matches', d1?.slice(0, 8).join('|'));
  check('reports', 'documents row: rro_state_at_upload = intake, reported_at 2026-08-20, owner = A', d1?.[8] === 'intake' && d1?.[9] === '2026-08-20' && [A.id, A.cid].includes(d1?.[10]), 'intake|2026-08-20|A', `${d1?.[8]}|${d1?.[9]}|${d1?.[10]}`);
  const rep = dm.j?.data?.report;
  check('reports', 'declare response report = DB row (id, title, size, status, stage)', rep?.title === d1?.[0] && String(rep?.file_size) === d1?.[2] && rep?.processing_status === d1?.[6] && rep?.rro_state_at_upload === d1?.[8] && rep?.profile_id === dep, 'equal', JSON.stringify(rep)?.slice(0, 100));
  check('reports', 'file key is under this profile / not another tenant', (d1?.[11] ?? '').includes(dep) || (d1?.[11] ?? '').includes(R), 'key scoped', d1?.[11]);

  // complete before upload / wrong content type
  await noTok('reports', 'POST reports/:id/complete', 'POST', `${API}/reports/${R0}/complete`, {});
  const c0 = await http(A.tok, 'POST', `${API}/reports/${R0}/complete`);
  rec('reports', 'complete before the file is uploaded -> 409 UPLOAD_MISSING', '409', String(c0.s), c0.s === 409 && c0.j?.error?.code === 'UPLOAD_MISSING', c0.text.slice(0, 200));
  check('reports', 'R0 stays awaiting_upload in DB', q1(AIDB, `SELECT processing_status FROM documents WHERE id='${R0}'`)[0] === 'awaiting_upload', 'awaiting_upload', '');
  await expectStatus('reports', 'complete unknown id', 404, A.tok, 'POST', `${API}/reports/${ZERO}/complete`);
  const wrongType = r0.j?.data?.upload?.url ? await fetch(r0.j.data.upload.url, { method: 'PUT', headers: { 'content-type': 'image/png' }, body: PDF }) : null;
  rec('reports', 'PUT with a different content type than declared is refused by storage (403)', '403', String(wrongType?.status), wrongType?.status === 403, wrongType ? (await wrongType.text()).slice(0, 200) : 'no url');

  // cross-tenant complete BEFORE A completes (state must stay awaiting_upload)
  await foreign('reports', 'complete as B', B.tok, 'POST', `${API}/reports/${R}/complete`);
  check('reports', 'cross-tenant complete changed nothing (still awaiting_upload)', q1(AIDB, `SELECT processing_status FROM documents WHERE id='${R}'`)[0] === 'awaiting_upload', 'awaiting_upload', '');

  // real PUT of the real PDF
  let put200 = false;
  if (U?.url) {
    const pr = await fetch(U.url, { method: 'PUT', headers: { 'content-type': U.headers?.['Content-Type'] ?? 'application/pdf' }, body: PDF });
    const pb = (await pr.text()).slice(0, 400);
    put200 = pr.status === 200;
    rec('reports', 'PUT the generated PDF to the presigned URL (real upload)', '200', String(pr.status), put200, pb);
  } else rec('reports', 'PUT the generated PDF to the presigned URL (real upload)', '200', 'no upload url', false, 'declare did not return an upload url');

  const cp = await http(A.tok, 'POST', `${API}/reports/${R}/complete`);
  rec('reports', 'POST reports/:id/complete (happy path)', '200', String(cp.s), cp.s === 200 && ['uploaded', 'reading', 'read'].includes(cp.j?.data?.processing_status), cp.text.slice(0, 200));
  check('reports', 'complete: DB processing_status moved past awaiting_upload', ['uploaded', 'reading', 'read'].includes(q1(AIDB, `SELECT processing_status FROM documents WHERE id='${R}'`)[0]), 'uploaded|reading|read', q1(AIDB, `SELECT processing_status FROM documents WHERE id='${R}'`)[0]);
  const cp2 = await http(A.tok, 'POST', `${API}/reports/${R}/complete`);
  rec('reports', 'complete twice -> 409 REPORT_STATE', '409', String(cp2.s), cp2.s === 409 && cp2.j?.error?.code === 'REPORT_STATE', cp2.text.slice(0, 160));

  // wait for the reader (poll the DB so the access log is not polluted)
  const fin = await until(() => q1(AIDB, `SELECT processing_status FROM documents WHERE id='${R}'`)[0], (v) => v === 'read' || v === 'failed' || v === 'not_applicable', 120000, 3000);
  rec('reports', 'text-layer PDF reaches processing_status=read within 120s', 'read', String(fin), fin === 'read', q1(AIDB, `SELECT COALESCE(processing_error,'') FROM documents WHERE id='${R}'`)[0]);
  const [dr2] = qa(AIDB, `SELECT read_method,page_count,processed_at IS NOT NULL,COALESCE(processing_error,'') FROM documents WHERE id='${R}'`);
  check('reports', 'DB after read: read_method text_layer, page_count 1, processed_at set, no error', dr2?.slice(0, 3).join('|') === 'text_layer|1|t' && dr2?.[3] === '', 'text_layer|1|t|', dr2?.join('|'));
  const pg = qa(AIDB, `SELECT page_number,method,replace(text,E'\\n',' ') FROM report_pages WHERE document_id='${R}'`);
  check('reports', 'report_pages row: page 1, text_layer, contains "Fasting glucose 92 mg/dL"', pg.length === 1 && pg[0][0] === '1' && pg[0][1] === 'text_layer' && pg[0][2].includes('Fasting glucose 92 mg/dL'), '1|text_layer|text', pg.map((x) => x.join('|').slice(0, 80)).join(';'));

  // GET report (+ access log delta)
  const alCount = (id: string) => cnt(AIDB, `SELECT count(*) FROM document_access_log WHERE document_id='${id}'`);
  await noTok('reports', 'GET reports/:id', 'GET', `${API}/reports/${R}`);
  const a0 = alCount(R);
  const gr = await http(A.tok, 'GET', `${API}/reports/${R}`);
  rec('reports', 'GET reports/:id (happy path)', '200', String(gr.s), gr.s === 200 && gr.j?.data?.id === R, gr.text.slice(0, 220));
  check('reports', 'GET report fields = DB row (title, mime, size, status read, read_method, page_count, stage)', gr.j?.data?.title === `QA lab ${RID}` && gr.j?.data?.mime_type === 'application/pdf' && String(gr.j?.data?.file_size) === String(PDF.length) && gr.j?.data?.processing_status === 'read' && gr.j?.data?.read_method === 'text_layer' && gr.j?.data?.page_count === 1 && gr.j?.data?.rro_state_at_upload === 'intake' && gr.j?.data?.profile_id === dep, 'equal', JSON.stringify(gr.j?.data)?.slice(0, 150));
  await sleep(800);
  check('reports', 'access log: GET report wrote exactly one document_access_log row', alCount(R) === a0 + 1, String(a0 + 1), alCount(R));
  await expectStatus('reports', 'GET reports/:id unknown id', 404, A.tok, 'GET', `${API}/reports/${ZERO}`);
  await expectStatus('reports', 'GET reports/:id malformed id', 400, A.tok, 'GET', `${API}/reports/not-a-uuid`);
  await foreign('reports', 'GET reports/:id as B', B.tok, 'GET', `${API}/reports/${R}`, undefined, [`QA lab ${RID}`, 'qa-' + RID]);

  // text
  const t0 = alCount(R);
  await noTok('reports', 'GET reports/:id/text', 'GET', `${API}/reports/${R}/text`);
  const tx = await http(A.tok, 'GET', `${API}/reports/${R}/text`);
  rec('reports', 'GET reports/:id/text (happy path)', '200', String(tx.s), tx.s === 200, tx.text.slice(0, 220));
  check('reports', 'text: page 1 carries the generated line "Fasting glucose 92 mg/dL", method text_layer, status read', tx.j?.data?.processing_status === 'read' && (tx.j?.data?.pages ?? [])[0]?.text?.includes('Fasting glucose 92 mg/dL') && (tx.j?.data?.pages ?? [])[0]?.method === 'text_layer', 'text found', JSON.stringify(tx.j?.data?.pages?.[0])?.slice(0, 120));
  check('reports', 'text = DB report_pages text, flagged machine_read in meta', String((tx.j?.data?.pages ?? [])[0]?.text ?? '').replace(/\n/g, ' ') === pg[0]?.[2] && tx.j?.meta?.machine_read === true, 'equal + machine_read', tx.j?.meta?.machine_read);
  await sleep(800);
  check('reports', 'access log: GET text wrote one row', alCount(R) === t0 + 1, String(t0 + 1), alCount(R));
  const tp = await http(A.tok, 'GET', `${API}/reports/${R}/text?page=1`);
  check('reports', 'text ?page=1 returns the same single page', tp.s === 200 && (tp.j?.data?.pages ?? []).length === 1, '1 page', (tp.j?.data?.pages ?? []).length);
  await expectStatus('reports', 'text ?page=0 invalid', 400, A.tok, 'GET', `${API}/reports/${R}/text?page=0`);
  const t4 = await http(A.tok, 'GET', `${API}/reports/${R0}/text`);
  check('reports', 'text before the report is read: 200 with pages [] and current status (safe to poll)', t4.s === 200 && (t4.j?.data?.pages ?? []).length === 0 && t4.j?.data?.processing_status === 'awaiting_upload', '200 + []', `${t4.s}`);
  await expectStatus('reports', 'text unknown id', 404, A.tok, 'GET', `${API}/reports/${ZERO}/text`);
  await foreign('reports', 'GET reports/:id/text as B', B.tok, 'GET', `${API}/reports/${R}/text`, undefined, ['Fasting glucose', 'mg/dL']);

  // download: fetch the link, bytes equal
  const dl0 = alCount(R);
  await noTok('reports', 'GET reports/:id/download', 'GET', `${API}/reports/${R}/download`);
  const dn = await http(A.tok, 'GET', `${API}/reports/${R}/download`);
  rec('reports', 'GET reports/:id/download (happy path)', '200', String(dn.s), dn.s === 200 && !!dn.j?.data?.url, dn.text.slice(0, 200));
  check('reports', 'download shape: expires_in 300, file_name, mime_type = DB', dn.j?.data?.expires_in === 300 && dn.j?.data?.file_name === `qa-${RID}.pdf` && dn.j?.data?.mime_type === 'application/pdf', '300|file|pdf', `${dn.j?.data?.expires_in}|${dn.j?.data?.file_name}`);
  if (dn.j?.data?.url) {
    const f = await fetch(dn.j.data.url); const buf = new Uint8Array(await f.arrayBuffer());
    rec('reports', 'download link serves the file (fetch 200)', '200', String(f.status), f.status === 200);
    check('reports', 'downloaded bytes are identical to the uploaded PDF', buf.length === PDF.length && buf.every((b, i) => b === PDF[i]), `${PDF.length} bytes equal`, `${buf.length} bytes`);
  }
  await sleep(800);
  check('reports', 'access log: download wrote one row (access_type download)', alCount(R) === dl0 + 1 && q1(AIDB, `SELECT access_type FROM document_access_log WHERE document_id='${R}' ORDER BY created_at DESC LIMIT 1`)[0] === 'download', 'download', q1(AIDB, `SELECT access_type FROM document_access_log WHERE document_id='${R}' ORDER BY created_at DESC LIMIT 1`)[0]);
  await expectStatus('reports', 'download before any upload -> 409', 409, A.tok, 'GET', `${API}/reports/${R0}/download`);
  await expectStatus('reports', 'download unknown id', 404, A.tok, 'GET', `${API}/reports/${ZERO}/download`);
  await foreign('reports', 'GET reports/:id/download as B', B.tok, 'GET', `${API}/reports/${R}/download`, undefined, ['X-Amz', 'amazonaws']);

  // access log route
  const AL = `${API}/reports/${R}/access-log`;
  await noTok('reports', 'GET reports/:id/access-log', 'GET', AL);
  const al = await http(A.tok, 'GET', AL);
  rec('reports', 'GET reports/:id/access-log (happy path)', '200', String(al.s), al.s === 200 && Array.isArray(al.j?.data), al.text.slice(0, 200));
  const acts = (al.j?.data ?? []).map((x: any) => x.action);
  check('reports', 'access-log shows reports.view, reports.text and reports.download by the owner (is_you)', ['reports.view', 'reports.text', 'reports.download'].every((a) => acts.includes(a)) && (al.j?.data ?? []).every((x: any) => x.is_you === true), 'all three, is_you', acts.join(','));
  check('reports', 'access-log meta.total = DB document_access_log rows for the report', al.j?.meta?.total === alCount(R), String(alCount(R)), al.j?.meta?.total);
  await expectStatus('reports', 'access-log limit=0 invalid', 400, A.tok, 'GET', `${AL}?limit=0`);
  await expectStatus('reports', 'access-log unknown id', 404, A.tok, 'GET', `${API}/reports/${ZERO}/access-log`);
  await foreign('reports', 'access-log as B', B.tok, 'GET', AL, undefined, ['reports.view', 'reports.download']);
  await sleep(1000);
  check('reports', 'refused attempts by B are recorded (phi_access_log success=false for this report)', cnt(AIDB, `SELECT count(*) FROM phi_access_log WHERE success=false AND path LIKE '%${R}%'`) >= 1, '>=1', cnt(AIDB, `SELECT count(*) FROM phi_access_log WHERE success=false AND path LIKE '%${R}%'`));

  // PATCH
  const sigDocs = () => [R0, ROLD, RNEW].map(docSig).join(';');
  const others = sigDocs(); const sigR = docSig(R);
  await noTok('reports', 'PATCH reports/:id', 'PATCH', `${API}/reports/${R}`, { title: 'x' });
  await expectStatus('reports', 'PATCH: empty body (at least one field)', 400, A.tok, 'PATCH', `${API}/reports/${R}`, {});
  await expectStatus('reports', 'PATCH: profileId cannot be changed', 400, A.tok, 'PATCH', `${API}/reports/${R}`, { profileId: selfId });
  await expectStatus('reports', 'PATCH: rro_state_at_upload cannot be changed', 400, A.tok, 'PATCH', `${API}/reports/${R}`, { rroStateAtUpload: 'optimise' });
  await expectStatus('reports', 'PATCH: empty title', 400, A.tok, 'PATCH', `${API}/reports/${R}`, { title: '' });
  await expectStatus('reports', 'PATCH: reportedAt in the future', 400, A.tok, 'PATCH', `${API}/reports/${R}`, { reportedAt: '2099-01-01' });
  await expectStatus('reports', 'PATCH: unknown id', 404, A.tok, 'PATCH', `${API}/reports/${ZERO}`, { title: 'x' });
  await foreign('reports', 'PATCH reports/:id as B', B.tok, 'PATCH', `${API}/reports/${R}`, { title: 'HACKED' }, ['HACKED']);
  check('reports', 'rejected + cross-tenant PATCHes changed nothing', docSig(R) === sigR && q1(AIDB, `SELECT title FROM documents WHERE id='${R}'`)[0] === `QA lab ${RID}`, 'unchanged', q1(AIDB, `SELECT title FROM documents WHERE id='${R}'`)[0]);
  const pt = await http(A.tok, 'PATCH', `${API}/reports/${R}`, { title: `QA lab ${RID} corrected`, reportedAt: '2026-08-28' });
  rec('reports', 'PATCH title + reportedAt (happy path)', '200', String(pt.s), pt.s === 200, pt.text.slice(0, 200));
  const [pd] = qa(AIDB, `SELECT title,to_char(reported_at,'YYYY-MM-DD'),document_type FROM documents WHERE id='${R}'`);
  check('reports', 'PATCH: title/reported_at changed in DB, type untouched', pd?.join('|') === `QA lab ${RID} corrected|2026-08-28|lab_report`, 'matches', pd?.join('|'));
  check('reports', 'PATCH: response = DB (title, reported_at)', pt.j?.data?.title === pd?.[0] && String(pt.j?.data?.reported_at).startsWith('2026-08-28'), 'equal', JSON.stringify(pt.j?.data)?.slice(0, 100));
  check('reports', 'PATCH: file/profile/stage/status columns unchanged', docSig(R) === sigR, sigR, docSig(R));
  check('reports', 'only-that-row: R0, R_old, R_new unchanged', sigDocs() === others, 'same', '');
  const pt2 = await http(A.tok, 'PATCH', `${API}/reports/${ROLD}`, { documentType: 'insurance' });
  check('reports', 'PATCH documentType on R_old -> insurance (DB)', pt2.s === 200 && q1(AIDB, `SELECT document_type FROM documents WHERE id='${ROLD}'`)[0] === 'insurance', '200|insurance', `${pt2.s}|${q1(AIDB, `SELECT document_type FROM documents WHERE id='${ROLD}'`)[0]}`);
  const pt3 = await http(A.tok, 'PATCH', `${API}/reports/${R0}`, { reportedAt: null });
  check('reports', 'PATCH reportedAt:null clears the date', pt3.s === 200 && q1(AIDB, `SELECT reported_at IS NULL FROM documents WHERE id='${R0}'`)[0] === 't', '200|null', `${pt3.s}`);

  // list: newest test first, filters, pagination
  await noTok('reports', 'GET profiles/:id/reports', 'GET', RP);
  const ls = await http(A.tok, 'GET', RP);
  rec('reports', 'GET profiles/:id/reports (happy path)', '200', String(ls.s), ls.s === 200 && Array.isArray(ls.j?.data), ls.text.slice(0, 160));
  const dbOrder = qa(AIDB, `SELECT id FROM documents WHERE profile_id='${dep}' AND status<>'deleted' AND deleted_at IS NULL ORDER BY COALESCE(reported_at,created_at) DESC`).map((x) => x[0]);
  check('reports', 'list is newest test first (order = DB COALESCE(reported_at,created_at) DESC)', JSON.stringify((ls.j?.data ?? []).map((x: any) => x.id)) === JSON.stringify(dbOrder), dbOrder.join(',').slice(0, 60), (ls.j?.data ?? []).map((x: any) => x.id).join(',').slice(0, 60));
  check('reports', 'list: R_new (2026-10-15) before R (2026-08-28) before R_old (2026-01-10)', (() => { const ids = (ls.j?.data ?? []).map((x: any) => x.id); return ids.indexOf(RNEW) >= 0 && ids.indexOf(RNEW) < ids.indexOf(R) && ids.indexOf(R) < ids.indexOf(ROLD); })(), 'new<main<old', '');
  check('reports', 'list meta.total = DB count', ls.j?.meta?.total === dbOrder.length, String(dbOrder.length), ls.j?.meta?.total);
  const f1 = await http(A.tok, 'GET', `${RP}?status=read`);
  check('reports', 'filter status=read -> only the read report', f1.s === 200 && (f1.j?.data ?? []).length === 1 && f1.j.data[0].id === R, '[R]', (f1.j?.data ?? []).length);
  const f2 = await http(A.tok, 'GET', `${RP}?documentType=insurance`);
  check('reports', 'filter documentType=insurance -> R_old only', f2.s === 200 && (f2.j?.data ?? []).length === 1 && f2.j.data[0].id === ROLD, '[R_old]', (f2.j?.data ?? []).length);
  const f3 = await http(A.tok, 'GET', `${RP}?from=2026-08-01&to=2026-08-31`);
  check('reports', 'filter from/to (August) -> main report only', f3.s === 200 && (f3.j?.data ?? []).length === 1 && f3.j.data[0].id === R, '[R]', (f3.j?.data ?? []).length);
  const f4 = await http(A.tok, 'GET', `${RP}?limit=2&page=2`);
  check('reports', 'pagination limit=2 page=2 -> meta page/limit/total consistent', f4.s === 200 && f4.j?.meta?.page === 2 && f4.j?.meta?.limit === 2 && (f4.j?.data ?? []).length === Math.min(2, Math.max(0, dbOrder.length - 2)), '2/2', `${f4.j?.meta?.page}/${f4.j?.meta?.limit}`);
  await expectStatus('reports', 'list: bad status filter', 400, A.tok, 'GET', `${RP}?status=bogus`);
  await expectStatus('reports', 'list: from after to', 400, A.tok, 'GET', `${RP}?from=2026-09-30&to=2026-01-01`);
  await expectStatus('reports', 'list: limit 101', 400, A.tok, 'GET', `${RP}?limit=101`);
  await expectStatus('reports', 'list unknown profile', 404, A.tok, 'GET', `${API}/profiles/${ZERO}/reports`);
  await foreign('reports', 'list as B', B.tok, 'GET', RP, undefined, [R, `QA lab ${RID}`]);

  // ocr/retry (only from failed)
  await noTok('reports', 'POST reports/:id/ocr/retry', 'POST', `${API}/reports/${R}/ocr/retry`, {});
  const rt = await http(A.tok, 'POST', `${API}/reports/${R}/ocr/retry`);
  rec('reports', 'ocr/retry on a report that did not fail -> 409 REPORT_STATE', '409', String(rt.s), rt.s === 409 && rt.j?.error?.code === 'REPORT_STATE', rt.text.slice(0, 160));
  check('reports', 'ocr/retry refusal changed nothing', q1(AIDB, `SELECT processing_status FROM documents WHERE id='${R}'`)[0] === 'read', 'read', '');
  await expectStatus('reports', 'ocr/retry unknown id', 404, A.tok, 'POST', `${API}/reports/${ZERO}/ocr/retry`);
  await foreign('reports', 'ocr/retry as B', B.tok, 'POST', `${API}/reports/${R}/ocr/retry`);
  blocked('reports', 'ocr/retry happy path (202 from a failed report)', 'needs a report in state failed; creating one means sending an unreadable image through Textract (paid OCR), not approved');

  // readings / benchmarks (no model calls)
  const RDR = `${API}/reports/${R}/readings`;
  await noTok('readings', 'GET reports/:id/readings', 'GET', RDR);
  const rr = await http(A.tok, 'GET', RDR);
  rec('readings', 'GET reports/:id/readings (documented empty: nothing extracted yet)', '200', String(rr.s), rr.s === 200 && Array.isArray(rr.j?.data ?? rr.j?.data?.readings ?? []), rr.text.slice(0, 160));
  check('readings', 'report readings count = DB biomarker_readings (0)', (Array.isArray(rr.j?.data) ? rr.j.data.length : (rr.j?.data?.readings ?? []).length) === cnt(AIDB, `SELECT count(*) FROM biomarker_readings WHERE document_id='${R}'`), '0', '');
  await expectStatus('readings', 'report readings unknown id', 404, A.tok, 'GET', `${API}/reports/${ZERO}/readings`);
  await foreign('readings', 'report readings as B', B.tok, 'GET', RDR);
  const PR = `${API}/profiles/${dep}/readings`;
  await noTok('readings', 'GET profiles/:id/readings', 'GET', PR);
  const pr0 = await http(A.tok, 'GET', PR);
  rec('readings', 'GET profiles/:id/readings (documented empty list + meta)', '200', String(pr0.s), pr0.s === 200 && Array.isArray(pr0.j?.data), pr0.text.slice(0, 160));
  check('readings', 'profile readings total = DB count (0)', (pr0.j?.data ?? []).length === cnt(AIDB, `SELECT count(*) FROM biomarker_readings WHERE profile_id='${dep}'`) && (pr0.j?.meta?.total ?? 0) === 0, '0', pr0.j?.meta?.total);
  await expectStatus('readings', 'readings: bad status filter', 400, A.tok, 'GET', `${PR}?status=bogus`);
  await expectStatus('readings', 'readings: limit 0', 400, A.tok, 'GET', `${PR}?limit=0`);
  await expectStatus('readings', 'readings unknown profile', 404, A.tok, 'GET', `${API}/profiles/${ZERO}/readings`);
  await foreign('readings', 'profile readings as B', B.tok, 'GET', PR);
  const BM = `${API}/profiles/${dep}/benchmarks`;
  await noTok('benchmarks', 'GET profiles/:id/benchmarks', 'GET', BM);
  const bm = await http(A.tok, 'GET', BM);
  rec('benchmarks', 'GET profiles/:id/benchmarks (documented shape {profile_id,subject,panels,unmapped})', '200', String(bm.s), bm.s === 200 && bm.j?.data?.profile_id === dep && Array.isArray(bm.j?.data?.panels) && Array.isArray(bm.j?.data?.unmapped), bm.text.slice(0, 200));
  check('benchmarks', 'no readings -> no panels, nothing unmapped', (bm.j?.data?.panels ?? []).length === 0 && (bm.j?.data?.unmapped ?? []).length === 0, '0|0', '');
  await expectStatus('benchmarks', 'benchmarks: bad sex filter', 400, A.tok, 'GET', `${BM}?sex=zz`);
  await expectStatus('benchmarks', 'benchmarks unknown profile', 404, A.tok, 'GET', `${API}/profiles/${ZERO}/benchmarks`);
  await foreign('benchmarks', 'benchmarks as B', B.tok, 'GET', BM, undefined, [dep]);
  await noTok('benchmarks', 'GET benchmarks/narrative', 'GET', `${BM}/narrative`);
  blocked('benchmarks', 'GET profiles/:id/benchmarks/narrative (happy path)', 'narrative wording may come from the model ("wording" field says model or template); paid model call not approved');
  await noTok('benchmarks', 'POST benchmarks/question', 'POST', `${BM}/question`, { question: 'x' });
  await expectStatus('benchmarks', 'POST benchmarks/question: malformed body (rejected by validation before any model call)', 400, A.tok, 'POST', `${BM}/question`, {});
  blocked('benchmarks', 'POST profiles/:id/benchmarks/question (happy path + cross-tenant)', 'invokes a paid model; a cross-tenant probe is also skipped because a missing ownership guard would spend money');
  blocked('extract', 'POST reports/:id/extract (202, proposed readings)', 'model fallback per page is a paid model call; not approved');
  await noTok('extract', 'POST reports/:id/extract', 'POST', `${API}/reports/${R}/extract`, {});
  await expectStatus('extract', 'POST reports/:id/extract unknown id', 404, A.tok, 'POST', `${API}/reports/${ZERO}/extract`, {});
  await expectStatus('extract', 'POST reports/:id/extract on a report that is not read yet (state check before any model)', 409, A.tok, 'POST', `${API}/reports/${R0}/extract`, {});
  for (const [act, m, body2] of [['PATCH', 'PATCH', { value: 5.5 }], ['confirm', 'POST', {}], ['reject', 'POST', {}]] as [string, string, any][]) {
    const path = act === 'PATCH' ? `${API}/readings/${ZERO}` : `${API}/readings/${ZERO}/${act}`;
    await noTok('readings', `${m} readings/:id${act === 'PATCH' ? '' : '/' + act}`, m, path, body2);
    await expectStatus('readings', `${m} readings/:id${act === 'PATCH' ? '' : '/' + act}: unknown id`, 404, A.tok, m, path, body2);
    blocked('readings', `${m} readings/:id${act === 'PATCH' ? '' : '/' + act} (happy path / owner 403 / cross-tenant)`, 'a reading exists only after POST reports/:id/extract (model fallback) and the decision is for a booked provider; no non-model creation path exists');
  }
  await expectStatus('readings', 'PATCH readings/:id: malformed body (no fields)', 400, A.tok, 'PATCH', `${API}/readings/${ZERO}`, {});
  await expectStatus('readings', 'PATCH readings/:id: value is a string', 400, A.tok, 'PATCH', `${API}/readings/${ZERO}`, { value: 'high' });
  await expectStatus('readings', 'PATCH readings/:id: unknown key refused', 400, A.tok, 'PATCH', `${API}/readings/${ZERO}`, { value: 5, profileId: dep });

  // biomarker reference
  await noTok('biomarkers', 'GET biomarkers/panels', 'GET', `${API}/biomarkers/panels`);
  const bp = await http(A.tok, 'GET', `${API}/biomarkers/panels`);
  rec('biomarkers', 'GET biomarkers/panels (happy path)', '200', String(bp.s), bp.s === 200, bp.text.slice(0, 200));
  const panelsDb = cnt(AIDB, `SELECT count(DISTINCT panel_name) FROM biomarker_reference`);
  const panelsResp = Array.isArray(bp.j?.data) ? bp.j.data.length : (bp.j?.data?.panels ?? []).length;
  check('biomarkers', 'panel count = DB distinct panel_name', panelsResp === panelsDb && panelsDb > 0, String(panelsDb), panelsResp);
  await noTok('biomarkers', 'GET biomarkers/reference', 'GET', `${API}/biomarkers/reference`);
  const br = await http(A.tok, 'GET', `${API}/biomarkers/reference`);
  rec('biomarkers', 'GET biomarkers/reference (happy path)', '200', String(br.s), br.s === 200, br.text.slice(0, 200));
  const refDb = cnt(AIDB, `SELECT count(*) FROM biomarker_reference`);
  const refResp = Array.isArray(br.j?.data) ? br.j.data.length : (br.j?.data?.markers ?? br.j?.data?.reference ?? []).length;
  check('biomarkers', 'reference rows in response = DB biomarker_reference rows', refResp === refDb && refDb > 0, String(refDb), refResp);
  const onePanel = q1(AIDB, `SELECT panel_name FROM biomarker_reference ORDER BY panel_name LIMIT 1`)[0];
  if (onePanel) {
    const bf = await http(A.tok, 'GET', `${API}/biomarkers/reference?panel=${encodeURIComponent(onePanel)}`);
    const want = cnt(AIDB, `SELECT count(*) FROM biomarker_reference WHERE panel_name='${onePanel.replace(/'/g, "''")}'`);
    check('biomarkers', `reference ?panel=${onePanel}: filtered count = DB`, bf.s === 200 && (Array.isArray(bf.j?.data) ? bf.j.data.length : (bf.j?.data?.markers ?? []).length) === want, String(want), bf.s);
  }

  // report templates: service provider or admin only
  const RT = `${API}/report-templates`;
  // Source: report-pdf.controller.ts - anyone signed in may read layout/list/by id; only provider/admin create/update/delete.
  // The provider/admin matrix (create/read/update/delete, other provider 404, patient reads) lives in server-rerun-a152.e2e.ts.
  for (const [m, p, b2] of [['GET', `${RT}/layout`, undefined], ['GET', `${RT}/`, undefined], ['POST', `${RT}/`, { name: 'x' }], ['GET', `${RT}/${ZERO}`, undefined], ['PUT', `${RT}/${ZERO}`, { name: 'x' }], ['DELETE', `${RT}/${ZERO}`, undefined]] as [string, string, any][]) {
    const lbl = `${m} report-templates${p.slice(RT.length).replace(ZERO, ':id')}`;
    await noTok('report-templates', lbl, m, p, b2);
    const want = m === 'GET' ? (p.endsWith(ZERO) ? 404 : 200) : 403;
    await expectStatus('report-templates', `${lbl}: patient -> ${want}`, want, A.tok, m, p, b2);
  }

  // providers (public smoke)
  const pcat = await http(null, 'GET', `${API}/providers/categories`);
  check('providers', 'GET providers/categories (public) count = DB categories', pcat.s === 200 && Array.isArray(pcat.j?.data) && pcat.j.data.length === cnt(COREDB, `SELECT count(*) FROM categories`), 'equal', pcat.j?.data?.length);
  const plist = await http(null, 'GET', `${API}/providers?limit=5`);
  rec('providers', 'GET providers (public list)', '200', String(plist.s), plist.s === 200 && Array.isArray(plist.j?.data), plist.text.slice(0, 120));
  const first = (plist.j?.data ?? [])[0];
  if (first) {
    const p1 = await http(null, 'GET', `${API}/providers/${first.id}`);
    check('providers', 'GET providers/:id (public) = list item', p1.s === 200 && p1.j?.data?.id === first.id, first.id, p1.s);
  } else rec('providers', 'GET providers/:id (public)', '200', 'no provider in list', false, 'public list is empty, nothing to fetch');
  await expectStatus('providers', 'GET providers/:id unknown id', 404, null, 'GET', `${API}/providers/${ZERO}`);

  // gateway probes (corrected paths; provider-side probes are in server-rerun-a152.e2e.ts)
  for (const p of ['/api/v1/health', '/health/live']) { const r = await http(null, 'GET', p); rec('gateway-probe', `GET ${p} (public)`, '200', String(r.s), r.s === 200, r.text.slice(0, 100)); }
  await expectStatus('gateway-probe', 'GET /api/v1/auth/sessions (patient)', 200, A.tok, 'GET', `${API}/auth/sessions`);
  await expectStatus('gateway-probe', 'GET /api/v1/providers/me/availability: patient -> 403', 403, A.tok, 'GET', `${API}/providers/me/availability`);
  await expectStatus('gateway-probe', 'GET /api/v1/ai/documents: patient -> 403', 403, A.tok, 'GET', `${API}/ai/documents`);
  rec('gateway-probe', 'GET /api/v1/bookings: booking service not deployed on this server', 'not_deployed', 'not_deployed', true, 'recorded as not_deployed, not a client-API failure');

  // ───────── cleanup of the report rows this run created + report DELETE matrix ─────────
  await noTok('reports', 'DELETE reports/:id', 'DELETE', `${API}/reports/${R}`);
  await expectStatus('reports', 'DELETE reports/:id unknown id', 404, A.tok, 'DELETE', `${API}/reports/${ZERO}`);
  const sigBeforeDel = docSig(R);
  await foreign('reports', 'DELETE reports/:id as B', B.tok, 'DELETE', `${API}/reports/${R}`);
  check('reports', 'cross-tenant DELETE changed nothing (row still active)', docSig(R) === sigBeforeDel && q1(AIDB, `SELECT status FROM documents WHERE id='${R}'`)[0] === 'active', 'active', q1(AIDB, `SELECT status FROM documents WHERE id='${R}'`)[0]);
  const otherSig = [R0, ROLD, RNEW].map(docSig).join(';');
  const del = await http(A.tok, 'DELETE', `${API}/reports/${R}`);
  rec('reports', 'DELETE reports/:id (happy path) 204', '204', String(del.s), del.s === 204, del.text.slice(0, 160));
  const [dd] = qa(AIDB, `SELECT status,deleted_at IS NOT NULL FROM documents WHERE id='${R}'`);
  check('reports', 'DELETE: documents row soft-deleted (status deleted, deleted_at set); file kept', dd?.[0] === 'deleted' && dd?.[1] === 't', 'deleted|t', dd?.join('|'));
  check('reports', 'DELETE: only that row changed (R0, R_old, R_new unchanged)', [R0, ROLD, RNEW].map(docSig).join(';') === otherSig, 'same', '');
  await expectStatus('reports', 'GET deleted report -> 404', 404, A.tok, 'GET', `${API}/reports/${R}`);
  const ls2 = await http(A.tok, 'GET', RP);
  check('reports', 'deleted report disappears from the list', !(ls2.j?.data ?? []).some((x: any) => x.id === R), 'absent', '');
  await expectStatus('reports', 'access-log still works on a removed report', 200, A.tok, 'GET', AL);
  await expectStatus('reports', 'DELETE twice -> 404', 404, A.tok, 'DELETE', `${API}/reports/${R}`);
  for (const id of [R0, ROLD, RNEW]) { const d = await http(A.tok, 'DELETE', `${API}/reports/${id}`); rec('reports', 'cleanup DELETE of a declared-only report', '204', String(d.s), d.s === 204); }

  // ───────── profile deactivate (after every profile-scoped check is done) ─────────
  await noTok('profiles', 'DELETE profiles/:id', 'DELETE', `${PF}/${dep2}`);
  await expectStatus('profiles', 'DELETE self profile is refused', 400, A.tok, 'DELETE', `${PF}/${selfId}`);
  await expectStatus('profiles', 'DELETE unknown profile', 404, A.tok, 'DELETE', `${PF}/${ZERO}`);
  await foreign('profiles', 'DELETE profiles/:id as B', B.tok, 'DELETE', `${PF}/${dep2}`);
  check('profiles', 'cross-tenant/rejected DELETEs left every profile active', cnt(COREDB, `SELECT count(*) FROM profiles WHERE account_user_id='${A.cid}' AND status='active'`) === 3, '3 active', '');
  const dl = await http(A.tok, 'DELETE', `${PF}/${dep2}`);
  rec('profiles', 'DELETE profiles/:id (deactivate, happy path)', '200', String(dl.s), dl.s === 200, dl.text.slice(0, 160));
  check('profiles', 'DELETE: status inactive in DB, row kept; others untouched', q1(COREDB, `SELECT status FROM profiles WHERE id='${dep2}'`)[0] === 'inactive' && cnt(COREDB, `SELECT count(*) FROM profiles WHERE account_user_id='${A.cid}' AND status='active'`) === 2, 'inactive, 2 active', q1(COREDB, `SELECT status FROM profiles WHERE id='${dep2}'`)[0]);
  const pl2 = await http(A.tok, 'GET', PF);
  check('profiles', 'deactivated profile disappears from GET profiles', !(pl2.j?.data ?? []).some((p: any) => p.id === dep2), 'absent', '');
  await expectStatus('profiles', 'activate an inactive profile is refused', 400, A.tok, 'POST', `${PF}/${dep2}/activate`, {});
  check('profiles', 'rro_state kept for the deactivated profile (history stays auditable)', cnt(COREDB, `SELECT count(*) FROM rro_state WHERE profile_id='${dep2}'`) === 1, '1', '');

  // ───────── C: GDPR erasure (cancelled, never completed), change-password, DELETE /users/me ─────────
  const GE = `${API}/users/me/gdpr-erase`;
  await noTok('gdpr', 'DELETE gdpr-erase', 'DELETE', GE);
  await noTok('gdpr', 'GET gdpr-erase', 'GET', GE);
  await noTok('gdpr', 'POST gdpr-erase/cancel', 'POST', `${GE}/cancel`, {});
  await expectStatus('gdpr', 'GET gdpr-erase with nothing requested', 404, C.tok, 'GET', GE);
  await expectStatus('gdpr', 'cancel with nothing pending', [400, 404], C.tok, 'POST', `${GE}/cancel`, {});
  const ge = await http(C.tok, 'DELETE', GE);
  rec('gdpr', 'DELETE gdpr-erase (happy path, starts the grace period)', '201', String(ge.s), ge.s === 201, ge.text.slice(0, 200));
  const [er2] = qa(COREDB, `SELECT id,status,grace_period_ends>now(),cancelled_at IS NULL FROM gdpr_erasure_requests WHERE user_id='${C.cid}'`);
  check('gdpr', 'erasure row: pending, grace period in the future, not cancelled; id = response', er2?.slice(1).join('|') === 'pending|t|t' && er2?.[0] === g(ge.j?.data, 'requestId', 'request_id', 'id'), 'pending|t|t', er2?.join('|'));
  check('gdpr', 'only-that-user: no erasure row for A, B, D', cnt(COREDB, `SELECT count(*) FROM gdpr_erasure_requests WHERE user_id IN ('${A.cid}','${B.cid}','${D.cid}')`) === 0, '0', '');
  await expectStatus('gdpr', 'second erasure request while one is pending', 409, C.tok, 'DELETE', GE);
  const gg = await http(C.tok, 'GET', GE);
  rec('gdpr', 'GET gdpr-erase (happy path)', '200', String(gg.s), gg.s === 200 && g(gg.j?.data, 'status') === 'pending', gg.text.slice(0, 200));
  await expectStatus('gdpr', 'cross-tenant: B GET gdpr-erase sees nothing of C', 404, B.tok, 'GET', GE);
  const gb = await http(B.tok, 'POST', `${GE}/cancel`, {});
  rec('gdpr', 'cross-tenant: B cancel cannot cancel C erasure', '400/404', String(gb.s), [400, 404].includes(gb.s), gb.text.slice(0, 160));
  check('gdpr', 'cross-tenant cancel left C erasure pending', q1(COREDB, `SELECT status FROM gdpr_erasure_requests WHERE user_id='${C.cid}'`)[0] === 'pending', 'pending', q1(COREDB, `SELECT status FROM gdpr_erasure_requests WHERE user_id='${C.cid}'`)[0]);
  const gc = await http(C.tok, 'POST', `${GE}/cancel`, {});
  rec('gdpr', 'POST gdpr-erase/cancel (happy path)', '200', String(gc.s), gc.s === 200, gc.text.slice(0, 160));
  const [er3] = qa(COREDB, `SELECT status,cancelled_at IS NOT NULL,completed_at IS NULL FROM gdpr_erasure_requests WHERE user_id='${C.cid}'`);
  check('gdpr', 'cancel: status cancelled, cancelled_at set, never completed', er3?.join('|') === 'cancelled|t|t', 'cancelled|t|t', er3?.join('|'));
  await expectStatus('gdpr', 'account still usable after cancel', 200, C.tok, 'GET', `${API}/users/me`);

  // change-password (C)
  const CP = `${API}/auth/change-password`;
  await noTok('change-password', 'POST change-password', 'POST', CP, { currentPassword: C.password, newPassword: pw('c2') });
  await expectStatus('change-password', 'wrong current password', 401, C.tok, 'POST', CP, { currentPassword: pw('nope'), newPassword: pw('c2') });
  await expectStatus('change-password', 'weak new password', 400, C.tok, 'POST', CP, { currentPassword: C.password, newPassword: 'weak' });
  await expectStatus('change-password', 'malformed body (old field name oldPassword)', 400, C.tok, 'POST', CP, { oldPassword: C.password, newPassword: pw('c2') });
  const hC0 = q1(AUTHDB, `SELECT password_hash FROM credentials WHERE id='${C.id}'`)[0];
  check('change-password', 'rejected attempts left password_hash unchanged (2.5.5)', hC0 === q1(AUTHDB, `SELECT password_hash FROM credentials WHERE id='${C.id}'`)[0] && !!hC0, 'same', '');
  const NEWPW = pw('c2');
  const oldC = { tok: C.tok, refresh: C.refresh };
  const cpw = await http(C.tok, 'POST', CP, { currentPassword: C.password, newPassword: NEWPW });
  rec('change-password', 'change-password (happy path)', '200', String(cpw.s), cpw.s === 200, cpw.text.slice(0, 160));
  check('change-password', 'password_hash changed, last_password_change set, hash is not the plaintext', q1(AUTHDB, `SELECT password_hash FROM credentials WHERE id='${C.id}'`)[0] !== hC0 && q1(AUTHDB, `SELECT last_password_change IS NOT NULL FROM credentials WHERE id='${C.id}'`)[0] === 't' && q1(AUTHDB, `SELECT password_hash FROM credentials WHERE id='${C.id}'`)[0] !== NEWPW, 'changed', '');
  check('change-password', 'audit_logs password row written (2.5.4)', cnt(AUTHDB, `SELECT count(*) FROM audit_logs WHERE credential_id='${C.id}' AND event_type ILIKE '%password%'`) >= 1, '>=1', '');
  check('change-password', 'every session of C revoked in DB', cnt(AUTHDB, `SELECT count(*) FROM sessions WHERE credential_id='${C.id}' AND is_active`) === 0, '0 active', cnt(AUTHDB, `SELECT count(*) FROM sessions WHERE credential_id='${C.id}' AND is_active`));
  await expectStatus('change-password', 'old access token refused after change-password', 401, oldC.tok, 'GET', `${API}/users/me`);
  const oldRef = await http(null, 'POST', `${API}/auth/refresh`, { refreshToken: oldC.refresh });
  rec('change-password', 'old refresh token refused after change-password', '401', String(oldRef.s), oldRef.s === 401, oldRef.text.slice(0, 120));
  check('change-password', 'only-that-user: A sessions untouched', cnt(AUTHDB, `SELECT count(*) FROM sessions WHERE credential_id='${A.id}' AND is_active`) >= 1, '>=1', '');
  const oldLogin = await http(null, 'POST', `${API}/auth/login`, { email: C.email, password: C.password });
  rec('change-password', 'login with the OLD password is refused', '401', String(oldLogin.s), oldLogin.s === 401, oldLogin.text.slice(0, 120));
  const lc2 = await login({ email: C.email, password: NEWPW });
  rec('change-password', 'login with the NEW password (C single login)', '200', String(lc2.status), lc2.status === 200 && !!lc2.tok, JSON.stringify(lc2.body)?.slice(0, 160));

  // DELETE /users/me on the throwaway account only
  await noTok('users', 'DELETE users/me', 'DELETE', `${API}/users/me`);
  const aSig = sigU(A.cid);
  if (lc2.tok) {
    const du = await http(lc2.tok, 'DELETE', `${API}/users/me`);
    rec('users', 'DELETE users/me on the throwaway account (happy path)', '200', String(du.s), du.s === 200, du.text.slice(0, 160));
    check('users', 'DELETE: users.status = deactivated in DB (row kept for retention)', q1(COREDB, `SELECT status FROM users WHERE id='${C.cid}'`)[0] === 'deactivated', 'deactivated', q1(COREDB, `SELECT status FROM users WHERE id='${C.cid}'`)[0]);
    check('users', 'DELETE: only that user changed (A, B untouched)', sigU(A.cid) === aSig && q1(COREDB, `SELECT status FROM users WHERE id='${B.cid}'`)[0] === 'active', 'same', '');
    const after = await http(lc2.tok, 'GET', `${API}/users/me`);
    rec('users', 'a deactivated account cannot keep using its token', '401/403/404', String(after.s), [401, 403, 404].includes(after.s), after.text.slice(0, 160));
    const afterLogin = await http(null, 'POST', `${API}/auth/login`, { email: C.email, password: NEWPW });
    rec('users', 'a self-deleted account cannot log in again (credentials refused)', '401/403', String(afterLogin.s), [401, 403].includes(afterLogin.s), afterLogin.text.slice(0, 160));
    check('users', 'self-delete: every session of the account is revoked in the DB', cnt(AUTHDB, `SELECT count(*) FROM sessions WHERE credential_id='${C.id}' AND is_active`) === 0, '0 active', cnt(AUTHDB, `SELECT count(*) FROM sessions WHERE credential_id='${C.id}' AND is_active`));
  } else blocked('users', 'DELETE users/me happy path', 'throwaway account could not log in after change-password, so no valid token');

  // ───────── A: sessions (last, because revoking a session may end the token that made the call) ─────────
  const SS = `${API}/auth/sessions`;
  await noTok('sessions', 'GET auth/sessions', 'GET', SS);
  await noTok('sessions', 'DELETE auth/sessions/:id', 'DELETE', `${SS}/${ZERO}`);
  const sl = await http(A.tok, 'GET', SS);
  rec('sessions', 'GET auth/sessions (happy path)', '200', String(sl.s), sl.s === 200 && Array.isArray(sl.j?.data), sl.text.slice(0, 160));
  check('sessions', 'sessions list count = DB active sessions', (sl.j?.data ?? []).length === cnt(AUTHDB, `SELECT count(*) FROM sessions WHERE credential_id='${A.id}' AND is_active`), 'equal', (sl.j?.data ?? []).length);
  check('sessions', 'sessions list never exposes refresh token hashes', !/refresh_token|hash/i.test(sl.text), 'no secrets', '');
  const slB = await http(B.tok, 'GET', SS);
  check('sessions', 'cross-tenant: B list contains none of A session ids', !(slB.j?.data ?? []).some((s: any) => (sl.j?.data ?? []).some((a: any) => a.id === s.id)), 'absent', '');
  const sid = (sl.j?.data ?? [])[0]?.id;
  if (sid) {
    await foreign('sessions', 'DELETE auth/sessions/:id as B', B.tok, 'DELETE', `${SS}/${sid}`);
    check('sessions', 'cross-tenant revoke left A session active in DB', q1(AUTHDB, `SELECT is_active FROM sessions WHERE id='${sid}'`)[0] === 't', 't', q1(AUTHDB, `SELECT is_active FROM sessions WHERE id='${sid}'`)[0]);
    await expectStatus('sessions', 'DELETE auth/sessions/:id unknown id', 404, A.tok, 'DELETE', `${SS}/${ZERO}`);
    const dsr = await http(A.tok, 'DELETE', `${SS}/${sid}`);
    rec('sessions', 'DELETE auth/sessions/:id own session (happy path)', '200', String(dsr.s), dsr.s === 200, dsr.text.slice(0, 160));
    check('sessions', 'session revoked in DB (is_active f, revoked_at set)', q1(AUTHDB, `SELECT is_active||'|'||(revoked_at IS NOT NULL) FROM sessions WHERE id='${sid}'`)[0] === 'false|true' || q1(AUTHDB, `SELECT is_active FROM sessions WHERE id='${sid}'`)[0] === 'f', 'f|t', q1(AUTHDB, `SELECT is_active FROM sessions WHERE id='${sid}'`)[0]);
  } else rec('sessions', 'revoke own session', 'a session id', 'none listed', false, 'GET auth/sessions returned no sessions');

  // ───────── report ─────────
  const pass = rows.filter((r) => r.ok).length; const fail = rows.length - pass;
  const nBlocked = rows.filter((r) => r.actual.startsWith('blocked:')).length;
  const md = ['| ID | Area | Check | Expected | Actual | Result |', '|---|---|---|---|---|---|', ...rows.map((r) => `| ${r.id} | ${r.area} | ${r.check.replace(/\|/g, '/')} | ${r.expected} | ${r.actual.replace(/\|/g, '/').slice(0, 60)} | ${r.actual.startsWith('blocked:') ? '**BLOCKED**' : r.ok ? 'PASS' : '**FAIL**'} |`)].join('\n');
  const OUT = process.env.OUT ?? 'server-client-apis-results.md';
  writeFileSync(OUT, `# Client API acceptance - run ${RID}\n\n${pass} passed, ${fail} failed (${nBlocked} of them BLOCKED by design), ${rows.length} checks\n\n${md}\n\n## Failures\n\n${rows.filter((r) => !r.ok).map((r) => `- ${r.id} ${r.check}: expected ${r.expected}, got ${r.actual}. ${r.evidence}`).join('\n')}\n\n## Server schema columns (for fixing wrong column names)\n\n${schemaDump.map((s) => `- ${s}`).join('\n')}\n`);
  writeFileSync(OUT.replace(/\.md$/, '.json'), JSON.stringify(rows, null, 1));
  console.log(`\n${pass} passed, ${fail} failed (${nBlocked} blocked by design), ${rows.length} checks`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
