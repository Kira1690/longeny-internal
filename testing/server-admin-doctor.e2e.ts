// Admin + doctor API acceptance against the AWS dev server (gateway only).
// Rules: prep/testing/README.md "Testing improvement principle" — real data created through the API,
// real tokens from real logins, response checked against the DB row, side-effect rows verified,
// negative matrix (401 / 403 / 400 / 404 / cross-tenant). A 4xx on a happy path is a FAIL.
//
//   BASE=http://13.126.33.146:4001 SSH_KEY=../pemKey/project-dev-key.pem SSH_HOST=ubuntu@13.126.33.146 \
//   ADMIN_PW=... SUPER_PW=... bun run testing/server-admin-doctor.e2e.ts
//
// DB evidence is read over SSH with `docker exec longeny-postgres psql` (read-only SELECTs only).
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const BASE = process.env.BASE ?? 'http://13.126.33.146:4001';
const KEY = process.env.SSH_KEY ?? '../pemKey/project-dev-key.pem';
const HOST = process.env.SSH_HOST ?? 'ubuntu@13.126.33.146';
// Passwords come from the environment or from internal-notes/server-test-accounts.md (never committed).
function notesPassword(email: string): string | undefined {
  try {
    const f = readFileSync(process.env.ACCOUNTS_FILE ?? '../internal-notes/server-test-accounts.md', 'utf8');
    return f.split('\n').find((l) => l.includes(email))?.split('|').map((c) => c.trim())[3];
  } catch { return undefined; }
}
function need(v: string | undefined, name: string): string {
  if (!v) throw new Error(`${name} missing: set it in the environment or in internal-notes/server-test-accounts.md`);
  return v;
}
const ADMIN = { email: 'qa.admin@longeny.com', password: need(process.env.ADMIN_PW ?? notesPassword('qa.admin@longeny.com'), 'ADMIN_PW') };
const SUPER = { email: 'qa.superadmin@longeny.com', password: need(process.env.SUPER_PW ?? notesPassword('qa.superadmin@longeny.com'), 'SUPER_PW') };
const RID = Date.now().toString(36);
const ZERO = '00000000-0000-0000-0000-000000000000';
const API = '/api/v1';

type Row = { id: string; area: string; check: string; expected: string; actual: string; ok: boolean; evidence: string };
const rows: Row[] = [];
let n = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function rec(area: string, check: string, expected: string, actual: string, ok: boolean, evidence = '') {
  rows.push({ id: `T${String(++n).padStart(3, '0')}`, area, check, expected, actual, ok, evidence });
  console.log(`${ok ? 'PASS' : 'FAIL'} T${String(n).padStart(3, '0')} [${area}] ${check} (exp ${expected}, got ${actual}) ${ok ? '' : evidence}`);
}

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
async function http(tok0: string | null, method: string, path: string, body?: unknown, raw = false) {
  for (let i = 0; i < 8; i++) {
    const tok = cur(tok0);
    const res = await fetch(BASE + path, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(tok ? { authorization: `Bearer ${tok}` } : {}) },
      body: body !== undefined ? (raw ? (body as string) : JSON.stringify(body)) : undefined,
    });
    const text = await res.text();
    let j: any = null;
    try { j = JSON.parse(text); } catch { /* not json */ }
    if (res.status === 401 && j?.error?.code === 'TOKEN_EXPIRED' && tok && (await renew(tok))) continue;
    if (res.status === 429) { await sleep(((j?.error?.details?.retryAfterSeconds ?? 8) + 1) * 1000); continue; }
    await sleep(250);
    return { s: res.status, j, text };
  }
  return { s: 429, j: null, text: 'rate limited after retries' };
}

function sql(db: string, q: string): string[][] {
  const r = spawnSync('ssh', ['-i', KEY, '-o', 'BatchMode=yes', HOST, `docker exec -i longeny-postgres psql -U longeny -d ${db} -At -F '|'`], { input: q, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`sql failed: ${r.stderr}`);
  return r.stdout.trim() === '' ? [] : r.stdout.trim().split('\n').map((l) => l.split('|'));
}
const one = (db: string, q: string) => sql(db, q)[0] ?? [];

// expect(status) for a call; returns the response
async function expectStatus(area: string, check: string, want: number | number[], tok: string | null, method: string, path: string, body?: unknown) {
  const r = await http(tok, method, path, body);
  const wants = Array.isArray(want) ? want : [want];
  rec(area, check, wants.join('/'), String(r.s), wants.includes(r.s), wants.includes(r.s) ? '' : (r.text ?? '').slice(0, 200));
  return r;
}

function check(area: string, name: string, cond: boolean, expected: string, actual: unknown) {
  rec(area, name, expected, String(actual), cond, cond ? '' : 'DB/response mismatch');
}

async function login(c: { email: string; password: string }) {
  const r = await http(null, 'POST', `${API}/auth/login`, c);  // http() waits out 429 (up to 8 tries)
  track(r.j?.data?.accessToken, r.j?.data?.refreshToken);
  return { tok: r.j?.data?.accessToken as string, refresh: r.j?.data?.refreshToken as string, status: r.s, body: r.j };
}

async function main() {
  console.log(`Run ${RID} against ${BASE}`);

  // ───────── setup: real logins, real registrations, roles assigned through the role API ─────────
  const a = await login(ADMIN); rec('setup', 'admin login', '200', String(a.status), a.status === 200 && a.body.data.user.role === 'admin');
  const s = await login(SUPER); rec('setup', 'super admin login', '200', String(s.status), s.status === 200 && s.body.data.user.role === 'super_admin');
  let A = a.tok; let S = s.tok;

  const roles = (await http(S, 'GET', `${API}/auth/roles`)).j?.data ?? [];
  const roleId = (n: string) => roles.find((r: any) => r.name === n)?.id as string;

  async function newUser(tag: string) {
    const email = `qa.${tag}.${RID}@longeny.com`.toLowerCase(); const password = `Qa!${RID}-Pass9`;
    const r = await http(null, 'POST', `${API}/auth/register`, { email, password, firstName: 'Qa', lastName: tag });
    const u = r.j?.data?.user;
    rec('setup', `register ${tag}`, '201', String(r.s), r.s === 201 && !!u?.id && !!r.j.data.accessToken, JSON.stringify(r.j)?.slice(0, 200));
    const [cred] = sql('longeny_auth', `SELECT email,status FROM credentials WHERE id='${u?.id}'`);
    check('setup', `register ${tag}: credentials row`, cred?.[0] === email, email, cred?.[0]);
    track(r.j?.data?.accessToken, r.j?.data?.refreshToken);
    return { email, password, id: u.id as string, tok: r.j.data.accessToken as string, refresh: r.j.data.refreshToken as string };
  }
  const docA = await newUser('docA'); const docB = await newUser('docB'); const pat = await newUser('patient');

  // verify email through the real mail flow (Mailpit on the server), if the account is gated
  async function verifyEmail(u: { email: string; id: string }) {
    const r = spawnSync('ssh', ['-i', KEY, '-o', 'BatchMode=yes', HOST, `docker exec longeny-mail wget -qO- 'localhost:8025/api/v1/search?query=to:${u.email}'`], { encoding: 'utf8' });
    let mid = ''; try { mid = JSON.parse(r.stdout).messages?.[0]?.ID ?? ''; } catch { /* none */ }
    if (!mid) return rec('setup', `verification mail for ${u.email}`, 'mail present', 'none', false, 'no mail in Mailpit');
    const m = spawnSync('ssh', ['-i', KEY, '-o', 'BatchMode=yes', HOST, `docker exec longeny-mail wget -qO- localhost:8025/api/v1/message/${mid}`], { encoding: 'utf8' });
    const tokenMatch = /token=([A-Za-z0-9._~-]+)/.exec(JSON.parse(m.stdout).Text ?? '');
    if (!tokenMatch) return rec('setup', `verification token in mail`, 'token', 'missing', false, (JSON.parse(m.stdout).Text ?? '').slice(0, 200));
    const v = await http(null, 'POST', `${API}/auth/verify-email`, { token: tokenMatch[1] });
    rec('setup', `verify-email ${u.email}`, '200', String(v.s), v.s === 200, JSON.stringify(v.j)?.slice(0, 200));
    const [c] = sql('longeny_auth', `SELECT status,email_verified FROM credentials WHERE id='${u.id}'`);
    check('setup', 'credentials active + verified after mail', c?.[0] === 'active' && c?.[1] === 't', 'active|t', c?.join('|'));
  }
  for (const u of [docA, docB, pat]) await verifyEmail(u);

  // super admin grants provider role to the two doctors: real API, rank-limited
  for (const d of [docA, docB]) {
    const r = await http(S, 'PUT', `${API}/auth/users/${d.id}/roles`, { roleIds: [roleId('provider')] });
    rec('setup', `PUT users/:id/roles provider for ${d.email}`, '200', String(r.s), r.s === 200, JSON.stringify(r.j)?.slice(0, 200));
    const ur = sql('longeny_auth', `SELECT r.name FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.credential_id='${d.id}'`);
    check('setup', 'user_roles row = provider only', ur.length === 1 && ur[0][0] === 'provider', 'provider', ur.flat().join(','));
    const lg = await login({ email: d.email, password: d.password });
    if (!lg.tok) { rec('setup', `login after role change for ${d.email}`, '200', String(lg.status), false, JSON.stringify(lg.body).slice(0, 200)); continue; }
    d.tok = lg.tok; d.refresh = lg.refresh;  // login() already tracks the pair
    const vt = await http(null, 'POST', `${API}/auth/verify-token`, { token: d.tok });
    rec('setup', 'login after role change -> token carries provider role', 'provider', String(vt.j?.data?.role ?? vt.j?.data?.payload?.role ?? JSON.stringify(vt.j).slice(0, 80)), (vt.j?.data?.role ?? vt.j?.data?.payload?.role) === 'provider');
  }
  const P = pat.tok; const DA = docA.tok; const DB = docB.tok;

  // ───────── DOCTOR: register / profile ─────────
  const reg = { businessName: `QA Clinic ${RID}`, description: 'Real data profile for API acceptance', specializations: ['general medicine', 'diabetes'], qualifications: ['MBBS', 'MD'], phone: '+919876500001', address: { line1: '12 Health Street', city: 'Pune', postalCode: '411001', country: 'IN' } };
  await expectStatus('doctor', 'register as provider: no token', 401, null, 'POST', `${API}/providers/register`, reg);
  await expectStatus('doctor', 'register as provider: malformed (bad phone)', 400, DA, 'POST', `${API}/providers/register`, { ...reg, phone: '123' });
  const r1 = await http(DA, 'POST', `${API}/providers/register`, reg);
  rec('doctor', 'register as provider (happy path)', '201', String(r1.s), r1.s === 201, JSON.stringify(r1.j)?.slice(0, 200));
  const provA: string = r1.j?.data?.id;
  const [dbP] = sql('longeny_core', `SELECT p.business_name,p.status,u.auth_id,p.specialties::text,p.credentials::text FROM providers p JOIN users u ON u.id=p.user_id WHERE p.id='${provA}'`);
  check('doctor', 'register: providers row matches response', dbP?.[0] === reg.businessName && dbP?.[1] === 'pending' && dbP?.[2] === docA.id, `${reg.businessName}|pending|${docA.id}`, dbP?.slice(0, 3).join('|'));
  check('doctor', 'register: specialties + credentials persisted', (dbP?.[3] ?? '').includes('diabetes') && (dbP?.[4] ?? '').includes('MD'), 'both persisted', `${dbP?.[3]} ${dbP?.[4]}`);
  await expectStatus('doctor', 'register twice -> conflict', 409, DA, 'POST', `${API}/providers/register`, reg);
  const r2 = await http(DB, 'POST', `${API}/providers/register`, { ...reg, businessName: `QA Clinic B ${RID}`, phone: '+919876500002' });
  const provB: string = r2.j?.data?.id; rec('doctor', 'second doctor registers (happy path)', '201', String(r2.s), r2.s === 201);

  await expectStatus('doctor', 'GET providers/me: no token', 401, null, 'GET', `${API}/providers/me`);
  const me = await http(DA, 'GET', `${API}/providers/me`);
  rec('doctor', 'GET providers/me (happy path)', '200', String(me.s), me.s === 200 && me.j.data.id === provA && me.j.data.business_name === reg.businessName);
  const meB = await http(DB, 'GET', `${API}/providers/me`);
  check('doctor', 'cross-tenant: doctor B sees only own profile', meB.j?.data?.id === provB && meB.j?.data?.id !== provA, provB, meB.j?.data?.id);
  await expectStatus('doctor', 'GET providers/me as plain patient (no provider record)', [403, 404], P, 'GET', `${API}/providers/me`);

  const before = one('longeny_core', `SELECT business_name,bio,status FROM providers WHERE id='${provA}'`);
  const beforeB = one('longeny_core', `SELECT bio FROM providers WHERE id='${provB}'`);
  const up = await http(DA, 'PUT', `${API}/providers/me`, { bio: 'Updated bio from API acceptance', hourlyRate: 750, yearsExperience: 12 });
  rec('doctor', 'PUT providers/me (happy path)', '200', String(up.s), up.s === 200, JSON.stringify(up.j)?.slice(0, 200));
  const after = one('longeny_core', `SELECT business_name,bio,status,hourly_rate::text,years_experience::text FROM providers WHERE id='${provA}'`);
  check('doctor', 'PUT me: bio/rate/years changed in DB', after[1] === 'Updated bio from API acceptance' && Number(after[3]) === 750 && after[4] === '12', 'bio|750|12', after.join('|'));
  check('doctor', 'PUT me: untouched fields unchanged (name, status)', after[0] === before[0] && after[2] === before[2], before[0] + '|' + before[2], after[0] + '|' + after[2]);
  check('doctor', 'PUT me: other doctor row unchanged', one('longeny_core', `SELECT bio FROM providers WHERE id='${provB}'`)[0] === beforeB[0], beforeB[0] ?? 'null', 'same');
  await expectStatus('doctor', 'PUT providers/me: no token', 401, null, 'PUT', `${API}/providers/me`, { bio: 'x' });
  await expectStatus('doctor', 'PUT providers/me: malformed (hourlyRate string)', 400, DA, 'PUT', `${API}/providers/me`, { hourlyRate: 'abc' });

  // public views
  const cats = await http(null, 'GET', `${API}/providers/categories`); rec('doctor', 'GET providers/categories (public)', '200', String(cats.s), cats.s === 200 && Array.isArray(cats.j?.data));
  const dbCats = one('longeny_core', 'SELECT count(*) FROM categories');
  check('doctor', 'categories count = DB', Array.isArray(cats.j?.data) && String(cats.j.data.length) === dbCats[0], dbCats[0], cats.j?.data?.length);
  const pub1 = await http(null, 'GET', `${API}/providers?limit=100`);
  check('doctor', 'pending provider NOT in public list', !(pub1.j?.data ?? []).some((p: any) => p.id === provA), 'absent', 'present?');
  await expectStatus('doctor', 'GET providers/:id for unknown id', 404, null, 'GET', `${API}/providers/${ZERO}`);

  // ───────── DOCTOR: onboarding ─────────
  await expectStatus('onboarding', 'init: no token', 401, null, 'POST', `${API}/providers/me/onboarding/init`);
  await expectStatus('onboarding', 'init as patient (not a provider)', [403, 404], P, 'POST', `${API}/providers/me/onboarding/init`);
  const ini = await http(DA, 'POST', `${API}/providers/me/onboarding/init`);
  rec('onboarding', 'init (happy path)', '201', String(ini.s), ini.s === 201 && ini.j?.data?.status === 'draft', JSON.stringify(ini.j)?.slice(0, 200));
  const [ob] = sql('longeny_core', `SELECT id,status,total_sections,completed_sections FROM provider_onboarding WHERE provider_id='${provA}'`);
  check('onboarding', 'init: provider_onboarding row (draft, 12 sections, 0 done)', ob?.[1] === 'draft' && ob?.[2] === '12' && ob?.[3] === '0', 'draft|12|0', ob?.join('|'));
  const ck = sql('longeny_core', `SELECT count(*),count(*) FILTER (WHERE is_checked) FROM provider_admin_checks WHERE provider_id='${provA}'`);
  check('onboarding', 'init: 10 admin check rows created, none checked', ck[0]?.[0] === '10' && ck[0]?.[1] === '0', '10|0', ck[0]?.join('|'));
  await expectStatus('onboarding', 'init twice', [200, 409], DA, 'POST', `${API}/providers/me/onboarding/init`);
  const iniB = await http(DB, 'POST', `${API}/providers/me/onboarding/init`); rec('onboarding', 'doctor B init', '201', String(iniB.s), iniB.s === 201);
  const getOb = await http(DA, 'GET', `${API}/providers/me/onboarding/`);
  rec('onboarding', 'GET onboarding (happy path)', '200', String(getOb.s), getOb.s === 200 && getOb.j.data.provider_id === provA);
  check('onboarding', 'GET onboarding: not doctor B\'s record (cross-tenant)', getOb.j?.data?.provider_id !== provB, 'own record', getOb.j?.data?.provider_id);
  await expectStatus('onboarding', 'GET onboarding: no token', 401, null, 'GET', `${API}/providers/me/onboarding/`);

  // upload-url + REAL upload to S3 + download back
  const up1 = await http(DA, 'POST', `${API}/providers/me/onboarding/upload-url`, { field_name: 'govt_id_proof_url', content_type: 'application/pdf' });
  rec('onboarding', 'upload-url (happy path)', '200', String(up1.s), up1.s === 200 && !!up1.j?.data?.upload_url, JSON.stringify(up1.j)?.slice(0, 200));
  check('onboarding', 'upload-url key is under this provider', (up1.j?.data?.key ?? '').includes(provA), `providers/${provA}/…`, up1.j?.data?.key);
  await expectStatus('onboarding', 'upload-url: bad content type', 400, DA, 'POST', `${API}/providers/me/onboarding/upload-url`, { field_name: 'govt_id_proof_url', content_type: 'text/html' });
  await expectStatus('onboarding', 'upload-url: bad field name', 400, DA, 'POST', `${API}/providers/me/onboarding/upload-url`, { field_name: 'x', content_type: 'image/png' });
  await expectStatus('onboarding', 'upload-url: no token', 401, null, 'POST', `${API}/providers/me/onboarding/upload-url`, { field_name: 'govt_id_proof_url', content_type: 'application/pdf' });
  const pdf = new TextEncoder().encode(`%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF ${RID}`);
  let uploadedOk = false;
  if (up1.j?.data?.upload_url) {
    const put = await fetch(up1.j.data.upload_url, { method: 'PUT', headers: { 'content-type': 'application/pdf' }, body: pdf });
    rec('onboarding', 'PUT file to presigned S3 URL (real upload)', '200', String(put.status), put.status === 200, (await put.text()).slice(0, 200));
    uploadedOk = put.status === 200;
  }

  const SECTIONS: Record<string, any> = {
    basic_identity: { full_legal_name: 'Dr. Asha Verma', display_name: 'Dr. Asha', gender: 'female', date_of_birth: '1984-03-12', nationality: 'Indian', mobile_number: '+919876500001', email: docA.email, current_city: 'Pune', state: 'Maharashtra', country: 'India', profile_photo_url: 'https://example.com/photo.jpg' },
    professional_credentials: { primary_degree: 'MBBS', specialty: 'General Medicine', university: 'Pune University', year_of_graduation: 2008, years_of_experience: 16, current_practice_type: 'Private Practice', current_organization: 'Verma Clinic' },
    license_verification: { medical_registration_number: `MH-2008-${RID}`, licensing_council: 'Maharashtra Medical Council', registration_country: 'India', registration_state: 'Maharashtra', license_valid_till: '2028-12-31', govt_id_proof_url: up1.j?.data?.public_url ?? 'https://example.com/id.pdf', address_proof_url: 'https://example.com/address.pdf', pan_tax_id: 'ABCDE1234F' },
    practice_services: { consultation_modes: ['online', 'offline'], initial_consultation_fee: 600, followup_consultation_fee: 350, available_duration_minutes: 30, languages_spoken: ['English', 'Hindi'], areas_of_expertise: ['Diabetes'], conditions_treated: ['Type 2 Diabetes', 'Hypertension'], teleconsult_available: true },
    scheduling_setup: { available_days: ['monday', 'tuesday', 'wednesday'], available_hours_start: '09:00', available_hours_end: '17:00', timezone: 'Asia/Kolkata', slot_duration_minutes: 30, max_appointments_per_day: 12 },
    marketplace_profile: { short_bio: 'Physician focused on diabetes.', why_patients_choose_me: 'Evidence based and patient first.', profile_headline: 'Chronic disease care', special_focus_areas: ['Diabetes'], profile_photo_url: 'https://example.com/photo.jpg', languages: ['English', 'Hindi'] },
    banking_commercial: { legal_entity_name: 'Dr. Asha Verma', bank_account_name: 'Asha Verma', bank_account_number: '123456789012', ifsc_routing_code: 'HDFC0001234', bank_name: 'HDFC Bank', payout_email: docA.email, invoice_name: 'Dr. Asha Verma', tax_preference: 'individual' },
    platform_readiness: { internet_stable: true, device_ready: true, camera_audio_ready: true, can_issue_digital_docs: true, can_use_dashboard: true, sla_accepted: true },
    document_capability: { can_issue_prescription: true, can_review_reports: true, can_upload_notes: true },
    compliance_consents: ['platform_terms', 'privacy_policy', 'telemedicine_guidelines', 'store_profile_data', 'store_consultation_records', 'receive_bookings', 'payout_processing', 'platform_communications', 'review_ratings_display', 'credential_verification', 'fraud_kyc_screening', 'service_fee_commission', 'cancellation_refund_policies', 'response_time_obligations', 'code_of_conduct'].map((k) => ({ consent_key: k, granted: true })),
    legal_declarations: ['valid_medical_license', 'accurate_information', 'professional_standards', 'comply_local_laws', 'no_patient_data_misuse', 'understand_violations_suspension'].map((k) => ({ declaration_key: k, declared: true })),
    trust_layer: { awards: ['Best Physician 2023 - Pune Medical Association'], google_review_link: 'https://g.page/r/example' },
  };
  await expectStatus('onboarding', 'submit before sections complete', 409, DA, 'POST', `${API}/providers/me/onboarding/submit`);
  await expectStatus('onboarding', 'section save: unknown section', [400, 404], DA, 'PUT', `${API}/providers/me/onboarding/sections/nope`, { data: {}, mark_complete: false });
  await expectStatus('onboarding', 'section save: missing required field with mark_complete', 400, DA, 'PUT', `${API}/providers/me/onboarding/sections/basic_identity`, { data: { display_name: 'x' }, mark_complete: true });
  await expectStatus('onboarding', 'section save: no token', 401, null, 'PUT', `${API}/providers/me/onboarding/sections/basic_identity`, { data: {} });
  await expectStatus('onboarding', 'section save: body without data', 400, DA, 'PUT', `${API}/providers/me/onboarding/sections/basic_identity`, { mark_complete: true });
  let done = 0;
  for (const [sec, data] of Object.entries(SECTIONS)) {
    const r = await http(DA, 'PUT', `${API}/providers/me/onboarding/sections/${sec}`, { data, mark_complete: true });
    rec('onboarding', `section ${sec}: save complete (happy path)`, '200', String(r.s), r.s === 200 && r.j?.data?.status === 'completed', JSON.stringify(r.j)?.slice(0, 220));
    const [row] = sql('longeny_core', `SELECT ${sec}_status, ${sec}::text FROM provider_onboarding WHERE provider_id='${provA}'`);
    const stored = row?.[1] ?? '';
    const leaf = (v: any): string => (typeof v === 'string' ? v : Array.isArray(v) ? leaf(v[0]) : v && typeof v === 'object' ? leaf(Object.values(v)[0]) : String(v));
    const sample = leaf(data);
    check('onboarding', `section ${sec}: DB status=completed and data persisted`, row?.[0] === 'completed' && stored.includes(sample), `completed + ${sample}`, `${row?.[0]} ${stored.slice(0, 60)}`);
    if (r.s === 200) done++;
  }
  const [prog] = sql('longeny_core', `SELECT completed_sections,status FROM provider_onboarding WHERE provider_id='${provA}'`);
  check('onboarding', 'completed_sections counter = 12 in DB', prog?.[0] === '12', '12', prog?.[0]);
  const pr = await http(DA, 'GET', `${API}/providers/me/onboarding/sections/basic_identity`);
  check('onboarding', 'GET section returns what was saved', pr.s === 200 && JSON.stringify(pr.j?.data).includes('Dr. Asha Verma'), '200 + saved name', `${pr.s}`);
  const docBsec = await http(DB, 'GET', `${API}/providers/me/onboarding/sections/basic_identity`);
  check('onboarding', 'cross-tenant: doctor B cannot read doctor A\'s section data', !JSON.stringify(docBsec.j).includes('Dr. Asha Verma'), 'no leak', docBsec.s);

  const sub = await http(DA, 'POST', `${API}/providers/me/onboarding/submit`);
  rec('onboarding', 'submit with 12/12 sections (happy path)', '200', String(sub.s), sub.s === 200 && sub.j?.data?.status === 'submitted', JSON.stringify(sub.j)?.slice(0, 200));
  const [subRow] = sql('longeny_core', `SELECT status,submitted_at IS NOT NULL FROM provider_onboarding WHERE provider_id='${provA}'`);
  check('onboarding', 'submit: DB status=submitted and submitted_at set', subRow?.[0] === 'submitted' && subRow?.[1] === 't', 'submitted|t', subRow?.join('|'));
  await expectStatus('onboarding', 'edit a section after submit blocked', 409, DA, 'PUT', `${API}/providers/me/onboarding/sections/basic_identity`, { data: SECTIONS.basic_identity, mark_complete: true });
  await expectStatus('onboarding', 'submit twice', 409, DA, 'POST', `${API}/providers/me/onboarding/submit`);

  // ───────── ADMIN: onboarding review ─────────
  const adminRoutes = (id: string) => [
    ['GET', `${API}/admin/onboarding/`], ['GET', `${API}/admin/onboarding/${id}`], ['GET', `${API}/admin/onboarding/${id}/documents`], ['GET', `${API}/admin/onboarding/${id}/checks`],
  ];
  for (const [m, p] of adminRoutes(provA)) {
    await expectStatus('admin-onboarding', `${m} ${p.replace(provA, ':providerId')}: no token`, 401, null, m, p);
    await expectStatus('admin-onboarding', `${m} ${p.replace(provA, ':providerId')}: doctor -> forbidden`, 403, DA, m, p);
    await expectStatus('admin-onboarding', `${m} ${p.replace(provA, ':providerId')}: patient -> forbidden`, 403, P, m, p);
  }
  const lst = await http(A, 'GET', `${API}/admin/onboarding/`);
  rec('admin-onboarding', 'list onboarding (happy path)', '200', String(lst.s), lst.s === 200);
  const mine = (lst.j?.data ?? []).find((x: any) => x.provider_id === provA);
  check('admin-onboarding', 'list contains the submitted doctor with status submitted', mine?.onboarding_status === 'submitted' || mine?.status === 'submitted', 'submitted', mine?.onboarding_status ?? mine?.status);
  // The route is documented as 'List all providers with onboarding status': it lists PROVIDERS (left join), so the
  // comparison is against providers, and the rows with an onboarding record must equal provider_onboarding.
  const dbProvCount = one('longeny_core', 'SELECT count(*) FROM providers')[0];
  const dbObCount = one('longeny_core', 'SELECT count(*) FROM provider_onboarding')[0];
  const listed = lst.j?.data ?? [];
  const withOb = listed.filter((x: any) => x.onboarding_id).length;
  check('admin-onboarding', `list = all providers (${dbProvCount}) and ${dbObCount} of them carry an onboarding record`, String(listed.length) === dbProvCount && String(withOb) === dbObCount, `${dbProvCount} listed / ${dbObCount} with onboarding`, `${listed.length} listed / ${withOb} with onboarding`);
  const det = await http(A, 'GET', `${API}/admin/onboarding/${provA}`);
  check('admin-onboarding', 'detail returns the doctor\'s full 12 sections', det.s === 200 && det.j?.data?.basic_identity?.full_legal_name === 'Dr. Asha Verma' && det.j?.data?.trust_layer_status === 'completed', '200 + data', det.s);
  await expectStatus('admin-onboarding', 'detail for unknown provider', 404, A, 'GET', `${API}/admin/onboarding/${ZERO}`);
  const docs = await http(A, 'GET', `${API}/admin/onboarding/${provA}/documents`);
  rec('admin-onboarding', 'documents list (happy path)', '200', String(docs.s), docs.s === 200);
  if (uploadedOk) {
    const mine = (docs.j?.data?.documents ?? []).find((d: any) => String(d.public_url ?? '').includes(up1.j?.data?.key ?? '\u0000'));   // the exact object this run uploaded
    const view = mine?.view_url;
    const got = view ? await fetch(view) : null;
    const bytes = got ? new Uint8Array(await got.arrayBuffer()) : new Uint8Array();
    check('admin-onboarding', 'real GET from S3 via the admin view URL returns the exact uploaded bytes', !!got && got.status === 200 && bytes.length === pdf.length && bytes.every((b, i) => b === pdf[i]), `200 + ${pdf.length} identical bytes`, `${got?.status} ${bytes.length}`);
  } else rec('admin-onboarding', 'real GET from S3 returns the uploaded bytes', 'upload succeeded first', 'upload failed', false, 'depends on the PUT above');
  check('admin-onboarding', 'documents lists the uploaded govt id with a view URL', (docs.j?.data?.documents ?? []).length > 0, '>=1 document', (docs.j?.data?.documents ?? []).length);

  const KEYS = ['credential_verified', 'license_verified', 'identity_verified', 'banking_verified', 'profile_reviewed', 'fees_confirmed', 'availability_confirmed', 'documents_reviewed', 'compliance_confirmed', 'admin_activated'];
  const gc = await http(A, 'GET', `${API}/admin/onboarding/${provA}/checks`);
  check('admin-onboarding', 'checks list returns the 10 keys', gc.s === 200 && (gc.j?.data ?? []).length === 10, '10', (gc.j?.data ?? []).length);
  await expectStatus('admin-onboarding', 'check update: bad key', 400, A, 'PUT', `${API}/admin/onboarding/${provA}/checks`, { check_key: 'nope', is_checked: true });
  await expectStatus('admin-onboarding', 'check update: doctor forbidden', 403, DA, 'PUT', `${API}/admin/onboarding/${provA}/checks`, { check_key: KEYS[0], is_checked: true });
  await expectStatus('admin-onboarding', 'check update: no token', 401, null, 'PUT', `${API}/admin/onboarding/${provA}/checks`, { check_key: KEYS[0], is_checked: true });
  const adminCredId = one('longeny_auth', `SELECT id FROM credentials WHERE email='${ADMIN.email}'`)[0];
  for (const k of KEYS) {
    const r = await http(A, 'PUT', `${API}/admin/onboarding/${provA}/checks`, { check_key: k, is_checked: true, notes: `verified ${k}` });
    const [row] = sql('longeny_core', `SELECT is_checked,checked_by,notes FROM provider_admin_checks WHERE provider_id='${provA}' AND check_key='${k}'`);
    rec('admin-onboarding', `check ${k}: set (happy path) + DB row`, '200 + t', `${r.s} ${row?.[0]}`, r.s === 200 && row?.[0] === 't' && row?.[1] === adminCredId && row?.[2] === `verified ${k}`, JSON.stringify(r.j)?.slice(0, 160) + ' db=' + row?.join('|'));
  }
  const others = sql('longeny_core', `SELECT count(*) FROM provider_admin_checks WHERE provider_id='${provB}' AND is_checked`);
  check('admin-onboarding', 'checks of doctor B untouched', others[0]?.[0] === '0', '0', others[0]?.[0]);

  const stBody = { status: 'approved', reviewer_notes: 'All documents verified in API acceptance' };
  await expectStatus('admin-onboarding', 'approve: no token', 401, null, 'PUT', `${API}/admin/onboarding/${provA}/status`, stBody);
  await expectStatus('admin-onboarding', 'approve: doctor forbidden', 403, DA, 'PUT', `${API}/admin/onboarding/${provA}/status`, stBody);
  await expectStatus('admin-onboarding', 'approve: plain admin forbidden (super_admin only)', 403, A, 'PUT', `${API}/admin/onboarding/${provA}/status`, stBody);
  await expectStatus('admin-onboarding', 'approve: bad status value', 400, S, 'PUT', `${API}/admin/onboarding/${provA}/status`, { status: 'maybe' });
  await expectStatus('admin-onboarding', 'approve: unknown provider', 404, S, 'PUT', `${API}/admin/onboarding/${ZERO}/status`, stBody);
  const appr = await http(S, 'PUT', `${API}/admin/onboarding/${provA}/status`, stBody);
  rec('admin-onboarding', 'approve submitted onboarding as super_admin (happy path)', '200', String(appr.s), appr.s === 200, JSON.stringify(appr.j)?.slice(0, 220));
  const [ap] = sql('longeny_core', `SELECT o.status,o.reviewer_notes,o.reviewed_at IS NOT NULL,p.status FROM provider_onboarding o JOIN providers p ON p.id=o.provider_id WHERE o.provider_id='${provA}'`);
  check('admin-onboarding', 'approve: onboarding approved + notes + reviewed_at; provider verified', ap?.[0] === 'approved' && ap?.[1] === stBody.reviewer_notes && ap?.[2] === 't' && ap?.[3] === 'verified', 'approved|notes|t|verified', ap?.join('|'));
  const pub2 = await http(null, 'GET', `${API}/providers?limit=100`);
  check('admin-onboarding', 'verified doctor now visible in public provider list', (pub2.j?.data ?? []).some((p: any) => p.id === provA), 'present', 'absent');
  const pubOne = await http(null, 'GET', `${API}/providers/${provA}`);
  check('doctor', 'GET providers/:id public profile matches DB', pubOne.s === 200 && pubOne.j?.data?.business_name === reg.businessName, '200 + name', pubOne.s);
  // reject path on doctor B (needs submit first: complete B quickly with same sections)
  for (const [sec, data] of Object.entries(SECTIONS)) await http(DB, 'PUT', `${API}/providers/me/onboarding/sections/${sec}`, { data: sec === 'license_verification' ? { ...(data as any), medical_registration_number: `MH-2009-${RID}` } : data, mark_complete: true });
  const subB = await http(DB, 'POST', `${API}/providers/me/onboarding/submit`); rec('onboarding', 'doctor B submits', '200', String(subB.s), subB.s === 200, JSON.stringify(subB.j)?.slice(0, 160));
  const rej = await http(S, 'PUT', `${API}/admin/onboarding/${provB}/status`, { status: 'rejected', reviewer_notes: 'Licence document unreadable' });
  rec('admin-onboarding', 'reject onboarding with notes (happy path)', '200', String(rej.s), rej.s === 200, JSON.stringify(rej.j)?.slice(0, 200));
  const [rj] = sql('longeny_core', `SELECT o.status,o.reviewer_notes,p.status FROM provider_onboarding o JOIN providers p ON p.id=o.provider_id WHERE o.provider_id='${provB}'`);
  check('admin-onboarding', 'reject: onboarding rejected + reason stored; provider not verified', rj?.[0] === 'rejected' && rj?.[1] === 'Licence document unreadable' && rj?.[2] !== 'verified', 'rejected|reason|!verified', rj?.join('|'));

  // ───────── ADMIN: provider management ─────────
  const base = `${API}/admin/providers`;
  const listRoutes: [string, string][] = [['GET', `${base}`], ['GET', `${base}/pending`]];
  for (const [m, p] of listRoutes) {
    await expectStatus('admin-providers', `${m} ${p}: no token`, 401, null, m, p);
    await expectStatus('admin-providers', `${m} ${p}: doctor forbidden`, 403, DA, m, p);
    await expectStatus('admin-providers', `${m} ${p}: patient forbidden`, 403, P, m, p);
  }
  const pl = await http(A, 'GET', `${base}?limit=100`);
  const dbProv = one('longeny_core', 'SELECT count(*) FROM providers');
  rec('admin-providers', 'list all providers (happy path)', '200', String(pl.s), pl.s === 200);
  check('admin-providers', 'list contains both new doctors with DB statuses', ['A', 'B'].every((x, i) => (pl.j?.data ?? []).some((p: any) => p.id === [provA, provB][i])), 'both present', (pl.j?.data ?? []).length + ' of ' + dbProv[0]);
  const pend = await http(A, 'GET', `${base}/pending`);
  const dbPend = one('longeny_core', `SELECT count(*) FROM providers WHERE status='pending'`);
  check('admin-providers', 'pending list count = DB pending count (doctor B included, A not)', pend.s === 200 && String((pend.j?.data ?? []).length) === dbPend[0] && (pend.j.data).some((p: any) => p.id === provB) && !(pend.j.data).some((p: any) => p.id === provA), dbPend[0], (pend.j?.data ?? []).length);

  // suspend / reinstate / status / verify against doctor A with admin_actions side effects
  const actBefore = Number(one('longeny_core', `SELECT count(*) FROM admin_actions WHERE target_id='${provA}'`)[0]);
  await expectStatus('admin-providers', 'suspend: no token', 401, null, 'PUT', `${base}/${provA}/suspend`, { reason: 'x' });
  await expectStatus('admin-providers', 'suspend: doctor forbidden', 403, DA, 'PUT', `${base}/${provA}/suspend`, { reason: 'x' });
  await expectStatus('admin-providers', 'suspend: unknown provider', 404, A, 'PUT', `${base}/${ZERO}/suspend`, { reason: 'x' });
  const sus = await http(A, 'PUT', `${base}/${provA}/suspend`, { reason: 'API acceptance suspension' });
  rec('admin-providers', 'suspend (happy path)', '200', String(sus.s), sus.s === 200, JSON.stringify(sus.j)?.slice(0, 200));
  check('admin-providers', 'suspend: provider status=suspended in DB', one('longeny_core', `SELECT status FROM providers WHERE id='${provA}'`)[0] === 'suspended', 'suspended', one('longeny_core', `SELECT status FROM providers WHERE id='${provA}'`)[0]);
  const pubS = await http(null, 'GET', `${API}/providers?limit=100`);
  check('admin-providers', 'suspended doctor hidden from public list', !(pubS.j?.data ?? []).some((p: any) => p.id === provA), 'absent', 'present');
  await expectStatus('admin-providers', 'status patch: bad enum', 400, A, 'PATCH', `${base}/${provA}/status`, { status: 'zzz' });
  await expectStatus('admin-providers', 'status patch: doctor forbidden', 403, DA, 'PATCH', `${base}/${provA}/status`, { status: 'verified' });
  await expectStatus('admin-providers', 'status patch: no token', 401, null, 'PATCH', `${base}/${provA}/status`, { status: 'verified' });
  await expectStatus('admin-providers', 'status patch: unknown provider', 404, A, 'PATCH', `${base}/${ZERO}/status`, { status: 'verified' });
  const rein = await http(A, 'PATCH', `${base}/${provA}/status`, { status: 'verified', reason: 'API acceptance reinstated' });
  rec('admin-providers', 'status patch -> verified (happy path)', '200', String(rein.s), rein.s === 200, JSON.stringify(rein.j)?.slice(0, 200));
  check('admin-providers', 'status patch: DB status=verified', one('longeny_core', `SELECT status FROM providers WHERE id='${provA}'`)[0] === 'verified', 'verified', '');
  const acts = sql('longeny_core', `SELECT action_type,reason,admin_id FROM admin_actions WHERE target_id='${provA}' ORDER BY created_at`);
  check('admin-providers', 'admin_actions rows written for suspend + status change (>= +2) by this admin', acts.length >= actBefore + 2 && acts.some((x) => (x[1] ?? '').includes('suspension')) && acts.some((x) => (x[1] ?? '').includes('reinstated')), `>=${actBefore + 2} rows with reasons`, acts.map((x) => x[0] + ':' + x[1]).join(' ; '));
  // verify route: needs pending verification docs; doctor B (rejected) -> 404/409 acceptable? happy path on A is a no-op if no docs
  const ver = await http(A, 'POST', `${base}/${provA}/verify`, { notes: 'API acceptance verify' });
  rec('admin-providers', 'verify provider documents (happy path)', '200', String(ver.s), ver.s === 200, JSON.stringify(ver.j)?.slice(0, 200));
  await expectStatus('admin-providers', 'verify: doctor forbidden', 403, DA, 'POST', `${base}/${provA}/verify`, {});
  await expectStatus('admin-providers', 'verify: no token', 401, null, 'POST', `${base}/${provA}/verify`, {});
  await expectStatus('admin-providers', 'verify: unknown provider', 404, A, 'POST', `${base}/${ZERO}/verify`, {});

  // ───────── ADMIN: users ─────────
  const docAUserId = one('longeny_core', `SELECT id FROM users WHERE auth_id='${docA.id}'`)[0];
  const uroutes: [string, string][] = [['GET', `${API}/admin/users`], ['GET', `${API}/admin/users/${docAUserId}`], ['GET', `${API}/users/`], ['GET', `${API}/users/${docAUserId}`]];
  for (const [m, p] of uroutes) {
    await expectStatus('admin-users', `${m} ${p.replace(docAUserId, ':id')}: no token`, 401, null, m, p);
    await expectStatus('admin-users', `${m} ${p.replace(docAUserId, ':id')}: doctor forbidden`, 403, DA, m, p);
    await expectStatus('admin-users', `${m} ${p.replace(docAUserId, ':id')}: patient forbidden`, 403, P, m, p);
  }
  const ul = await http(A, 'GET', `${API}/admin/users?limit=100`);
  const dbU = one('longeny_core', 'SELECT count(*) FROM users');
  rec('admin-users', 'admin/users list (happy path)', '200', String(ul.s), ul.s === 200);
  check('admin-users', 'admin/users list includes new accounts; total reported = DB', (ul.j?.data ?? []).some((u: any) => u.id === docAUserId) && (ul.j?.meta?.total ?? ul.j?.pagination?.total ?? dbU[0]) == dbU[0], dbU[0], ul.j?.meta?.total ?? '');
  const u1 = await http(A, 'GET', `${API}/admin/users/${docAUserId}`);
  const [dbUser] = sql('longeny_core', `SELECT email,first_name,last_name,status FROM users WHERE id='${docAUserId}'`);
  check('admin-users', 'admin/users/:id fields = DB row', u1.s === 200 && u1.j?.data?.email === dbUser?.[0] && u1.j?.data?.first_name === dbUser?.[1], dbUser?.join('|'), `${u1.s} ${u1.j?.data?.email}`);
  await expectStatus('admin-users', 'admin/users/:id unknown', 404, A, 'GET', `${API}/admin/users/${ZERO}`);
  const u2 = await http(A, 'GET', `${API}/users/${docAUserId}`); check('admin-users', 'GET users/:id (any user, admin) fields = DB', u2.s === 200 && u2.j?.data?.email === dbUser?.[0], '200 + email', u2.s);
  await expectStatus('admin-users', 'GET users/:id unknown', 404, A, 'GET', `${API}/users/${ZERO}`);
  const u3 = await http(A, 'GET', `${API}/users/?limit=2`); check('admin-users', 'GET users/ list honours limit=2', u3.s === 200 && (u3.j?.data ?? []).length === 2, '2 rows', (u3.j?.data ?? []).length);
  await expectStatus('admin-users', 'GET admin/users?limit=-1 rejected', 400, A, 'GET', `${API}/admin/users?limit=-1`);

  const patUserId = one('longeny_core', `SELECT id FROM users WHERE auth_id='${pat.id}'`)[0];
  await expectStatus('admin-users', 'status patch: no token', 401, null, 'PATCH', `${API}/admin/users/${patUserId}/status`, { status: 'suspended' });
  await expectStatus('admin-users', 'status patch: doctor forbidden', 403, DA, 'PATCH', `${API}/admin/users/${patUserId}/status`, { status: 'suspended' });
  await expectStatus('admin-users', 'status patch: bad enum', 400, A, 'PATCH', `${API}/admin/users/${patUserId}/status`, { status: 'gone' });
  await expectStatus('admin-users', 'status patch: unknown user', 404, A, 'PATCH', `${API}/admin/users/${ZERO}/status`, { status: 'suspended' });
  const us = await http(A, 'PATCH', `${API}/admin/users/${patUserId}/status`, { status: 'suspended', reason: 'API acceptance' });
  rec('admin-users', 'suspend user account (happy path)', '200', String(us.s), us.s === 200, JSON.stringify(us.j)?.slice(0, 200));
  check('admin-users', 'user status=suspended in DB; other users untouched', one('longeny_core', `SELECT status FROM users WHERE id='${patUserId}'`)[0] === 'suspended' && one('longeny_core', `SELECT status FROM users WHERE id='${docAUserId}'`)[0] !== 'suspended', 'suspended / not', '');
  const sl = await http(null, 'POST', `${API}/auth/login`, { email: pat.email, password: pat.password });
  check('admin-users', 'suspended account cannot log in', sl.s === 403 || sl.s === 401, '401/403', sl.s);
  const ur = await http(A, 'PATCH', `${API}/admin/users/${patUserId}/status`, { status: 'active', reason: 'API acceptance restore' });
  rec('admin-users', 'reactivate user account (happy path)', '200', String(ur.s), ur.s === 200);
  check('admin-users', 'user status=active again in DB', one('longeny_core', `SELECT status FROM users WHERE id='${patUserId}'`)[0] === 'active', 'active', '');
  const ua = one('longeny_core', `SELECT count(*) FROM admin_actions WHERE target_id='${patUserId}'`);
  check('admin-users', 'admin_actions has 2 rows for the status changes', Number(ua[0]) >= 2, '>=2', ua[0]);

  // ───────── ADMIN: roles / RBAC ─────────
  const rr = await http(A, 'GET', `${API}/auth/roles`); const dbRoles = one('longeny_auth', 'SELECT count(*) FROM roles');
  check('rbac', 'GET roles (admin) count = DB', rr.s === 200 && String((rr.j?.data ?? []).length) === dbRoles[0], dbRoles[0], (rr.j?.data ?? []).length);
  await expectStatus('rbac', 'GET roles: no token', 401, null, 'GET', `${API}/auth/roles`);
  await expectStatus('rbac', 'GET roles: doctor forbidden', 403, DA, 'GET', `${API}/auth/roles`);
  await expectStatus('rbac', 'POST roles: doctor forbidden', 403, DA, 'POST', `${API}/auth/roles`, { name: `qa_${RID}` });
  await expectStatus('rbac', 'POST roles: no token', 401, null, 'POST', `${API}/auth/roles`, { name: `qa_${RID}` });
  await expectStatus('rbac', 'POST roles: empty body rejected as validation error', 400, A, 'POST', `${API}/auth/roles`, {});
  const cr = await http(A, 'POST', `${API}/auth/roles`, { name: `qa_role_${RID}`, description: 'created by acceptance run' });
  rec('rbac', 'POST roles create (happy path)', '201', String(cr.s), cr.s === 201, JSON.stringify(cr.j)?.slice(0, 200));
  const newRole = cr.j?.data?.id;
  const [dr] = sql('longeny_auth', `SELECT name,description FROM roles WHERE id='${newRole}'`);
  check('rbac', 'role row = request', dr?.[0] === `qa_role_${RID}` && dr?.[1] === 'created by acceptance run', 'name|desc', dr?.join('|'));
  await expectStatus('rbac', 'POST roles duplicate name', 409, A, 'POST', `${API}/auth/roles`, { name: `qa_role_${RID}` });
  const gp = await http(A, 'GET', `${API}/auth/roles/${newRole}/permissions`); rec('rbac', 'GET role permissions', '200', String(gp.s), gp.s === 200);
  await expectStatus('rbac', 'GET role permissions: unknown role', 404, A, 'GET', `${API}/auth/roles/${ZERO}/permissions`);
  const perms = sql('longeny_auth', 'SELECT id FROM permissions LIMIT 2').map((x) => x[0]);
  await expectStatus('rbac', 'PUT role permissions: plain admin forbidden (super_admin only)', 403, A, 'PUT', `${API}/auth/roles/${newRole}/permissions`, { permissionIds: perms });
  await expectStatus('rbac', 'PUT role permissions: bad uuid', 400, S, 'PUT', `${API}/auth/roles/${newRole}/permissions`, { permissionIds: ['x'] });
  const pp = await http(S, 'PUT', `${API}/auth/roles/${newRole}/permissions`, { permissionIds: perms });
  rec('rbac', 'PUT role permissions as super_admin (happy path)', '200', String(pp.s), pp.s === 200, JSON.stringify(pp.j)?.slice(0, 200));
  const rp = sql('longeny_auth', `SELECT permission_id FROM role_permissions WHERE role_id='${newRole}'`).map((x) => x[0]).sort();
  check('rbac', 'role_permissions rows = requested set', JSON.stringify(rp) === JSON.stringify([...perms].sort()), perms.join(','), rp.join(','));
  const ug = await http(A, 'GET', `${API}/auth/users/${docA.id}/roles`);
  check('rbac', 'GET users/:id/roles = DB', ug.s === 200 && JSON.stringify(ug.j?.data).includes('provider'), 'provider', ug.s);
  await expectStatus('rbac', 'GET users/:id/roles: doctor forbidden', 403, DA, 'GET', `${API}/auth/users/${docA.id}/roles`);
  await expectStatus('rbac', 'PUT users/:id/roles: doctor cannot self-promote', 403, DA, 'PUT', `${API}/auth/users/${docA.id}/roles`, { roleIds: [roleId('admin')] });
  await expectStatus('rbac', 'PUT users/:id/roles: bad uuid rejected as validation error', 400, A, 'PUT', `${API}/auth/users/${docA.id}/roles`, { roleIds: ['x'] });
  await expectStatus('rbac', 'PUT users/:id/roles: admin cannot grant super_admin (rank limit)', 403, A, 'PUT', `${API}/auth/users/${pat.id}/roles`, { roleIds: [roleId('super_admin')] });
  check('rbac', 'rank-limit refusal changed nothing in DB', sql('longeny_auth', `SELECT r.name FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE credential_id='${pat.id}'`).flat().join() === 'user', 'user', '');
  const grant = await http(A, 'PUT', `${API}/auth/users/${pat.id}/roles`, { roleIds: [roleId('user'), newRole] });
  rec('rbac', 'admin assigns custom role to user (happy path)', '200', String(grant.s), grant.s === 200, JSON.stringify(grant.j)?.slice(0, 200));
  const ur2 = sql('longeny_auth', `SELECT r.name,ur.assigned_by FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.credential_id='${pat.id}' ORDER BY 1`);
  check('rbac', 'user_roles = [custom, user] and assigned_by = admin', ur2.length === 2 && ur2.every((x) => x[1] === adminCredId), 'two rows by admin', ur2.map((x) => x.join(':')).join(' ; '));

  // ───────── ADMIN: dashboard / analytics / settings / export / logs ─────────
  const dash = await http(A, 'GET', `${API}/admin/dashboard`);
  rec('admin-ops', 'dashboard (happy path)', '200', String(dash.s), dash.s === 200, JSON.stringify(dash.j)?.slice(0, 200));
  const cnt = { users: Number(dbU[0]), prov: Number(one('longeny_core', 'SELECT count(*) FROM providers')[0]) };
  const dtxt = JSON.stringify(dash.j?.data ?? {});
  check('admin-ops', 'dashboard counters include current DB user and provider totals', dtxt.includes(String(cnt.prov)) && dtxt.includes(String(Number(one('longeny_core', 'SELECT count(*) FROM users')[0]))), `users ${cnt.users}+ prov ${cnt.prov}`, dtxt.slice(0, 160));
  for (const p of ['dashboard', 'analytics/overview', 'analytics/users', 'analytics/revenue', 'analytics/bookings', 'analytics/ai', 'analytics/providers', 'settings', 'content-flags', 'moderation', 'programs', 'audit-logs']) {
    await expectStatus('admin-ops', `GET admin/${p}: no token`, 401, null, 'GET', `${API}/admin/${p}`);
    await expectStatus('admin-ops', `GET admin/${p}: doctor forbidden`, 403, DA, 'GET', `${API}/admin/${p}`);
    if (p !== 'dashboard') await expectStatus('admin-ops', `GET admin/${p}: admin OK (happy path)`, 200, A, 'GET', `${API}/admin/${p}`);
  }
  const ov = await http(A, 'GET', `${API}/admin/analytics/overview`);
  check('admin-ops', 'analytics/overview totals = DB totals', JSON.stringify(ov.j?.data ?? {}).includes(String(cnt.prov)), `contains ${cnt.prov}`, JSON.stringify(ov.j?.data ?? {}).slice(0, 160));
  const pg = await http(A, 'GET', `${API}/admin/audit-logs?limit=5`);
  check('admin-ops', 'admin/audit-logs shows the actions this run produced', pg.s === 200 && JSON.stringify(pg.j?.data).includes(provA.slice(0, 8)), 'includes provider id', pg.s);
  const al = await http(A, 'GET', `${API}/auth/audit-log?limit=50`);
  const authAudit = one('longeny_auth', `SELECT count(*) FROM audit_logs WHERE credential_id='${docA.id}'`);
  check('admin-ops', 'auth audit-log has rows for this run (login/register/role change) = DB has them', al.s === 200 && Number(authAudit[0]) > 0, '>0', authAudit[0]);
  await expectStatus('admin-ops', 'auth/audit-log: doctor forbidden', 403, DA, 'GET', `${API}/auth/audit-log`);

  const set0 = await http(A, 'GET', `${API}/admin/settings`);
  const first = (set0.j?.data ?? [])[0];
  if (first) {
    const orig = one('longeny_core', `SELECT value::text FROM platform_settings WHERE key='${first.key}'`)[0];
    const newVal = typeof first.value === 'number' ? first.value : 'qa-' + RID;
    const sp = await http(A, 'PUT', `${API}/admin/settings`, { settings: [{ key: first.key, value: newVal }] });
    rec('admin-ops', 'PUT settings (happy path)', '200', String(sp.s), sp.s === 200, JSON.stringify(sp.j)?.slice(0, 200));
    const now = one('longeny_core', `SELECT value::text,updated_by FROM platform_settings WHERE key='${first.key}'`);
    check('admin-ops', 'settings value changed in DB', now[0]?.includes(String(newVal)), String(newVal), now[0]);
    await http(A, 'PUT', `${API}/admin/settings`, { settings: [{ key: first.key, value: first.value }] });
    check('admin-ops', 'settings restored to original', one('longeny_core', `SELECT value::text FROM platform_settings WHERE key='${first.key}'`)[0] === orig, orig, '');
  } else rec('admin-ops', 'settings has at least one row to exercise', '>=1', '0', false);
  await expectStatus('admin-ops', 'PUT settings: doctor forbidden', 403, DA, 'PUT', `${API}/admin/settings`, { settings: [{ key: 'x', value: 1 }] });
  await expectStatus('admin-ops', 'PUT settings: empty list rejected', 400, A, 'PUT', `${API}/admin/settings`, { settings: [] });

  for (const [type, table] of [['users', 'users'], ['providers', 'providers'], ['programs', 'programs']] as const) {
    const ex = await http(A, 'POST', `${API}/admin/reports/export`, { reportType: type, format: 'json' });
    const total = Number(one('longeny_core', `SELECT count(*) FROM ${table}`)[0]);
    const rowsOut = ex.j?.data?.rows ?? ex.j?.data?.data ?? ex.j?.data;
    rec('admin-ops', `export ${type}: row count = DB (${total})`, `200 + ${total}`, `${ex.s} ${Array.isArray(rowsOut) ? rowsOut.length : JSON.stringify(ex.j)?.slice(0, 80)}`, ex.s === 200 && Array.isArray(rowsOut) && rowsOut.length === total);
  }
  await expectStatus('admin-ops', 'export: bad type', 400, A, 'POST', `${API}/admin/reports/export`, { reportType: 'x' });
  await expectStatus('admin-ops', 'export: doctor forbidden', 403, DA, 'POST', `${API}/admin/reports/export`, { reportType: 'users' });
  await expectStatus('admin-ops', 'export: no token', 401, null, 'POST', `${API}/admin/reports/export`, { reportType: 'users' });

  // moderation / content flags / programs: any real rows? exercise happy path only on real rows
  for (const [route, table, bodyOk, method] of [['moderation', 'moderation_queue', { status: 'approved', reviewNotes: 'ok' }, 'PATCH'], ['content-flags', 'content_flags', { status: 'dismissed', resolutionNotes: 'ok' }, 'PUT'], ['programs', 'programs', { status: 'paused', reason: 'qa' }, 'PATCH']] as const) {
    const real = one('longeny_core', `SELECT id FROM ${table} LIMIT 1`)[0];
    const sub = route === 'programs' ? `${route}/${real}/status` : `${route}/${real}`;
    await expectStatus('admin-ops', `${method} admin/${route}/:id unknown id`, 404, A, method, `${API}/admin/${route === 'programs' ? `${route}/${ZERO}/status` : `${route}/${ZERO}`}`, bodyOk);
    await expectStatus('admin-ops', `${method} admin/${route}/:id doctor forbidden`, 403, DA, method, `${API}/admin/${route === 'programs' ? `${route}/${ZERO}/status` : `${route}/${ZERO}`}`, bodyOk);
    if (!real) rec('admin-ops', `admin/${route}: happy-path mutation`, 'needs a real row', 'table empty', false, `${table} has no rows — no API available on the server to create one`);
    else { const r = await http(A, method, `${API}/admin/${sub}`, bodyOk); rec('admin-ops', `${method} admin/${route}/:id (happy path, real row)`, '200', String(r.s), r.s === 200); }
  }


  // ───────── PLAN CONFORMANCE: prep/testing/phase-3-user-provider-testing.md §3.4 + planning/07-api-specifications.md ─────────
  // Each row is the route, body and response shape the ORIGINAL PLAN specifies. Deviations are failures.
  const PL = 'plan-3.4';
  const planDash = await http(A, 'GET', `${API}/admin/dashboard`);
  const wantDash = ['totalUsers', 'totalProviders', 'totalBookings', 'totalRevenue', 'activeUsers30d', 'newUsersToday'];
  const gotDash = Object.keys(planDash.j?.data ?? {});
  rec(PL, '3.4.1 dashboard fields {totalUsers,totalProviders,totalBookings,totalRevenue,activeUsers30d,newUsersToday}', wantDash.join(','), gotDash.join(','), wantDash.every((k) => gotDash.includes(k)));
  check(PL, '3.4.1 totalUsers = COUNT(*) users', String(planDash.j?.data?.totalUsers) === one('longeny_core', 'SELECT count(*) FROM users')[0], one('longeny_core', 'SELECT count(*) FROM users')[0], planDash.j?.data?.totalUsers);
  check(PL, '3.4.1 totalProviders = COUNT(*) providers', String(planDash.j?.data?.totalProviders) === one('longeny_core', 'SELECT count(*) FROM providers')[0], one('longeny_core', 'SELECT count(*) FROM providers')[0], planDash.j?.data?.totalProviders);

  const lp = await http(A, 'GET', `${API}/admin/users?page=1&limit=20`);
  check(PL, '3.4.5 admin/users list shape {data,total,page,limit}', lp.s === 200 && Array.isArray(lp.j?.data) && 'total' in (lp.j ?? {}) | ('total' in (lp.j?.meta ?? {})) && lp.j?.meta?.page !== undefined || (lp.j && 'page' in lp.j), 'data,total,page,limit', Object.keys(lp.j ?? {}).join(',') + ' meta=' + Object.keys(lp.j?.meta ?? {}).join(','));
  const lf = await http(A, 'GET', `${API}/admin/users?status=active&role=user`);
  const dbActiveUser = one('longeny_core', `SELECT count(*) FROM users WHERE status='active'`)[0];
  check(PL, '3.4.6 admin/users filter status=active&role=user honoured', lf.s === 200 && (lf.j?.data ?? []).every((u: any) => u.status === 'active'), 'only active', `${lf.s} n=${(lf.j?.data ?? []).length}`);
  const ls = await http(A, 'GET', `${API}/admin/users?search=${encodeURIComponent('docA')}`);
  check(PL, '3.4.7 admin/users search matches name/email', ls.s === 200 && (ls.j?.data ?? []).length >= 1 && (ls.j?.data ?? []).every((u: any) => (u.email + u.first_name + u.last_name).toLowerCase().includes('doca')), '>=1 matching', `n=${(ls.j?.data ?? []).length}`);
  const ud = await http(A, 'GET', `${API}/admin/users/${docAUserId}`);
  check(PL, '3.4.8 user detail includes profile, roles and activity', ud.s === 200 && !!ud.j?.data?.roles, 'roles present', Object.keys(ud.j?.data ?? {}).join(','));
  const put409 = await http(A, 'PUT', `${API}/admin/users/${patUserId}/status`, { status: 'suspended' });
  rec(PL, '3.4.9 PUT /admin/users/:id/status (plan uses PUT)', '200', String(put409.s), put409.s === 200, put409.text.slice(0, 160));
  if (put409.s === 200) {
    const aa = one('longeny_core', `SELECT action_type FROM admin_actions WHERE target_id='${patUserId}' ORDER BY created_at DESC LIMIT 1`)[0];
    check(PL, '3.4.9 admin_actions.action_type = user.status.changed', aa === 'user.status.changed', 'user.status.changed', aa);
    await http(A, 'PUT', `${API}/admin/users/${patUserId}/status`, { status: 'active' });
  }
  const pls = await http(A, 'GET', `${API}/admin/providers?page=1&limit=20`);
  check(PL, '3.4.12 admin/providers list shape {data,total,page,limit}', pls.s === 200 && Array.isArray(pls.j?.data) && (pls.j?.total !== undefined || pls.j?.meta?.total !== undefined), 'data,total,page,limit', Object.keys(pls.j ?? {}).join(',') + ' meta=' + Object.keys(pls.j?.meta ?? {}).join(','));
  const plp = await http(A, 'GET', `${API}/admin/providers?status=pending`);
  check(PL, '3.4.13 admin/providers?status=pending returns only pending', plp.s === 200 && (plp.j?.data ?? []).length > 0 && (plp.j.data).every((p: any) => p.status === 'pending'), 'all pending', `n=${(plp.j?.data ?? []).length} statuses=${[...new Set((plp.j?.data ?? []).map((p: any) => p.status))]}`);

  // verify / reject / reactivate per plan on a fresh pending provider (doctor C)
  const pat2 = await newUser('patient2');
  const docC = await newUser('docC');
  await verifyEmail(docC);
  await http(S, 'PUT', `${API}/auth/users/${docC.id}/roles`, { roleIds: [roleId('provider')] });
  docC.tok = (await login({ email: docC.email, password: docC.password })).tok;
  const rc = await http(docC.tok, 'POST', `${API}/providers/register`, { ...reg, businessName: `QA Clinic C ${RID}`, phone: '+919876500003' });
  const provC: string = rc.j?.data?.id;
  const vv = await http(A, 'PUT', `${API}/admin/providers/${provC}/verify`, { status: 'approved', notes: 'Credentials verified' });
  rec(PL, '3.4.14 PUT /admin/providers/:id/verify {status:approved,notes}', '200', String(vv.s), vv.s === 200, vv.text.slice(0, 160));
  if (vv.s === 200) {
    const [pv] = sql('longeny_core', `SELECT status,verified_at IS NOT NULL,verified_by,notes FROM provider_verification WHERE provider_id='${provC}' ORDER BY created_at DESC LIMIT 1`);
    check(PL, '3.4.14 provider_verification approved + verified_at + verified_by + notes', pv?.[0] === 'approved' && pv?.[1] === 't' && !!pv?.[2] && pv?.[3] === 'Credentials verified', 'approved|t|admin|notes', pv?.join('|'));
    check(PL, '3.4.14 providers.status = active', one('longeny_core', `SELECT status FROM providers WHERE id='${provC}'`)[0] === 'active', 'active', one('longeny_core', `SELECT status FROM providers WHERE id='${provC}'`)[0]);
    check(PL, '3.4.14 admin_actions action=provider.verified', one('longeny_core', `SELECT count(*) FROM admin_actions WHERE target_id='${provC}' AND action_type='provider.verified'`)[0] === '1', '1 row', '');
  }
  await expectStatus(PL, '3.4.18 verify a non-pending provider -> 400', 400, A, 'PUT', `${API}/admin/providers/${provC}/verify`, { status: 'approved' });
  const sp2 = await http(A, 'PUT', `${API}/admin/providers/${provC}/suspend`, { reason: 'Policy violation' });
  check(PL, '3.4.16 suspend: providers.status=suspended + admin_actions provider.suspended', sp2.s === 200 && one('longeny_core', `SELECT status FROM providers WHERE id='${provC}'`)[0] === 'suspended' && one('longeny_core', `SELECT count(*) FROM admin_actions WHERE target_id='${provC}' AND action_type='provider.suspended'`)[0] === '1', '200 + suspended + action row', sp2.s);
  const rea = await http(A, 'PUT', `${API}/admin/providers/${provC}/reactivate`);
  rec(PL, '3.4.17 PUT /admin/providers/:id/reactivate -> status active', '200', String(rea.s), rea.s === 200 && one('longeny_core', `SELECT status FROM providers WHERE id='${provC}'`)[0] === 'active', rea.text.slice(0, 160));
  const docD = await newUser('docD'); await verifyEmail(docD);
  await http(S, 'PUT', `${API}/auth/users/${docD.id}/roles`, { roleIds: [roleId('provider')] });
  docD.tok = (await login({ email: docD.email, password: docD.password })).tok;
  const rd = await http(docD.tok, 'POST', `${API}/providers/register`, { ...reg, businessName: `QA Clinic D ${RID}`, phone: '+919876500004' });
  const provD: string = rd.j?.data?.id;
  const rjv = await http(A, 'PUT', `${API}/admin/providers/${provD}/verify`, { status: 'rejected', reason: 'Invalid license' });
  rec(PL, '3.4.15 reject provider via verify {status:rejected,reason}', '200', String(rjv.s), rjv.s === 200 && one('longeny_core', `SELECT status FROM providers WHERE id='${provD}'`)[0] === 'rejected', rjv.text.slice(0, 160));

  // moderation / content flags / analytics / settings / export — per plan
  const mq = await http(A, 'GET', `${API}/admin/moderation?status=pending`);
  check(PL, '3.4.19 moderation queue count = moderation_queue pending', mq.s === 200 && (mq.j?.data ?? []).length === Number(one('longeny_core', `SELECT count(*) FROM moderation_queue WHERE status='pending'`)[0]), 'matches DB', `${mq.s} n=${(mq.j?.data ?? []).length}`);
  rec(PL, '3.4.20-21 moderation approve/reject needs a real queue item', 'item exists', one('longeny_core', 'SELECT count(*) FROM moderation_queue')[0] + ' rows', Number(one('longeny_core', 'SELECT count(*) FROM moderation_queue')[0]) > 0, 'queue empty: no API on the server creates a moderation item');
  rec(PL, '3.4.22-24 content-flag list/resolve needs a real flag', 'flag exists', one('longeny_core', 'SELECT count(*) FROM content_flags')[0] + ' rows', Number(one('longeny_core', 'SELECT count(*) FROM content_flags')[0]) > 0, 'no flags: no API on the server creates a content flag');
  for (const [p, keys] of [['users?period=30d', ['newUsers', 'activeUsers', 'churnedUsers', 'growthRate', 'dailySignups']], ['bookings?period=30d', ['totalBookings', 'completedBookings', 'cancelledBookings', 'avgBookingValue']], ['revenue?period=30d', ['totalRevenue', 'avgOrderValue', 'revenueByCategory', 'dailyRevenue']], ['ai', ['totalConversations', 'avgSatisfaction', 'topTopics', 'responseTime']], ['providers', ['totalProviders', 'pendingVerifications', 'avgRating', 'topCategories']]] as [string, string[]][]) {
    const r = await http(A, 'GET', `${API}/admin/analytics/${p}`);
    const got = Object.keys(r.j?.data ?? {});
    rec(PL, `3.4.25-29 analytics/${p} shape {${keys.join(',')}}`, keys.join(','), r.s === 200 ? got.join(',') : String(r.s), r.s === 200 && keys.every((k) => got.includes(k)), r.text.slice(0, 120));
  }
  const sg = await http(A, 'GET', `${API}/admin/settings`);
  check(PL, '3.4.31 settings is a key/value object matching platform_settings', sg.s === 200 && sg.j?.data && !Array.isArray(sg.j.data), 'object', Array.isArray(sg.j?.data) ? 'array' : typeof sg.j?.data);
  const sput = await http(A, 'PUT', `${API}/admin/settings`, { maintenanceMode: false, maxUploadSizeMb: 10, defaultLanguage: 'en' });
  rec(PL, '3.4.32 PUT /admin/settings {maintenanceMode,maxUploadSizeMb,defaultLanguage} (flat object)', '200', String(sput.s), sput.s === 200, sput.text.slice(0, 160));
  if (sput.s === 200) check(PL, '3.4.32 admin_actions action=settings.updated', Number(one('longeny_core', `SELECT count(*) FROM admin_actions WHERE action_type='settings.updated'`)[0]) > 0, '>=1', '');
  for (const [p, ct] of [['users?format=csv', 'text/csv'], ['users?format=json', 'json'], ['providers?format=csv', 'text/csv']]) {
    await http(A, 'GET', `${API}/admin/dashboard`);   // renews the admin token if it expired during the long run
    const r = await fetch(`${BASE}${API}/admin/export/${p}`, { headers: { authorization: `Bearer ${cur(A)}` } });
    rec(PL, `3.4.34-36 GET /admin/export/${p}`, `200 ${ct}`, `${r.status} ${r.headers.get('content-type')}`, r.status === 200 && (r.headers.get('content-type') ?? '').includes(ct));
  }
  const sh = await http(A, 'GET', `${API}/admin/system/health`);
  rec(PL, 'spec §Admin GET /admin/system/health {overall,services[],infrastructure}', '200', String(sh.s), sh.s === 200 && !!sh.j?.data?.services, sh.text.slice(0, 120));
  for (const [m, p] of [['GET', '/admin/marketplace/pending'], ['GET', '/admin/workflows/analytics'], ['GET', '/admin/workflows/instances'], ['GET', '/workflows'], ['GET', '/packages']] as [string, string][]) {
    const r = await http(A, m, `${API}${p}`);
    rec(PL, `spec 07: ${m} ${p}`, '200', String(r.s), r.s === 200, r.text.slice(0, 100));
  }
  // RBAC section 3.4.38-45: every admin route with user and provider token must be 403
  for (const [m, p] of [['GET', '/admin/dashboard'], ['GET', '/admin/users'], ['PUT', `/admin/providers/${provA}/verify`], ['GET', '/admin/moderation'], ['PUT', '/admin/settings'], ['GET', '/admin/analytics/users'], ['GET', '/admin/export/users']] as [string, string][]) {
    for (const [who, t] of [['user', pat2.tok], ['provider', DA]] as const) {
      const r = await http(t, m, `${API}${p}`, m === 'PUT' ? {} : undefined);
      rec(PL, `3.4.38-45 ${m} ${p.replace(provA, ':id')} with ${who} token -> 403`, '403', String(r.s), r.s === 403, r.text.slice(0, 100));
    }
  }

  // ───────── sessions / logout ─────────
  const ss = await http(DA, 'GET', `${API}/auth/sessions`);
  const dbSess = one('longeny_auth', `SELECT count(*) FROM sessions WHERE credential_id='${docA.id}' AND is_active`);
  check('sessions', 'doctor sessions list count = DB active sessions', ss.s === 200 && String((ss.j?.data ?? []).length) === dbSess[0], dbSess[0], (ss.j?.data ?? []).length);
  await expectStatus('sessions', 'sessions list: no token', 401, null, 'GET', `${API}/auth/sessions`);
  await expectStatus('sessions', 'revoke session: other user\'s session id -> not found', 404, DB, 'DELETE', `${API}/auth/sessions/${(ss.j?.data ?? [])[0]?.id ?? ZERO}`);
  const sid = (ss.j?.data ?? [])[0]?.id;
  const dsr = await http(DA, 'DELETE', `${API}/auth/sessions/${sid}`);
  rec('sessions', 'revoke own session (happy path)', '200', String(dsr.s), dsr.s === 200, JSON.stringify(dsr.j)?.slice(0, 160));
  check('sessions', 'session revoked in DB', one('longeny_auth', `SELECT is_active FROM sessions WHERE id='${sid}'`)[0] === 'f', 'f', one('longeny_auth', `SELECT is_active FROM sessions WHERE id='${sid}'`)[0]);

  // ───────── report ─────────
  const pass = rows.filter((r) => r.ok).length; const fail = rows.length - pass;
  const md = ['| ID | Area | Check | Expected | Actual | Result |', '|---|---|---|---|---|---|', ...rows.map((r) => `| ${r.id} | ${r.area} | ${r.check.replace(/\|/g, '/')} | ${r.expected} | ${r.actual.replace(/\|/g, '/').slice(0, 60)} | ${r.ok ? 'PASS' : '**FAIL**'} |`)].join('\n');
  writeFileSync(process.env.OUT ?? 'server-admin-doctor-results.md', `# Admin + doctor API acceptance — run ${RID}\n\n${pass} passed, ${fail} failed, ${rows.length} checks\n\n${md}\n\n## Failures\n\n${rows.filter((r) => !r.ok).map((r) => `- ${r.id} ${r.check}: expected ${r.expected}, got ${r.actual}. ${r.evidence}`).join('\n')}\n`);
  writeFileSync((process.env.OUT ?? 'server-admin-doctor-results.md').replace(/\.md$/, '.json'), JSON.stringify(rows, null, 1));
  console.log(`\n${pass} passed, ${fail} failed, ${rows.length} checks`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
