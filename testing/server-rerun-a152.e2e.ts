// Targeted rerun of rows corrected after review (a152c6f): data-export finished state, report-templates
// (patient + real provider matrix), gateway route probes, T161 / onboarding steps, report complete-before-upload (409).
// Server tests only: real AWS dev server, gateway only. No paid calls. Passwords from env or internal-notes/server-test-accounts.md.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const BASE = process.env.BASE ?? 'http://13.126.33.146:4001';
const KEY = process.env.SSH_KEY ?? '../pemKey/project-dev-key.pem';
const HOST = process.env.SSH_HOST ?? 'ubuntu@13.126.33.146';
function notesPassword(email: string): string | undefined {
  try {
    const f = readFileSync(process.env.ACCOUNTS_FILE ?? '../internal-notes/server-test-accounts.md', 'utf8');
    return f.split('\n').find((l) => l.includes(email))?.split('|').map((c) => c.trim())[3];
  } catch { return undefined; }
}
const SUPERPW = process.env.SUPER_PW ?? notesPassword('qa.superadmin@longeny.com');
if (!SUPERPW) throw new Error('SUPER_PW missing');
const SUPER = { email: 'qa.superadmin@longeny.com', password: SUPERPW };
const RID = Date.now().toString(36);
const ZERO = '00000000-0000-0000-0000-000000000000';
const API = '/api/v1';
const AUTHDB = 'longeny_auth';
const COREDB = 'longeny_core';
const AIDB = 'longeny_ai_content';
const PDFLEN = 1234;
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
const MODEL_REFUSED = 'AWS refuses model calls on this server (ValidationException "Operation not allowed")';
function blocked(area: string, check: string, why: string) {
  const full = /model|bedrock|classif/i.test(why) ? `${why}; ${MODEL_REFUSED}` : why;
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


async function main() {
  const pw = (t: string) => `Qa!${RID}-${t}9x`;
  async function newUser(tag: string) {
    const email = `qa.${tag}.${RID}@longeny.com`.toLowerCase(); const password = pw(tag);
    const r = await http(null, 'POST', `${API}/auth/register`, { email, password, firstName: 'Qa', lastName: tag });
    const u = r.j?.data?.user;
    rec('setup', `register ${tag}`, '201', String(r.s), r.s === 201 && !!u?.id, r.text.slice(0, 160));
    track(r.j?.data?.accessToken, r.j?.data?.refreshToken);
    const core = await until(() => one(COREDB, `SELECT id FROM users WHERE auth_id='${u?.id}'`), (v) => v.length > 0, 20000, 1500);
    const prof = await until(() => one(COREDB, `SELECT id FROM profiles WHERE account_user_id='${core[0]}' AND is_self`), (v) => v.length > 0, 15000, 1500);
    return { email, password, id: u?.id as string, cid: core[0] ?? '', self: prof[0] ?? '', tok: r.j?.data?.accessToken as string };
  }
  async function verify(u: { email: string; id: string }) {
    const m = await until(() => mailFor(u.email), (v) => !!v, 30000, 3000);
    const tk = /token=([A-Za-z0-9._~-]+)/.exec(m?.text ?? '');
    if (!tk) return rec('setup', `verification mail for ${u.email}`, 'token', 'missing', false, 'no mail');
    const v = await http(null, 'POST', `${API}/auth/verify-email`, { token: tk[1] });
    rec('setup', `verify-email ${u.email}`, '200', String(v.s), v.s === 200, v.text.slice(0, 120));
  }
  const A = await newUser('alpha'); const B = await newUser('bravo'); const DA = await newUser('provA'); const DB = await newUser('provB');
  for (const u of [A, B, DA, DB]) await verify(u);
  const s = await login(SUPER); rec('setup', 'super admin login', '200', String(s.status), s.status === 200);
  const roles = (await http(s.tok, 'GET', `${API}/auth/roles`)).j?.data ?? [];
  const provRole = roles.find((r: any) => r.name === 'provider')?.id;
  for (const d of [DA, DB]) {
    const r = await http(s.tok, 'PUT', `${API}/auth/users/${d.id}/roles`, { roleIds: [provRole] });
    rec('setup', `grant provider role ${d.email}`, '200', String(r.s), r.s === 200, r.text.slice(0, 120));
    const l = await login(d); d.tok = l.tok;
    rec('setup', `re-login ${d.email} as provider`, '200', String(l.status), l.status === 200 && l.body?.data?.user?.role === 'provider', JSON.stringify(l.body?.data?.user));
  }

  // ───── 1. data-export: request, finished state at GET /:id, signed vs unsigned link, sources inside the file ─────
  const DE = `${API}/users/me/data-export`;
  await noTok('data-export', 'GET data-export/:id', 'GET', `${DE}/${ZERO}`);
  const ex = await http(A.tok, 'GET', DE);
  const exId = g(ex.j?.data, 'requestId', 'request_id', 'id') as string;
  rec('data-export', 'GET data-export creates a DSAR request', '200', String(ex.s), ex.s === 200 && !!exId, ex.text.slice(0, 160));
  let st = ''; for (let i = 0; i < 40 && st !== 'completed' && st !== 'failed'; i++) { st = one(COREDB, `SELECT status FROM data_export_requests WHERE id='${exId}'`)[0] ?? ''; if (st !== 'completed' && st !== 'failed') await sleep(3000); }
  rec('data-export', 'runner completes the request (DB status)', 'completed', st, st === 'completed', '');
  const fin = await http(A.tok, 'GET', `${DE}/${exId}`); const fd = fin.j?.data;
  rec('data-export', 'GET data-export/:id (finished) 200, status completed', '200 completed', `${fin.s} ${fd?.status}`, fin.s === 200 && fd?.status === 'completed', fin.text.slice(0, 200));
  const url = g(fd, 'file_url', 'fileUrl') as string | undefined;
  check('data-export', 'file_url is a signed https link (has X-Amz-Signature)', !!url && /^https:\/\//.test(url) && /X-Amz-Signature=/i.test(url), 'signed https', String(url).slice(0, 70));
  check('data-export', 'download_expires_in present (seconds)', typeof fd?.download_expires_in === 'number' && fd.download_expires_in > 0, 'number>0', fd?.download_expires_in);
  const hrs = fd?.expires_at ? (new Date(fd.expires_at).getTime() - Date.now()) / 3600000 : NaN;
  check('data-export', 'expires_at is 23-25h away', hrs > 23 && hrs < 25, '23<h<25', String(hrs));
  const [dbx] = qa(COREDB, `SELECT status,COALESCE(file_key,''),(expires_at IS NOT NULL)::text FROM data_export_requests WHERE id='${exId}'`);
  check('data-export', 'DB row: completed + file_key + expires_at; response matches', dbx?.[0] === fd?.status && !!dbx?.[1] && dbx?.[2] === 'true' && (fd?.file_key ?? dbx?.[1]) === dbx?.[1], 'completed|key|true', dbx?.join('|').slice(0, 90));
  if (url) {
    const sr = await fetch(url); const body = await sr.text();
    rec('data-export', 'signed link GET returns the export (200)', '200', String(sr.status), sr.status === 200, body.slice(0, 80));
    let jx: any = null; try { jx = JSON.parse(body); } catch { /* not json */ }
    check('data-export', 'download contains A and nothing of B', body.includes(A.email) && !body.includes(B.email), 'A only', '');
    const keys = Object.keys(jx?.sources ?? {});
    check('data-export', 'download `sources` has an entry per source (user_provider, auth, booking, ai_content, payment)', ['user_provider', 'auth', 'booking', 'ai_content', 'payment'].every((k) => keys.includes(k)), 'five sources', keys.join(','));
    check('data-export', 'every source status is included/empty/unavailable-by-design, none "error"', keys.length > 0 && keys.every((k) => jx.sources[k]?.status && jx.sources[k].status !== 'error'), 'no error', JSON.stringify(jx?.sources).slice(0, 160));
    const un = await fetch(url.split('?')[0]);
    rec('data-export', 'unsigned link (query stripped) is refused', '403', String(un.status), un.status === 403, '');
  }
  await expectStatus('data-export', 'GET data-export/:id: B cannot read A request', [403, 404], B.tok, 'GET', `${DE}/${exId}`);
  await expectStatus('data-export', 'GET data-export/:id: unknown id', 404, A.tok, 'GET', `${DE}/${ZERO}`);

  // ───── 2. report-templates ─────
  const RT = `${API}/report-templates`;
  for (const [m, p, b] of [['GET', `${RT}/layout`, undefined], ['GET', `${RT}/`, undefined], ['POST', `${RT}/`, { name: 'x' }], ['GET', `${RT}/${ZERO}`, undefined], ['PUT', `${RT}/${ZERO}`, { name: 'x' }], ['DELETE', `${RT}/${ZERO}`, undefined]] as [string, string, any][])
    await noTok('report-templates', `${m} ${p.slice(RT.length) || '/'} (no token)`, m, p, b);
  const lay = await http(A.tok, 'GET', `${RT}/layout`);
  rec('report-templates', 'patient GET layout (anyone signed in may read)', '200', String(lay.s), lay.s === 200 && Array.isArray(lay.j?.data?.panels) && !!lay.j?.data?.defaults, lay.text.slice(0, 120));
  const lst0 = await http(A.tok, 'GET', `${RT}/`);
  rec('report-templates', 'patient GET list (200)', '200', String(lst0.s), lst0.s === 200 && Array.isArray(lst0.j?.data), lst0.text.slice(0, 120));
  await expectStatus('report-templates', 'patient POST create -> 403', 403, A.tok, 'POST', `${RT}/`, { name: `patient ${RID}` });
  check('report-templates', 'patient POST created no row', cnt(AIDB, `SELECT count(*) FROM report_templates WHERE name='patient ${RID}'`) === 0, '0', '');
  await expectStatus('report-templates', 'patient PUT -> 403', 403, A.tok, 'PUT', `${RT}/${ZERO}`, { name: 'x' });
  await expectStatus('report-templates', 'patient DELETE -> 403', 403, A.tok, 'DELETE', `${RT}/${ZERO}`);
  await expectStatus('report-templates', 'provider GET layout', 200, DA.tok, 'GET', `${RT}/layout`);
  await expectStatus('report-templates', 'provider POST: unknown field refused (400)', 400, DA.tok, 'POST', `${RT}/`, { name: `bad ${RID}`, config: {}, zzz: 1 });
  await expectStatus('report-templates', 'provider POST: bad config (maxPages string) (400)', 400, DA.tok, 'POST', `${RT}/`, { name: `bad ${RID}`, config: { maxPages: 'many' } });
  await expectStatus('report-templates', 'provider POST: missing name (400)', 400, DA.tok, 'POST', `${RT}/`, { config: {} });
  const cr = await http(DA.tok, 'POST', `${RT}/`, { name: `Tmpl ${RID}`, config: { title: `Review ${RID}`, clinicName: 'QA Clinic', brandColor: '#1D4ED8', register: 'patient', maxPages: 4 } });
  const T = cr.j?.data?.id as string;
  rec('report-templates', 'provider POST create (happy path)', '201', String(cr.s), cr.s === 201 && !!T, cr.text.slice(0, 200));
  const [trow] = qa(AIDB, `SELECT owner_auth_id,name,config::text FROM report_templates WHERE id='${T}'`);
  check('report-templates', 'DB row: owner = provider auth id, name, config stored', trow?.[0] === DA.id && trow?.[1] === `Tmpl ${RID}` && (trow?.[2] ?? '').includes(`Review ${RID}`), `${DA.id}|Tmpl ${RID}`, trow?.join('|').slice(0, 100));
  const gp = await http(DA.tok, 'GET', `${RT}/${T}`);
  check('report-templates', 'provider GET /:id = DB row', gp.s === 200 && gp.j?.data?.name === `Tmpl ${RID}` && JSON.stringify(gp.j?.data).includes(`Review ${RID}`), '200 + name/config', gp.s);
  const gl = await http(DA.tok, 'GET', `${RT}/?mine=true`);
  check('report-templates', 'provider list ?mine=true contains it', gl.s === 200 && JSON.stringify(gl.j?.data).includes(T), 'contains', gl.s);
  const pg = await http(A.tok, 'GET', `${RT}/${T}`);
  check('report-templates', 'patient reads the created template by id (200, same name)', pg.s === 200 && pg.j?.data?.name === `Tmpl ${RID}`, '200', pg.s);
  const pl = await http(A.tok, 'GET', `${RT}/`);
  check('report-templates', 'patient list contains the created template', pl.s === 200 && JSON.stringify(pl.j?.data).includes(T), 'contains', pl.s);
  await expectStatus('report-templates', 'GET /:id unknown id -> 404', 404, A.tok, 'GET', `${RT}/${ZERO}`);
  await expectStatus('report-templates', 'GET /:id malformed id -> 404', 404, A.tok, 'GET', `${RT}/not-a-uuid`);
  const up = await http(DA.tok, 'PUT', `${RT}/${T}`, { name: `Tmpl2 ${RID}`, config: { title: `Review2 ${RID}`, maxPages: 3 } });
  rec('report-templates', 'provider PUT own template (happy path)', '200', String(up.s), up.s === 200, up.text.slice(0, 160));
  const [urow] = qa(AIDB, `SELECT name,config::text FROM report_templates WHERE id='${T}'`);
  check('report-templates', 'PUT: DB row updated (name, config)', urow?.[0] === `Tmpl2 ${RID}` && (urow?.[1] ?? '').includes(`Review2 ${RID}`), `Tmpl2 ${RID}`, urow?.[0]);
  const snap = qa(AIDB, `SELECT name,config::text FROM report_templates WHERE id='${T}'`)[0]?.join('|');
  await expectStatus('report-templates', 'other provider PUT -> 404', 404, DB.tok, 'PUT', `${RT}/${T}`, { name: `hijack ${RID}` });
  await expectStatus('report-templates', 'other provider DELETE -> 404', 404, DB.tok, 'DELETE', `${RT}/${T}`);
  check('report-templates', 'other provider changed nothing (row intact)', qa(AIDB, `SELECT name,config::text FROM report_templates WHERE id='${T}'`)[0]?.join('|') === snap, 'unchanged', '');
  await expectStatus('report-templates', 'patient PUT real id -> 403', 403, A.tok, 'PUT', `${RT}/${T}`, { name: `p ${RID}` });
  await expectStatus('report-templates', 'patient DELETE real id -> 403', 403, A.tok, 'DELETE', `${RT}/${T}`);
  await expectStatus('report-templates', 'provider PUT unknown id -> 404', 404, DA.tok, 'PUT', `${RT}/${ZERO}`, { name: 'x' });
  const del = await http(DA.tok, 'DELETE', `${RT}/${T}`);
  rec('report-templates', 'provider DELETE own template (happy path)', '200', String(del.s), del.s === 200, del.text.slice(0, 120));
  check('report-templates', 'DELETE: row gone from DB; GET now 404', cnt(AIDB, `SELECT count(*) FROM report_templates WHERE id='${T}'`) === 0, '0', '');
  await expectStatus('report-templates', 'GET deleted template -> 404', 404, A.tok, 'GET', `${RT}/${T}`);

  // ───── 3. gateway probes, corrected paths ─────
  for (const p of ['/api/v1/health', '/health/live', '/api/v1/providers/categories']) {
    const r = await http(null, 'GET', p); rec('gateway-probe', `GET ${p} (public)`, '200', String(r.s), r.s === 200, r.text.slice(0, 100));
  }
  await expectStatus('gateway-probe', 'GET /api/v1/auth/sessions (patient)', 200, A.tok, 'GET', `${API}/auth/sessions`);
  await expectStatus('gateway-probe', 'GET /api/v1/providers/me/availability: no token', 401, null, 'GET', `${API}/providers/me/availability`);
  await expectStatus('gateway-probe', 'GET /api/v1/providers/me/availability: patient -> 403', 403, A.tok, 'GET', `${API}/providers/me/availability`);
  const rg = await http(DA.tok, 'POST', `${API}/providers/register`, { businessName: `QA Clinic ${RID}`, description: 'Real data profile for API acceptance', specializations: ['general medicine'], qualifications: ['MBBS'], phone: '+919876500001', address: { line1: '12 Health Street', city: 'Pune', postalCode: '411001', country: 'IN' } });
  rec('gateway-probe', 'provider registers a provider profile (setup for availability)', '201', String(rg.s), rg.s === 201, rg.text.slice(0, 120));
  const av = await http(DA.tok, 'GET', `${API}/providers/me/availability`);
  rec('gateway-probe', 'GET /api/v1/providers/me/availability: provider', '200', String(av.s), av.s === 200, av.text.slice(0, 160));
  await expectStatus('gateway-probe', 'GET /api/v1/ai/documents: patient -> 403', 403, A.tok, 'GET', `${API}/ai/documents`);
  const ad = await http(DA.tok, 'GET', `${API}/ai/documents`);
  rec('gateway-probe', 'GET /api/v1/ai/documents: provider', '200', String(ad.s), ad.s === 200, ad.text.slice(0, 160));
  const bk = await http(A.tok, 'GET', `${API}/bookings`);
  rec('gateway-probe', 'GET /api/v1/bookings: no booking service deployed on this server (404 = not_deployed)', '404 not_deployed', String(bk.s), bk.s === 404, bk.text.slice(0, 100));

  // ───── 4. T161 (rejected PUTs change nothing) and onboarding steps ─────
  const sig = () => one(COREDB, `SELECT first_name,email FROM users WHERE id='${A.cid}'`).join('|');
  await http(A.tok, 'PUT', `${API}/users/me`, { firstName: 'Alpha' });
  const before = sig();
  await expectStatus('users', 'PUT users/me: email unknown key refused', 400, A.tok, 'PUT', `${API}/users/me`, { email: `hijack.${RID}@longeny.com` });
  await expectStatus('users', 'PUT users/me: firstName number refused', 400, A.tok, 'PUT', `${API}/users/me`, { firstName: 123 });
  check('users', 'rejected PUTs changed nothing (first_name Alpha, email unchanged)', sig() === before && before === `Alpha|${A.email}`, `Alpha|${A.email}`, sig());
  const STEPS: [number, any][] = [[1, { firstName: 'Alpha', lastName: 'Tester' }], [2, { goals: ['sleep better'] }], [3, { conditions: ['none'], preferredSessionFormat: 'virtual' }], [4, { city: 'Pune', country: 'IN', locationRadiusKm: 25 }]];
  const obRow = () => one(COREDB, `SELECT current_step,completed_steps::text,step_data::text FROM onboarding_state WHERE user_id='${A.cid}' ORDER BY updated_at DESC LIMIT 1`);
  for (const [n2, data] of STEPS) {
    const r = await http(A.tok, 'POST', `${API}/users/me/onboarding`, { step: n2, data });
    rec('onboarding', `POST onboarding step ${n2} (200, current_step=${n2 + 1})`, '200', String(r.s), r.s === 200 && g(r.j?.data, 'current_step', 'currentStep') === n2 + 1, r.text.slice(0, 160));
    const row = obRow();
    check('onboarding', `step ${n2}: DB completed_steps has ${n2}, step_data stored, current_step=${n2 + 1}`, (row[1] ?? '').includes(String(n2)) && (row[2] ?? '').includes(Object.keys(data)[0]) && row[0] === String(n2 + 1), `${n2 + 1}|has ${n2}`, row.join('|').slice(0, 100));
  }

  // ───── 5. complete-before-upload -> 409 UPLOAD_MISSING (needs s3:ListBucket / HeadObject on the reports bucket) ─────
  const rp = await http(A.tok, 'POST', `${API}/profiles/${A.self}/reports`, { title: `QA never uploaded ${RID}`, fileName: 'never.pdf', fileSize: PDFLEN, mimeType: 'application/pdf', documentType: 'lab_report' });
  const R0 = rp.j?.data?.report?.id as string;
  rec('reports', 'declare a report that is never uploaded', '201', String(rp.s), rp.s === 201 && !!R0, rp.text.slice(0, 160));
  const c0 = await http(A.tok, 'POST', `${API}/reports/${R0}/complete`);
  rec('reports', 'complete before the file is uploaded -> 409 UPLOAD_MISSING', '409', String(c0.s), c0.s === 409 && c0.j?.error?.code === 'UPLOAD_MISSING', c0.text.slice(0, 200));
  check('reports', 'report stays awaiting_upload in DB', one(AIDB, `SELECT processing_status FROM documents WHERE id='${R0}'`)[0] === 'awaiting_upload', 'awaiting_upload', one(AIDB, `SELECT processing_status FROM documents WHERE id='${R0}'`)[0]);

  const pass = rows.filter((r) => r.ok).length; const fail = rows.length - pass;
  const md = ['| ID | Area | Check | Expected | Actual | Result |', '|---|---|---|---|---|---|', ...rows.map((r) => `| ${r.id} | ${r.area} | ${r.check.replace(/\|/g, '/')} | ${r.expected} | ${r.actual.replace(/\|/g, '/').slice(0, 100)} | ${r.ok ? 'PASS' : '**FAIL**'} |`)].join('\n');
  const OUT = process.env.OUT ?? 'server-rerun-a152-results.md';
  writeFileSync(OUT, `# Rerun of corrected rows - run ${RID}\n\n${pass} passed, ${fail} failed, ${rows.length} checks\n\n${md}\n\n## Failures\n\n${rows.filter((r) => !r.ok).map((r) => `- ${r.id} ${r.check}: expected ${r.expected}, got ${r.actual}. ${r.evidence}`).join('\n')}\n`);
  writeFileSync(OUT.replace(/\.md$/, '.json'), JSON.stringify(rows, null, 1));
  console.log(`\n${pass} passed, ${fail} failed, ${rows.length} checks`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
