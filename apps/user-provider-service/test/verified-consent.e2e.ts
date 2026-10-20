/**
 * Verified consent by email, part 1 (V-W13-4): CARRY-FORWARD A2, framework section 12 step 1
 * ("Sign up & consent"), diagram "1 Sign up & consent". Under the testing improvement principle
 * (prep/testing/README.md): zero mock, zero stub, zero seeding.
 *
 * Every actor, profile, team seat and request is created through the real routes: accounts register
 * and log in through auth-service; providers register, are verified by an admin and receive the
 * provider role from the seeded super admin; profiles come from POST /profiles; the request, the
 * re-send and the owner reads are the real owner routes. The link token is taken out of the REAL
 * email read from Mailpit (SMTP w7mail), and the public endpoints (no login) are called as an
 * anonymous client. Reminders and expiry are driven through the HMAC scan with its `asOf` test
 * clock, signed the way the operator job signs it. No token is signed here and no consent row is
 * inserted: SQL is READ-ONLY verification, plus constraint / trigger probes (each commented, each
 * expected to be refused by the database).
 *
 * Enumerated gated surfaces (docs/32): see GATED below. Each is asserted refused with 403
 * CONSENT_PENDING while consent is pending, then open once verified.
 *
 * Run (ports of the V-W13-4 run; peers via env):
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3291 TEST_BASE_URL=http://localhost:3292 BOOKING_URL=http://localhost:3293 \
 *     AI_CONTENT_URL=http://localhost:3294 \
 *     bun run apps/user-provider-service/test/verified-consent.e2e.ts
 * (auth-service started with LOGIN_RATE_LIMIT_MAX=1000, ai-content with REPORT_OCR_PROVIDER=fake and
 * REPORT_READER_POLL_MS=300, peers wired with AUTH_SERVICE_URL / USER_PROVIDER_SERVICE_URL /
 * AI_CONTENT_SERVICE_URL / BOOKING_SERVICE_URL.)
 */
import crypto from 'node:crypto';
import {
  http,
  AI,
  AUTH,
  type Json,
  RUN,
  type Res,
  UP,
  addTeamMember,
  check,
  createProfile,
  db,
  deactivateProfile,
  finish,
  hmac,
  loginSuperAdmin,
  makeAdmin,
  makeProvider,
  malformedJson,
  register,
  requireServices,
  rowDiff,
  section,
  core as sql,
  waitFor,
  withPermissions,
} from '../../../testing/real-api.js';
import {
  declareReport,
  pdf,
  putBytes,
  waitReport,
} from '../../ai-content-service/test/support/real-reports.js';

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
  ['ai-content', AI],
]);

const MAILPIT = process.env.TEST_MAILPIT_URL ?? 'http://localhost:8026';
const LINK_BASE = process.env.CONSENT_LINK_BASE_URL ?? 'http://localhost:5173/consent';
const DAY = 86_400_000;
const NOTE_BASE = process.env.CONSENT_PUBLIC_RATE_MAX ?? '20';
let r: Res;

// ── helpers ────────────────────────────────────────────────────────────────────────────────────
const randIp = () =>
  `10.${crypto.randomInt(1, 250)}.${crypto.randomInt(1, 250)}.${crypto.randomInt(1, 250)}`;
/** An anonymous client: no login, its own address (the public limiter keys on it). */
const anon = (method: string, path: string, body?: unknown, ip: string = randIp()) =>
  http(method, path, null, body, UP, { 'X-Forwarded-For': ip });
const GET_INFO = (token: string, ip?: string) =>
  anon('GET', `/consent/verify?token=${encodeURIComponent(token)}`, undefined, ip);
const AGREE = (token: string, ip?: string) =>
  anon('POST', `/consent/verify?token=${encodeURIComponent(token)}`, undefined, ip);
const DECLINE = (token: string, ip?: string) =>
  anon('POST', `/consent/decline?token=${encodeURIComponent(token)}`, undefined, ip);
const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);

interface Mail {
  id: string;
  subject: string;
  text: string;
  at: string;
}
/** Every message to `addr` in Mailpit, oldest first, with its text. */
async function mails(addr: string): Promise<Mail[]> {
  const list = (await (
    await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${addr}"`)}`)
  ).json()) as Json;
  const out: Mail[] = [];
  for (const m of list.messages ?? []) {
    const full = (await (await fetch(`${MAILPIT}/api/v1/message/${m.ID}`)).json()) as Json;
    out.push({ id: m.ID, subject: full.Subject, text: full.Text ?? '', at: m.Created });
  }
  return out.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
}
async function waitMails(addr: string, n: number): Promise<Mail[]> {
  return waitFor(
    () => mails(addr),
    (m) => m.length >= n,
    10_000,
  );
}
const tokenIn = (m: Mail): string => {
  const hit = /[?&]token=([A-Za-z0-9_%.\-]+)/.exec(m.text);
  return hit ? decodeURIComponent(hit[1] as string) : '';
};
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

const row = async (id: string): Promise<Json> =>
  (await sql`SELECT * FROM consent_verification WHERE id = ${id}::uuid`)[0] as Json;
const rowsFor = async (profileId: string): Promise<Json[]> =>
  (await sql`SELECT * FROM consent_verification WHERE profile_id = ${profileId}::uuid ORDER BY created_at, id`) as Json[];
const audits = async (verificationId: string): Promise<Json[]> =>
  (await sql`SELECT * FROM consent_verification_audit WHERE verification_id = ${verificationId}::uuid ORDER BY created_at, id`) as Json[];
const logs = async (profileId: string): Promise<Json[]> =>
  (await sql`SELECT * FROM notification_log WHERE profile_id = ${profileId}::uuid AND metadata->>'kind' LIKE 'consent_%' ORDER BY created_at, id`) as Json[];

const code = (res: Res) => res.body?.error?.code;
const blocked = (res: Res) => res.status === 403 && code(res) === 'CONSENT_PENDING';
const notBlocked = (res: Res) => !(res.status === 403 && code(res) === 'CONSENT_PENDING');

const SAFE_ADULT_DOB = '1950-03-04';
const uniqueName = (label: string) => `${label}${RUN.replace(/[^a-z]/g, 'x')}`;
const mailOf = (label: string) => `${label}-${RUN}@consent.test`;

// ── setup ──────────────────────────────────────────────────────────────────────────────────────
section('setup through real routes');
const sup = await loginSuperAdmin();
const owner = await register('owner', 'vc');
const other = await register('other', 'vc'); // a second account: the cross-tenant caller
const admin = await makeAdmin('admin', 'vc');
const lead = await makeProvider('lead', 'vc', { superToken: sup });
const limited = await register('limited', 'vc');
const limitedToken = await withPermissions(sup, limited, ['profiles:read'], 'vc');
check(
  'fixture: accounts, admin, provider and a limited account exist',
  !!owner.token && !!lead.token,
);

const mkAdult = async (label: string, extra: Json = {}) => {
  const email = mailOf(label);
  const firstName = uniqueName(label);
  const p = await createProfile(owner.token, {
    relation: 'father',
    firstName,
    lastName: 'Consentfile',
    email,
    dateOfBirth: SAFE_ADULT_DOB,
    ...extra,
  });
  return { id: p.id, email, firstName };
};

const MAIN = await mkAdult('main'); // the full journey: pending, gated surfaces, verify, revoke
const seat = await addTeamMember(MAIN.id, lead, 'lead', admin.token, owner.token);
check(
  'fixture: the lead is proposed by an admin and confirmed by the owner (owner path is open)',
  !!seat,
);

const CTRL = await mkAdult('ctrl'); // a control: never requested, lead sits on it, must stay open
await addTeamMember(CTRL.id, lead, 'lead', admin.token, owner.token);

// ── 1. negatives on the owner routes ───────────────────────────────────────────────────────────
section('1. request: negatives (no side effects)');
const baseline = async () =>
  (
    await sql`SELECT (SELECT count(*) FROM consent_verification)::int AS v, (SELECT count(*) FROM consent_verification_audit)::int AS a, (SELECT count(*) FROM notification_log)::int AS n`
  )[0] as Json;
const before = await baseline();
const reqUrl = (pid: string) => `/profiles/${pid}/consent-verification`;

r = await http('POST', reqUrl(MAIN.id), null, {});
check('no token -> 401', r.status === 401, r.body);
r = await http('POST', reqUrl(MAIN.id), lead.token, {});
check('a provider token (no consent:grant, not the owner) -> 403', r.status === 403, r.body);
r = await http('POST', reqUrl(MAIN.id), limitedToken, {});
check('a token without consent:grant -> 403', r.status === 403, r.body);
r = await http('POST', reqUrl(MAIN.id), other.token, {});
check('another account (cross-tenant) -> 404, same as unknown', r.status === 404, r.body);
const crossBody = r.body;
r = await http('POST', reqUrl(crypto.randomUUID()), owner.token, {});
check(
  'unknown profile -> 404 identical to cross-tenant',
  r.status === 404 &&
    Bun.deepEquals(
      {
        ...r.body,
        meta: undefined,
        error: { ...r.body?.error, message: undefined, details: undefined },
      },
      {
        ...crossBody,
        meta: undefined,
        error: { ...crossBody?.error, message: undefined, details: undefined },
      },
    ),
  r.body,
);
r = await http('POST', reqUrl('not-a-uuid'), owner.token, {});
check('malformed profile id -> 400', r.status === 400, r.body);
r = await malformedJson('POST', reqUrl(MAIN.id), owner.token);
check('malformed JSON -> 400', r.status === 400, r.body);
r = await http('POST', reqUrl(MAIN.id), owner.token, { email: 'not-an-email' });
check('invalid email -> 400', r.status === 400, r.body);
r = await http('POST', reqUrl(MAIN.id), owner.token, { email: 'a@b.test', extra: 1 });
check('unknown field -> 400 (strict body)', r.status === 400, r.body);
r = await http('GET', reqUrl(MAIN.id), null);
check('GET without token -> 401', r.status === 401, r.body);
r = await http('GET', reqUrl(MAIN.id), other.token);
check('GET by another account -> 404', r.status === 404, r.body);
r = await http('POST', `${reqUrl(MAIN.id)}/resend`, other.token);
check('resend by another account -> 404', r.status === 404, r.body);
r = await http('POST', `${reqUrl(MAIN.id)}/resend`, null);
check('resend without token -> 401', r.status === 401, r.body);

const selfId = (await http('GET', '/profiles', owner.token)).body.data.find(
  (p: Json) => p.is_self,
).id;
r = await http('POST', reqUrl(selfId), owner.token, {});
check(
  'the account holder’s own (self) profile -> 422 CONSENT_NOT_APPLICABLE',
  r.status === 422 && code(r) === 'CONSENT_NOT_APPLICABLE',
  r.body,
);
const NOEMAIL = await createProfile(owner.token, {
  relation: 'father',
  firstName: uniqueName('noemail'),
  dateOfBirth: SAFE_ADULT_DOB,
});
r = await http('POST', reqUrl(NOEMAIL.id), owner.token, {});
check(
  'an adult with no address on the profile and none given -> 422 RECIPIENT_EMAIL_REQUIRED',
  r.status === 422 && code(r) === 'RECIPIENT_EMAIL_REQUIRED',
  r.body,
);
r = await http('POST', reqUrl(NOEMAIL.id), owner.token, { email: owner.email });
check(
  'an adult asked at the account holder’s OWN address -> 422 RECIPIENT_IS_REQUESTER (cannot verify themselves)',
  r.status === 422 && code(r) === 'RECIPIENT_IS_REQUESTER',
  r.body,
);
const GONE = await mkAdult('gone');
await deactivateProfile(owner.token, GONE.id);
r = await http('POST', reqUrl(GONE.id), owner.token, {});
check('a deactivated profile -> 404', r.status === 404, r.body);
const after = await baseline();
check(
  'none of those negatives wrote a request, audit or notification row',
  Bun.deepEquals(before, after),
  { before, after },
);

// ── 2. the request (adult, subject answers) ────────────────────────────────────────────────────
section('2. request: an adult dependent is asked at their own address');
r = await http('POST', reqUrl(MAIN.id), owner.token, {});
check('201 with the request', r.status === 201 && r.body?.data?.status === 'pending', r.body);
const V = r.body.data;
const vr = await row(V.id);
check(
  'respondent subject, adult, IN-DPDP / 18 written on the row',
  vr.respondent === 'subject' &&
    vr.age_band === 'adult' &&
    vr.jurisdiction === 'IN-DPDP' &&
    vr.threshold_age === 18,
  vr,
);
check(
  'DB: recipient is the profile address, status pending, counters zero',
  vr.recipient_email === MAIN.email &&
    vr.status === 'pending' &&
    vr.reminders_sent === 0 &&
    vr.resend_count === 0 &&
    vr.resent_at === null,
  vr,
);
check(
  'DB: requester is the owner’s users row and the profile is MAIN',
  vr.profile_id === MAIN.id &&
    vr.requester_user_id ===
      (await sql`SELECT id FROM users WHERE auth_id = ${owner.credentialId}::uuid`)[0]?.id,
  vr,
);
check(
  'DB: scope is the four caregiver consent types',
  Bun.deepEquals(vr.scope, ['care_coordination', 'health_data', 'ai_analysis', 'notifications']),
  vr.scope,
);
const [{ days }] =
  await sql`SELECT EXTRACT(EPOCH FROM (expires_at - created_at))/86400 AS days FROM consent_verification WHERE id = ${V.id}::uuid`;
check('DB: expires 14 days after it was made', Number(days) === 14, days);
check(
  'DB: the token is stored only as a 64-hex hash; no revoke hash while pending',
  /^[0-9a-f]{64}$/.test(vr.token_hash) && vr.revoke_token_hash === null,
  vr.token_hash,
);
check(
  'response: every shown field equals the row',
  [
    'id',
    'profile_id',
    'status',
    'respondent',
    'jurisdiction',
    'threshold_age',
    'age_band',
    'reminders_sent',
  ].every((k) => V[k] === vr[k]) &&
    Bun.deepEquals(V.scope, vr.scope) &&
    iso(V.expires_at) === iso(vr.expires_at) &&
    iso(V.created_at) === iso(vr.created_at) &&
    V.resent_at === null &&
    V.verified_at === null &&
    V.declined_at === null &&
    V.revoked_at === null &&
    V.expired_at === null,
  { V, vr },
);
check(
  'response: masked address, resend available, delivered, and no token or hash anywhere',
  V.recipient_email_masked === `${MAIN.email.slice(0, 2)}***@${MAIN.email.split('@')[1]}` &&
    V.resend_available === true &&
    V.email_delivered === true &&
    !JSON.stringify(r.body).includes(vr.token_hash) &&
    !JSON.stringify(r.body).includes(MAIN.email) &&
    !('token' in V) &&
    !('token_hash' in V),
  V,
);

const aud = await audits(V.id);
check(
  'audit: one `requested` row by the requester with the rule written in',
  aud.length === 1 &&
    aud[0].action === 'requested' &&
    aud[0].actor_kind === 'requester' &&
    aud[0].actor_user_id === vr.requester_user_id &&
    aud[0].metadata?.jurisdiction === 'IN-DPDP' &&
    aud[0].metadata?.threshold_age === 18 &&
    aud[0].metadata?.respondent === 'subject',
  aud,
);

const mail1 = (await waitMails(MAIN.email, 1))[0] as Mail;
check(
  'Mailpit: the real email reached the subject’s address and names who asked',
  !!mail1 && mail1.subject.includes(owner.label) && mail1.subject.includes('PROPOSED'),
  mail1?.subject,
);
const TOKEN1 = tokenIn(mail1);
check(
  'Mailpit: the email carries a working link of the configured base',
  mail1.text.includes(`${LINK_BASE}?token=`) && TOKEN1.split('.').length === 4,
  mail1.text.slice(0, 400),
);
check(
  'the email names the person who asked and the scope, and carries no health data',
  mail1.text.includes(owner.label) &&
    mail1.text.includes('PROPOSED') &&
    !/diagnos|report|stage|blood/i.test(mail1.text),
  mail1.text,
);
check(
  'DB: token_hash is exactly sha256 of the token from the email',
  sha(TOKEN1) === vr.token_hash,
);
const nl = await logs(MAIN.id);
check(
  'notification_log: one consent_request row, sent, link redacted, audience respondent',
  nl.length === 1 &&
    nl[0].status === 'sent' &&
    nl[0].channel === 'email' &&
    nl[0].metadata?.kind === 'consent_request' &&
    nl[0].metadata?.verification_id === V.id &&
    nl[0].body.includes('not stored in this log') &&
    !nl[0].body.includes(TOKEN1) &&
    nl[0].target_id === null,
  nl,
);

section('2b. the token is in no table (scan of every row of the core database)');
async function tokenLeaks(tokens: string[]) {
  const tables = (
    await sql`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`
  ).map((t: Json) => t.table_name as string);
  const hits: string[] = [];
  for (const t of tables) {
    for (const tok of tokens) {
      const n = await sql.unsafe(`SELECT count(*)::int AS n FROM "${t}" x WHERE x::text LIKE $1`, [
        `%${tok}%`,
      ]); // READ-ONLY scan
      if ((n[0] as Json).n > 0) hits.push(`${t}:${tok.slice(0, 8)}`);
    }
  }
  return { tables: tables.length, hits };
}
let leak = await tokenLeaks([TOKEN1, TOKEN1.split('.')[2] as string]);
check(
  `token (and its nonce) absent from all ${leak.tables} tables`,
  leak.hits.length === 0,
  leak.hits,
);
check(
  'only the hash is present: exactly one consent_verification row holds sha256(token)',
  (
    await sql`SELECT count(*)::int AS n FROM consent_verification WHERE token_hash = ${sha(TOKEN1)}`
  )[0]?.n === 1,
);

section('2c. one open request per profile, and the database says so');
r = await http('POST', reqUrl(MAIN.id), owner.token, {});
check(
  'a second request while one is pending -> 409 CONSENT_REQUEST_PENDING',
  r.status === 409 && code(r) === 'CONSENT_REQUEST_PENDING',
  r.body,
);
check(
  '  and wrote nothing',
  (await rowsFor(MAIN.id)).length === 1 && (await audits(V.id)).length === 1,
);
// constraint probes (direct SQL, expected to be refused by the database itself)
const probe = async (label: string, text: string, params: unknown[]) => {
  try {
    await sql.unsafe(text, params as never[]);
    check(`DB refuses: ${label}`, false, 'insert succeeded');
  } catch (e) {
    check(
      `DB refuses: ${label}`,
      /violates|append-only/.test(String((e as Error).message)),
      (e as Error).message,
    );
  }
};
const probeCols =
  'profile_id, requester_user_id, respondent, recipient_email, jurisdiction, threshold_age, age_band, scope, token_hash, expires_at';
await probe(
  'a second pending row for the same profile (partial unique index)',
  `INSERT INTO consent_verification (${probeCols}) VALUES ($1, $2, 'subject', 'x@y.test', 'IN-DPDP', 18, 'adult', '[]', 'h-probe-1', now())`,
  [MAIN.id, vr.requester_user_id],
);
await probe(
  'status verified without verified_at (status coherence CHECK)',
  `INSERT INTO consent_verification (${probeCols}, status) VALUES ($1, $2, 'subject', 'x@y.test', 'IN-DPDP', 18, 'adult', '[]', 'h-probe-2', now(), 'verified')`,
  [crypto.randomUUID(), vr.requester_user_id],
);
await probe(
  'a status outside the set (CHECK)',
  `INSERT INTO consent_verification (${probeCols}, status) VALUES ($1, $2, 'subject', 'x@y.test', 'IN-DPDP', 18, 'adult', '[]', 'h-probe-3', now(), 'maybe')`,
  [crypto.randomUUID(), vr.requester_user_id],
);
await probe(
  'a respondent outside the set (CHECK)',
  `INSERT INTO consent_verification (${probeCols.replace('respondent', 'respondent')}) VALUES ($1, $2, 'nobody', 'x@y.test', 'IN-DPDP', 18, 'adult', '[]', 'h-probe-4', now())`,
  [crypto.randomUUID(), vr.requester_user_id],
);
await probe(
  'a second re-send (resend_count CHECK)',
  'UPDATE consent_verification SET resend_count = 2 WHERE id = $1',
  [V.id],
);
await probe(
  'the same token hash twice (unique index)',
  `INSERT INTO consent_verification (${probeCols}) VALUES ($1, $2, 'subject', 'x@y.test', 'IN-DPDP', 18, 'adult', '[]', $3, now())`,
  [crypto.randomUUID(), vr.requester_user_id, vr.token_hash],
);
await probe(
  'editing an audit row (append-only trigger)',
  `UPDATE consent_verification_audit SET action = 'verified' WHERE verification_id = $1`,
  [V.id],
);
await probe(
  'deleting an audit row (append-only trigger)',
  'DELETE FROM consent_verification_audit WHERE verification_id = $1',
  [V.id],
);
await probe(
  'an audit actor of kind requester with no user (CHECK)',
  `INSERT INTO consent_verification_audit (verification_id, profile_id, action, actor_kind) VALUES ($1, $2, 'requested', 'requester')`,
  [V.id, MAIN.id],
);
check(
  '  none of the probes changed the request',
  (await row(V.id)).status === 'pending' && (await rowsFor(MAIN.id)).length === 1,
);

// ── 3. the owner’s read ─────────────────────────────────────────────────────────────────────────
section('3. owner read: labelled, never a token or full address');
r = await http('GET', reqUrl(MAIN.id), owner.token);
check(
  'GET: pending, blocks true, current + history of one',
  r.status === 200 &&
    r.body.data.consent_status === 'pending' &&
    r.body.data.blocks_ai_and_providers === true &&
    r.body.data.current?.id === V.id &&
    r.body.data.history.length === 1,
  r.body,
);
check(
  'GET: no token, hash or full address in the body',
  !r.text.includes(vr.token_hash) && !r.text.includes(MAIN.email) && !r.text.includes(TOKEN1),
);
r = await http('GET', reqUrl(CTRL.id), owner.token);
check(
  'control profile (never requested, owner confirmed the lead = self-attested consent): self_attested, blocks false, current null',
  r.status === 200 &&
    r.body.data.consent_status === 'self_attested' &&
    r.body.data.blocks_ai_and_providers === false &&
    r.body.data.current === null,
  r.body,
);
r = await http('GET', reqUrl(selfId), owner.token);
check('self profile: not_required', r.body?.data?.consent_status === 'not_required', r.body);

// ── 4. PENDING: owner surfaces open and labelled, every provider surface and AI route refused ──
section('4. pending: the owner’s own surfaces stay open and labelled');
r = await http('GET', `/profiles/${MAIN.id}`, owner.token);
check(
  'GET /profiles/:id -> 200, consent_status pending',
  r.status === 200 && r.body.data.consent_status === 'pending',
  r.body,
);
r = await http('GET', '/profiles', owner.token);
check(
  'GET /profiles -> every profile carries consent_status (MAIN pending, CTRL self_attested, NOEMAIL not_requested, self not_required)',
  r.status === 200 &&
    r.body.data.find((p: Json) => p.id === MAIN.id)?.consent_status === 'pending' &&
    r.body.data.find((p: Json) => p.id === CTRL.id)?.consent_status === 'self_attested' &&
    r.body.data.find((p: Json) => p.id === NOEMAIL.id)?.consent_status === 'not_requested' &&
    r.body.data.find((p: Json) => p.is_self)?.consent_status === 'not_required',
  r.body,
);
r = await http('POST', `/profiles/${MAIN.id}/activate`, owner.token);
check(
  'activate -> 200 with the label',
  r.status === 200 && r.body.data.profile.consent_status === 'pending',
  r.body,
);
r = await http('GET', `/profiles/${MAIN.id}/dashboard`, owner.token);
check(
  'dashboard (owner) -> 200, consent section says pending and verified:false',
  (r.status === 200 && r.body.data.consent?.value?.consent_status === 'pending') ||
    r.body.data?.consent?.consent_status === 'pending',
  r.body?.data?.consent,
);
check(
  '  verified is false',
  (r.body.data.consent?.value?.verified ?? r.body.data.consent?.verified) === false,
  r.body?.data?.consent,
);
r = await http('GET', `/profiles/${MAIN.id}/health-map`, owner.token);
check(
  'health map (owner view) -> 200, view owner, consent_status pending',
  r.status === 200 && r.body.data.view === 'owner' && r.body.data.consent_status === 'pending',
  { s: r.status, v: r.body?.data?.view, c: r.body?.data?.consent_status },
);
r = await http('GET', `/profiles/${MAIN.id}/care-team`, owner.token);
check('care team list (owner) -> 200', r.status === 200, r.body);
r = await http('GET', `/profiles/${MAIN.id}/rro-state`, owner.token);
check('rro-state (owner) -> 200', r.status === 200, r.body);
r = await http('GET', `/profiles/${MAIN.id}/benchmarks`, owner.token, undefined, AI);
check(
  'own benchmarks (ai-content) -> 200, labelled consent_status pending',
  r.status === 200 && r.body.data.consent_status === 'pending',
  r.body,
);
r = await http('GET', `/profiles/${MAIN.id}/readings`, owner.token, undefined, AI);
check('own readings (ai-content) -> 200 (the owner records and reads)', r.status === 200, r.body);
r = await http('GET', `/profiles/${MAIN.id}/reports`, owner.token, undefined, AI);
check('own reports timeline -> 200', r.status === 200, r.body);
const bytes = await pdf(['Consent suite sample page. Nothing clinical here.']);
const declared = await declareReport(AI, owner.token, MAIN.id, bytes, 'application/pdf');
check(
  'the owner can still declare a report while consent is pending (uploads are allowed)',
  declared.status === 201,
  declared.body,
);
await putBytes(declared, bytes);
r = await http('POST', `/reports/${declared.id}/complete`, owner.token, undefined, AI);
check('  and complete it', r.status === 200 || r.status === 202, r.body);
const rep = await waitReport(AI, owner.token, declared.id);
check(
  '  the reader settles it',
  rep?.processing_status === 'read' || rep?.processing_status === 'failed',
  rep?.processing_status,
);
r = await http('POST', `/profiles/${MAIN.id}/consent`, owner.token, {
  consentType: 'notifications',
  status: 'granted',
});
check(
  'the existing self-attested consent route still works while pending (unchanged)',
  r.status === 201,
  r.body,
);
r = await http('GET', `/profiles/${MAIN.id}/notifications`, owner.token);
check(
  'owner notifications: the consent email appears with its link redacted',
  r.status === 200 &&
    r.body.data.some(
      (n: Json) =>
        n.metadata?.kind === 'consent_request' && String(n.body).includes('not stored in this log'),
    ) &&
    !r.text.includes(TOKEN1),
  r.body,
);

section(
  '4b. pending: EVERY provider surface is refused 403 CONSENT_PENDING (lead with an active seat)',
);
const L = lead.token;
const tr = (p: string) => http('GET', p, L);
interface Surface {
  name: string;
  call: () => Promise<Res>;
  openStatus?: number[];
}
const GATED: Surface[] = [
  { name: 'GET /profiles/:id/case (case detail)', call: () => tr(`/profiles/${MAIN.id}/case`) },
  {
    name: 'GET /profiles/:id/health-map (care team view)',
    call: () => tr(`/profiles/${MAIN.id}/health-map`),
  },
  { name: 'GET /profiles/:id/red-flags', call: () => tr(`/profiles/${MAIN.id}/red-flags`) },
  { name: 'GET /profiles/:id/care-plans', call: () => tr(`/profiles/${MAIN.id}/care-plans`) },
  {
    name: 'POST /profiles/:id/care-plans (draft a plan)',
    call: () =>
      http('POST', `/profiles/${MAIN.id}/care-plans`, L, {
        title: 'Plan',
        summary: 'Food and movement.',
        items: [
          {
            item_key: 'morning_walk',
            label: 'Morning walk',
            category: 'movement',
            frequency: 'daily',
            target_count: 1,
          },
        ],
      }),
  },
  {
    name: 'GET /profiles/:id/care-plan/tasks',
    call: () => tr(`/profiles/${MAIN.id}/care-plan/tasks`),
  },
  {
    name: 'GET /profiles/:id/clinician-notes',
    call: () => tr(`/profiles/${MAIN.id}/clinician-notes`),
  },
  { name: 'GET /profiles/:id/check-ins', call: () => tr(`/profiles/${MAIN.id}/check-ins`) },
  { name: 'GET /profiles/:id/adherence', call: () => tr(`/profiles/${MAIN.id}/adherence`) },
  { name: 'GET /profiles/:id/outcomes', call: () => tr(`/profiles/${MAIN.id}/outcomes`) },
  {
    name: 'GET /profiles/:id/outcome-review',
    call: () => tr(`/profiles/${MAIN.id}/outcome-review`),
  },
  { name: 'GET /profiles/:id/reassessments', call: () => tr(`/profiles/${MAIN.id}/reassessments`) },
  {
    name: 'GET /profiles/:id/rro-state/transition-review',
    call: () => tr(`/profiles/${MAIN.id}/rro-state/transition-review`),
  },
  {
    name: 'POST /profiles/:id/rro-state/confirm (lead decision)',
    call: () =>
      http('POST', `/profiles/${MAIN.id}/rro-state/confirm`, L, {
        state: 'reverse',
        reason: 'Consent suite probe',
      }),
  },
  {
    name: 'GET /profiles/:id/care-team (as a member)',
    call: () => tr(`/profiles/${MAIN.id}/care-team`),
  },
  {
    name: 'ai-content GET /profiles/:id/reports (timeline)',
    call: () => http('GET', `/profiles/${MAIN.id}/reports`, L, undefined, AI),
  },
  {
    name: 'ai-content GET /profiles/:id/benchmarks',
    call: () => http('GET', `/profiles/${MAIN.id}/benchmarks`, L, undefined, AI),
  },
  {
    name: 'ai-content GET /profiles/:id/readings',
    call: () => http('GET', `/profiles/${MAIN.id}/readings`, L, undefined, AI),
  },
  {
    name: 'ai-content POST /profiles/:id/rro/domain-classification (as the lead)',
    call: () => http('POST', `/profiles/${MAIN.id}/rro/domain-classification`, L, undefined, AI),
  },
  {
    name: 'ai-content POST /profiles/:id/care-plan/draft',
    call: () => http('POST', `/profiles/${MAIN.id}/care-plan/draft`, L, undefined, AI),
  },
  {
    name: 'ai-content POST /profiles/:id/outcome-review/narrative',
    call: () => http('POST', `/profiles/${MAIN.id}/outcome-review/narrative`, L, undefined, AI),
  },
  {
    name: 'ai-content GET /profiles/:id/outcome-review/narratives',
    call: () => http('GET', `/profiles/${MAIN.id}/outcome-review/narratives`, L, undefined, AI),
  },
  {
    name: 'ai-content GET /reports/:id (provider reads a report)',
    call: () => http('GET', `/reports/${declared.id}`, L, undefined, AI),
  },
  {
    name: 'ai-content GET /reports/:id/sections',
    call: () => http('GET', `/reports/${declared.id}/sections`, L, undefined, AI),
  },
  {
    name: 'admin (no seat) GET /profiles/:id/case',
    call: () => http('GET', `/profiles/${MAIN.id}/case`, admin.token),
  },
  {
    name: 'HMAC GET /internal/profiles/:id/care-plan/draft-state',
    call: () =>
      hmac('GET', `/internal/profiles/${MAIN.id}/care-plan/draft-state`, undefined, {
        service: 'ai-content-service',
      }),
  },
  {
    name: 'HMAC GET /internal/profiles/:id/care-plan/active',
    call: () =>
      hmac('GET', `/internal/profiles/${MAIN.id}/care-plan/active`, undefined, {
        service: 'ai-content-service',
      }),
  },
  {
    name: 'HMAC POST /internal/ai/classify (ai-content, trusted caller)',
    call: () =>
      hmac(
        'POST',
        '/internal/ai/classify',
        { profileId: MAIN.id },
        { service: 'user-provider-service' },
        AI,
      ),
  },
  {
    name: 'HMAC POST /internal/ai/summary (ai-content, trusted caller)',
    call: () =>
      hmac(
        'POST',
        '/internal/ai/summary',
        { profileId: MAIN.id },
        { service: 'user-provider-service' },
        AI,
      ),
  },
];
const pendingResults: Record<string, Res> = {};
for (const s of GATED) {
  const res = await s.call();
  pendingResults[s.name] = res;
  check(`REFUSED while pending: ${s.name}`, blocked(res), { status: res.status, body: res.body });
}
section('4c. pending: the owner’s AI routes and the sections route are refused too');
r = await http(
  'POST',
  `/profiles/${MAIN.id}/rro/domain-classification`,
  owner.token,
  undefined,
  AI,
);
check(
  'REFUSED while pending: ai-content POST /profiles/:id/rro/domain-classification (as the owner)',
  blocked(r),
  r.body,
);
check(
  '  the refusal wrote no classification',
  (
    await db(
      'AI_CONTENT_DATABASE_URL',
    )`SELECT count(*)::int AS n FROM rro_classifications WHERE profile_id = ${MAIN.id}`
  )[0]?.n === 0,
);
if (rep?.processing_status === 'read') {
  r = await http('POST', `/reports/${declared.id}/sections/generate`, owner.token, undefined, AI);
  check(
    'REFUSED while pending: ai-content POST /reports/:id/sections (written narrative of the readings)',
    blocked(r),
    r.body,
  );
}
r = await hmac('GET', `/internal/profiles/${MAIN.id}/consent-gate`, undefined, {
  service: 'ai-content-service',
});
check(
  'HMAC consent-gate: pending blocks',
  r.status === 200 && r.body.data.blocks === true && r.body.data.consentStatus === 'pending',
  r.body,
);
r = await hmac(
  'GET',
  `/internal/profiles/${MAIN.id}/provider-access?providerId=${lead.credentialId}`,
  undefined,
  { service: 'ai-content-service' },
);
check(
  'HMAC provider-access: the lead would have access, held back by consent (hasAccess false, consentPending true)',
  r.status === 200 && r.body.data.hasAccess === false && r.body.data.consentPending === true,
  r.body,
);
r = await hmac(
  'GET',
  `/internal/profiles/${CTRL.id}/provider-access?providerId=${lead.credentialId}`,
  undefined,
  { service: 'ai-content-service' },
);
check(
  '  the control profile: access exactly as before (hasAccess true, no consentPending key)',
  r.body?.data?.hasAccess === true && !('consentPending' in r.body.data),
  r.body,
);
r = await hmac('GET', `/internal/profiles/${MAIN.id}/consent-gate`, undefined, {
  omitHeaders: true,
});
check('consent-gate without a signature -> 401', r.status === 401, r.body);
r = await hmac('GET', `/internal/profiles/${crypto.randomUUID()}/consent-gate`, undefined, {
  service: 'ai-content-service',
});
check('consent-gate for an unknown profile -> 404', r.status === 404, r.body);

section('4d. pending: the provider queue still LISTS the profile, flagged, with no clinical data');
r = await http('GET', '/care-team/my-patients', L);
const qMain = r.body?.data?.find((x: Json) => x.profile_id === MAIN.id);
const qCtrl = r.body?.data?.find((x: Json) => x.profile_id === CTRL.id);
check(
  'queue: both profiles listed (the provider still knows who is on the list)',
  r.status === 200 && !!qMain && !!qCtrl,
  r.body?.meta,
);
check(
  'queue: MAIN is flagged consent_pending with status pending',
  qMain?.consent_pending === true && qMain?.consent_status === 'pending',
  qMain,
);
check(
  'queue: MAIN carries no clinical data (no stage, no goal, no flags, no plan, no review, no classification)',
  qMain?.rro_state === null &&
    qMain?.stage === null &&
    qMain?.review_required === false &&
    qMain?.red_flags?.open_count === 0 &&
    qMain?.red_flags?.acute === false &&
    qMain?.plan?.status === 'none' &&
    qMain?.last_classification_at === null &&
    qMain?.profile?.gender === null &&
    qMain?.check_in?.last_check_in_date === null,
  qMain,
);
check(
  'queue: the control row is unflagged and complete (stage present)',
  qCtrl?.consent_pending === false &&
    qCtrl?.consent_status === 'self_attested' &&
    qCtrl?.rro_state?.current_state === 'intake',
  qCtrl,
);
r = await http('GET', '/providers/me/reports/adherence', L);
check(
  'provider adherence report excludes the blocked profile and keeps the control',
  r.status === 200 &&
    !r.body.data.profiles.some((p: Json) => p.profile_id === MAIN.id) &&
    r.body.data.profiles.some((p: Json) => p.profile_id === CTRL.id),
  r.body?.data?.profiles?.map((p: Json) => p.profile_id),
);
const trBlocked = await http('GET', '/providers/me/reports/transitions', L);
check(
  'provider transitions report counts only the unblocked caseload (profiles_in_scope 1)',
  trBlocked.status === 200 && trBlocked.body.data.profiles_in_scope === 1,
  trBlocked.body?.data?.profiles_in_scope,
);

// ── 5. the public link ──────────────────────────────────────────────────────────────────────────
section('5. public GET: what the link asks, with no health data (and without using the link up)');
r = await GET_INFO(TOKEN1);
check(
  'GET /consent/verify?token= -> 200 purpose answer, respondent subject',
  r.status === 200 && r.body.data.purpose === 'answer' && r.body.data.respondent === 'subject',
  r.body,
);
check(
  '  names the requester by first name only and lists what is consented to',
  r.body.data.requester_first_name === owner.label &&
    r.body.data.scope.length === 4 &&
    r.body.data.scope.every((s: Json) => s.label.includes('PROPOSED')),
  r.body.data,
);
check(
  '  contains NO profile name, last name, date of birth, address, id or health term',
  !r.text.includes(MAIN.firstName) &&
    !r.text.includes('Consentfile') &&
    !r.text.includes(SAFE_ADULT_DOB) &&
    !r.text.includes(MAIN.email) &&
    !r.text.includes(MAIN.id) &&
    !/diagnos|report|stage|blood|reverse|restore/i.test(r.text),
  r.text,
);
check(
  '  the keys are exactly the PHI-free set',
  Bun.deepEquals(
    Object.keys(r.body.data).sort(),
    [
      'confirm_label',
      'decline_label',
      'expires_at',
      'heading',
      'intro',
      'purpose',
      'requester_first_name',
      'respondent',
      'scope',
    ].sort(),
  ),
  Object.keys(r.body.data),
);
await GET_INFO(TOKEN1);
check(
  '  reading it twice used nothing up: still pending in the database',
  (await row(V.id)).status === 'pending',
);
r = await anon('POST', `/consent/verify?token=${encodeURIComponent(TOKEN1)}`, {
  token: 'ignored-because-query-wins',
});
const afterWrongBodyToken = r.status; // the query token wins; this agrees. Undo nothing: used below on purpose
check(
  '(the query token is the credential; a stray body token does not override it) -> agree succeeded',
  afterWrongBodyToken === 200,
  r.body,
);
// That consumed TOKEN1 as an agree. Reset the narrative: we verify here, the invalid-link matrix uses fresh requests below.
const afterAgree = await row(V.id);
check(
  'DB: verified, verified_at set, revoke hash set, the request token unchanged',
  afterAgree.status === 'verified' &&
    !!afterAgree.verified_at &&
    /^[0-9a-f]{64}$/.test(afterAgree.revoke_token_hash) &&
    afterAgree.token_hash === vr.token_hash,
  afterAgree,
);

section('5b. verified: single use, audit, acknowledgement email with a withdraw link');
r = await AGREE(TOKEN1);
check(
  'the used link agrees again -> 404 CONSENT_LINK_INVALID',
  r.status === 404 && code(r) === 'CONSENT_LINK_INVALID',
  r.body,
);
const invalidBody = r.body;
r = await DECLINE(TOKEN1);
check(
  'the used link declines -> same 404',
  r.status === 404 && code(r) === 'CONSENT_LINK_INVALID',
  r.body,
);
r = await GET_INFO(TOKEN1);
check(
  'the used link reads -> same 404',
  r.status === 404 && code(r) === 'CONSENT_LINK_INVALID',
  r.body,
);
check('  the status did not move', (await row(V.id)).status === 'verified');
const aud2 = await audits(V.id);
check(
  'audit: requested then verified (actor respondent, no user id), rule recorded',
  aud2.map((a) => a.action).join() === 'requested,verified' &&
    aud2[1].actor_kind === 'respondent' &&
    aud2[1].actor_user_id === null &&
    aud2[1].metadata?.jurisdiction === 'IN-DPDP' &&
    aud2[1].metadata?.threshold_age === 18,
  aud2,
);
const ack = (await waitMails(MAIN.email, 2))[1] as Mail;
const RTOKEN = tokenIn(ack);
check(
  'Mailpit: the acknowledgement email carries a withdraw link (an `r` token)',
  !!ack && RTOKEN.startsWith('r.'),
  ack?.text,
);
check(
  'DB: revoke_token_hash is exactly sha256 of the withdraw token',
  sha(RTOKEN) === afterAgree.revoke_token_hash,
);
const nl2 = await logs(MAIN.id);
check(
  'notification_log: request then ack, both sent, neither holds a token',
  nl2.map((n) => n.metadata.kind).join() === 'consent_request,consent_ack' &&
    nl2.every((n) => n.status === 'sent' && !n.body.includes(RTOKEN) && !n.body.includes(TOKEN1)),
  nl2,
);
leak = await tokenLeaks([RTOKEN, RTOKEN.split('.')[2] as string]);
check(
  `withdraw token and nonce absent from all ${leak.tables} tables`,
  leak.hits.length === 0,
  leak.hits,
);

section('5c. verified: the same surfaces are now open');
for (const s of GATED) {
  const res = await s.call();
  const wasAdminOrNoSeat = s.name.startsWith('admin');
  // Open means "not refused for consent". The surface may still answer its own business status.
  check(`NOT refused for consent once verified: ${s.name}`, notBlocked(res), {
    status: res.status,
    body: res.body,
  });
  if (!wasAdminOrNoSeat && s.name.startsWith('GET /profiles/')) {
    check(`  and it answers 200: ${s.name}`, res.status === 200, {
      status: res.status,
      body: res.body,
    });
  }
}
r = await http('GET', '/care-team/my-patients', L);
const qMain2 = r.body?.data?.find((x: Json) => x.profile_id === MAIN.id);
check(
  'queue: the row is unflagged and complete again (verified, the stage is back)',
  qMain2?.consent_pending === false &&
    qMain2?.consent_status === 'verified' &&
    !!qMain2?.rro_state?.current_state &&
    qMain2?.stage === qMain2?.rro_state?.current_state,
  qMain2,
);
r = await http('GET', `/profiles/${MAIN.id}/case`, L);
check(
  'case detail: consent section says verified:true and consent_status verified',
  (r.body?.data?.consent?.value ?? r.body?.data?.consent)?.verified === true &&
    (r.body?.data?.consent?.value ?? r.body?.data?.consent)?.consent_status === 'verified',
  r.body?.data?.consent,
);
r = await http('GET', `/profiles/${MAIN.id}/dashboard`, owner.token);
check(
  'dashboard (owner): consent verified:true',
  (r.body?.data?.consent?.value ?? r.body?.data?.consent)?.verified === true,
  r.body?.data?.consent,
);
r = await hmac('GET', `/internal/profiles/${MAIN.id}/consent-gate`, undefined, {
  service: 'ai-content-service',
});
check(
  'HMAC consent-gate: verified does not block',
  r.body?.data?.blocks === false && r.body.data.consentStatus === 'verified',
  r.body,
);
r = await hmac(
  'GET',
  `/internal/profiles/${MAIN.id}/provider-access?providerId=${lead.credentialId}`,
  undefined,
  { service: 'ai-content-service' },
);
check(
  'HMAC provider-access: hasAccess true again',
  r.body?.data?.hasAccess === true && !('consentPending' in r.body.data),
  r.body,
);
r = await http('GET', '/providers/me/reports/transitions', L);
check(
  'provider transitions: profiles_in_scope is back to 2',
  r.body?.data?.profiles_in_scope === 2,
  r.body?.data?.profiles_in_scope,
);
r = await http(
  'POST',
  `/profiles/${MAIN.id}/rro/domain-classification`,
  owner.token,
  undefined,
  AI,
);
check('the AI classification runs for the owner once verified (200)', r.status === 200, r.body);
if (rep?.processing_status === 'read') {
  r = await http('POST', `/reports/${declared.id}/sections/generate`, owner.token, undefined, AI);
  check('sections generation is not refused for consent once verified', notBlocked(r), r.body);
}
r = await http('POST', reqUrl(MAIN.id), owner.token, {});
check(
  'a new request on a verified profile -> 409 CONSENT_ALREADY_VERIFIED',
  r.status === 409 && code(r) === 'CONSENT_ALREADY_VERIFIED',
  r.body,
);
r = await http('POST', `${reqUrl(MAIN.id)}/resend`, owner.token);
check(
  're-send on a verified profile -> 409 CONSENT_NOT_PENDING',
  r.status === 409 && code(r) === 'CONSENT_NOT_PENDING',
  r.body,
);

// ── 6. withdraw ─────────────────────────────────────────────────────────────────────────────────
section('6. withdraw through the link from the acknowledgement email');
r = await GET_INFO(RTOKEN);
check(
  'GET with the withdraw link -> purpose withdraw',
  r.status === 200 &&
    r.body.data.purpose === 'withdraw' &&
    r.body.data.expires_at === null &&
    r.body.data.decline_label === null,
  r.body,
);
r = await AGREE(RTOKEN);
check(
  'the withdraw link cannot agree -> 404 CONSENT_LINK_INVALID',
  r.status === 404 && code(r) === 'CONSENT_LINK_INVALID',
  r.body,
);
r = await DECLINE(RTOKEN);
check(
  'POST /consent/decline with the withdraw link -> 200 revoked',
  r.status === 200 && r.body.data.status === 'revoked',
  r.body,
);
const afterRevoke = await row(V.id);
check(
  'DB: revoked, revoked_at set, verified_at kept, nothing else cleared',
  afterRevoke.status === 'revoked' &&
    !!afterRevoke.revoked_at &&
    !!afterRevoke.verified_at &&
    afterRevoke.declined_at === null,
  afterRevoke,
);
check(
  'audit: ... then revoked (respondent)',
  (await audits(V.id)).map((a) => a.action).join() === 'requested,verified,revoked' &&
    (await audits(V.id))[2].actor_kind === 'respondent',
);
r = await DECLINE(RTOKEN);
check(
  'the withdraw link is single use -> 404',
  r.status === 404 && code(r) === 'CONSENT_LINK_INVALID',
  r.body,
);
for (const s of GATED.slice(0, 6)) {
  const res = await s.call();
  check(`REFUSED again after withdrawal: ${s.name}`, blocked(res), {
    status: res.status,
    body: res.body,
  });
}
r = await http('GET', reqUrl(MAIN.id), owner.token);
check(
  'owner read: revoked, blocks true',
  r.body?.data?.consent_status === 'revoked' &&
    r.body.data.blocks_ai_and_providers === true &&
    r.body.data.history.length === 1,
  r.body,
);
r = await http('POST', reqUrl(MAIN.id), owner.token, {});
check(
  'a new request after the person withdrew -> 409 CONSENT_REVOKED (the ask is over)',
  r.status === 409 && code(r) === 'CONSENT_REVOKED',
  r.body,
);
r = await hmac('GET', `/internal/profiles/${MAIN.id}/consent-gate`, undefined, {
  service: 'ai-content-service',
});
check(
  'HMAC consent-gate: revoked blocks',
  r.body?.data?.blocks === true && r.body.data.consentStatus === 'revoked',
  r.body,
);

// ── 7. decline ──────────────────────────────────────────────────────────────────────────────────
section('7. decline through the link');
const DEC = await mkAdult('decl');
await addTeamMember(DEC.id, lead, 'lead', admin.token, owner.token);
r = await http('POST', reqUrl(DEC.id), owner.token, {});
check('request made', r.status === 201, r.body);
const DID = r.body.data.id;
const dtoken = tokenIn((await waitMails(DEC.email, 1))[0] as Mail);
r = await DECLINE(dtoken);
check(
  'POST /consent/decline -> 200 declined',
  r.status === 200 && r.body.data.status === 'declined',
  r.body,
);
const drow = await row(DID);
check(
  'DB: declined, declined_at set, nothing else',
  drow.status === 'declined' &&
    !!drow.declined_at &&
    drow.verified_at === null &&
    drow.revoked_at === null &&
    drow.revoke_token_hash === null,
  drow,
);
check(
  'audit: requested, declined (respondent)',
  (await audits(DID)).map((a) => a.action).join() === 'requested,declined',
);
r = await AGREE(dtoken);
check(
  'the declined link cannot then agree -> 404',
  r.status === 404 && code(r) === 'CONSENT_LINK_INVALID',
  r.body,
);
r = await http('GET', `/profiles/${DEC.id}/case`, L);
check(
  'the lead is refused for a declined profile (403 CONSENT_PENDING, the provider is not told which)',
  blocked(r),
  r.body,
);
r = await http('POST', reqUrl(DEC.id), owner.token, {});
check(
  'a new request after a decline -> 409 CONSENT_DECLINED',
  r.status === 409 && code(r) === 'CONSENT_DECLINED',
  r.body,
);
r = await http('GET', reqUrl(DEC.id), owner.token);
check(
  'owner read: declined, blocks',
  r.body?.data?.consent_status === 'declined' && r.body.data.blocks_ai_and_providers === true,
  r.body,
);

// ── 8. invalid links: one answer, no oracle ────────────────────────────────────────────────────
section('8. wrong, edited, swapped, unknown and expired links all answer the same');
const INV = await mkAdult('inv');
r = await http('POST', reqUrl(INV.id), owner.token, {});
const IID = r.body.data.id;
const itoken = tokenIn((await waitMails(INV.email, 1))[0] as Mail);
const [pp, ii, nn, ss] = itoken.split('.') as [string, string, string, string];
const flip = (s: string) => (s.endsWith('A') ? `${s.slice(0, -1)}B` : `${s.slice(0, -1)}A`);
const otherId = Buffer.from(crypto.randomUUID()).toString('base64url');
const cases: Array<[string, string]> = [
  ['empty token', ''],
  ['random text', 'definitely-not-a-token'],
  ['four random parts', 'v.aaa.bbb.ccc'],
  ['signature edited', `${pp}.${ii}.${nn}.${flip(ss)}`],
  ['nonce edited', `${pp}.${ii}.${flip(nn)}.${ss}`],
  ['id swapped to another uuid', `${pp}.${otherId}.${nn}.${ss}`],
  ['purpose swapped to r', `r.${ii}.${nn}.${ss}`],
  ['truncated', itoken.slice(0, itoken.length - 8)],
  ['a token for a DIFFERENT request (the declined one)', dtoken],
  ['oversized', 'x'.repeat(5000)],
];
const answers: Json[] = [];
for (const [label, t] of cases) {
  for (const [verb, call] of [
    ['GET', GET_INFO],
    ['agree', AGREE],
    ['decline', DECLINE],
  ] as const) {
    const res = await (call as typeof GET_INFO)(t);
    answers.push({
      label,
      verb,
      status: res.status,
      code: code(res),
      message: res.body?.error?.message,
    });
  }
}
check(
  'every one of those 30 attempts is 404 CONSENT_LINK_INVALID with the same message',
  answers.every(
    (a) =>
      a.status === 404 && a.code === 'CONSENT_LINK_INVALID' && a.message === answers[0].message,
  ),
  answers.filter((a) => a.status !== 404 || a.code !== 'CONSENT_LINK_INVALID'),
);
check(
  '  and it is the very same body as a used link (no oracle between "never existed" and "used")',
  answers[0].message === invalidBody?.error?.message,
);
r = await anon('POST', '/consent/verify');
check(
  'no token at all -> the same 404',
  r.status === 404 && code(r) === 'CONSENT_LINK_INVALID',
  r.body,
);
r = await anon('POST', '/consent/verify', { token: itoken });
check('the token in a JSON body also works as a credential (agree) ... ', r.status === 200, r.body);
check('  and then that request is verified', (await row(IID)).status === 'verified');
check(
  'none of the 30 invalid attempts changed anything: audit is requested, verified only',
  (await audits(IID)).map((a) => a.action).join() === 'requested,verified',
);

// ── 9. re-send: exactly once ───────────────────────────────────────────────────────────────────
section('9. re-send: once per request, rotates the link, then 409');
const RES = await mkAdult('resend');
r = await http('POST', reqUrl(RES.id), owner.token, {});
const RID = r.body.data.id;
const rtok0 = tokenIn((await waitMails(RES.email, 1))[0] as Mail);
const hash0 = (await row(RID)).token_hash;
r = await http('POST', `${reqUrl(RES.id)}/resend`, owner.token);
check(
  'POST .../resend -> 200, delivered, no re-send left',
  r.status === 200 &&
    r.body.data.email_delivered === true &&
    r.body.data.resend_available === false &&
    !!r.body.data.resent_at,
  r.body,
);
const rrow = await row(RID);
check(
  'DB: resend_count 1, resent_at set, token_hash replaced, expiry still 14 days from the request',
  rrow.resend_count === 1 &&
    !!rrow.resent_at &&
    rrow.token_hash !== hash0 &&
    new Date(rrow.expires_at).getTime() - new Date(rrow.created_at).getTime() === 14 * DAY,
  rrow,
);
const resMails = await waitMails(RES.email, 2);
const rtok1 = tokenIn(resMails[1] as Mail);
check(
  'Mailpit: a second email arrived with a different working link; subject says it was sent again',
  resMails.length === 2 &&
    rtok1 !== rtok0 &&
    rtok1.split('.').length === 4 &&
    /new link/i.test(resMails[1]?.subject ?? ''),
  resMails.map((m) => m.subject),
);
check('DB: the new hash is sha256 of the NEW email’s token', sha(rtok1) === rrow.token_hash);
r = await GET_INFO(rtok0);
check(
  'the OLD link is dead (the new one replaced it) -> 404',
  r.status === 404 && code(r) === 'CONSENT_LINK_INVALID',
  r.body,
);
r = await GET_INFO(rtok1);
check('the NEW link works', r.status === 200, r.body);
check(
  'audit: requested, resent (requester)',
  (await audits(RID)).map((a) => a.action).join() === 'requested,resent' &&
    (await audits(RID))[1].actor_kind === 'requester',
);
check(
  'notification_log: consent_request then consent_resend',
  (await logs(RES.id)).map((n) => n.metadata.kind).join() === 'consent_request,consent_resend',
);
r = await http('POST', `${reqUrl(RES.id)}/resend`, owner.token);
check(
  'the SECOND re-send -> 409 CONSENT_RESEND_LIMIT',
  r.status === 409 && code(r) === 'CONSENT_RESEND_LIMIT',
  r.body,
);
check(
  '  and sent nothing, changed nothing',
  (await mails(RES.email)).length === 2 &&
    (await row(RID)).resend_count === 1 &&
    (await audits(RID)).length === 2,
);
r = await http('GET', reqUrl(RES.id), owner.token);
check(
  'owner read: resend_available false',
  r.body?.data?.current?.resend_available === false,
  r.body,
);
// leave RES pending for the rate-limit and scan sections

section('9b. re-send is rate limited per account (429)');
const RLO = await register('ratelimit', 'vc');
const RLP = await createProfile(RLO.token, {
  relation: 'father',
  firstName: uniqueName('rl'),
  email: mailOf('rl'),
  dateOfBirth: SAFE_ADULT_DOB,
});
await http('POST', reqUrl(RLP.id), RLO.token, {});
const statuses: number[] = [];
for (let i = 0; i < 8; i++)
  statuses.push((await http('POST', `${reqUrl(RLP.id)}/resend`, RLO.token)).status);
check(
  'first re-send 200, then 409s until the per-minute budget (5) is spent, then 429',
  statuses[0] === 200 &&
    statuses.slice(1, 5).every((s) => s === 409) &&
    statuses.slice(5).every((s) => s === 429),
  statuses,
);
await Bun.$`docker exec w7redis redis-cli DEL ratelimit:consent-resend:account:${RLO.credentialId}`.quiet();

// ── 10. guardian branch ─────────────────────────────────────────────────────────────────────────
section('10. a minor: the guardian answers (account holder’s address by default)');
const childFirst = uniqueName('kid');
const KID = await createProfile(owner.token, {
  relation: 'child',
  firstName: childFirst,
  dateOfBirth: '2016-06-01',
});
r = await http('POST', reqUrl(KID.id), owner.token, {});
check(
  '201, respondent guardian, band minor, rule written',
  r.status === 201 &&
    r.body.data.respondent === 'guardian' &&
    r.body.data.age_band === 'minor' &&
    r.body.data.threshold_age === 18 &&
    r.body.data.jurisdiction === 'IN-DPDP',
  r.body,
);
const gm = (await waitMails(owner.email, 1)).find((m) =>
  m.subject.toLowerCase().includes('child'),
) as Mail;
check(
  'Mailpit: the guardian email went to the account holder’s own address and names the threshold',
  !!gm && gm.text.includes('under the age of 18') && gm.text.includes(owner.label),
  gm?.text,
);
check(
  '  and does not name the child',
  !gm.text.includes(childFirst) && !gm.subject.includes(childFirst),
);
const grow = await row(r.body.data.id);
check(
  'DB: recipient is the account holder’s email',
  grow.recipient_email === owner.email && grow.respondent === 'guardian',
  grow,
);
r = await GET_INFO(tokenIn(gm));
check(
  'public GET for a guardian: respondent guardian, heading about parent or guardian, no child name',
  r.status === 200 &&
    r.body.data.respondent === 'guardian' &&
    /parent or guardian/.test(r.body.data.heading) &&
    !r.text.includes(childFirst),
  r.body,
);
const KID2 = await createProfile(owner.token, {
  relation: 'child',
  firstName: uniqueName('kidb'),
  dateOfBirth: '2012-01-01',
});
const guardian2 = mailOf('guardian2');
r = await http('POST', reqUrl(KID2.id), owner.token, { email: guardian2 });
check(
  'a guardian address can be given: it overrides the default',
  r.status === 201 &&
    r.body.data.respondent === 'guardian' &&
    (await row(r.body.data.id)).recipient_email === guardian2,
  r.body,
);
check('  and the email arrived there', (await waitMails(guardian2, 1)).length === 1);
const KID3 = await createProfile(owner.token, { relation: 'child', firstName: uniqueName('kidc') });
r = await http('POST', reqUrl(KID3.id), owner.token, {});
check(
  'a child with no date of birth is treated as a minor (band unknown, guardian)',
  r.status === 201 && r.body.data.respondent === 'guardian' && r.body.data.age_band === 'unknown',
  r.body,
);
const BOUND = await createProfile(owner.token, {
  relation: 'sibling',
  firstName: uniqueName('bound'),
  email: mailOf('bound'),
  dateOfBirth: `${new Date().getUTCFullYear() - 18}-01-01`,
});
r = await http('POST', reqUrl(BOUND.id), owner.token, {});
check(
  'someone who turned 18 this year answers for themselves (band adult)',
  r.status === 201 && r.body.data.respondent === 'subject' && r.body.data.age_band === 'adult',
  r.body,
);
const NODOB = await createProfile(owner.token, {
  relation: 'spouse',
  firstName: uniqueName('nodob'),
  email: mailOf('nodob'),
});
r = await http('POST', reqUrl(NODOB.id), owner.token, {});
check(
  'an adult relation with no date of birth answers for themselves (band unknown)',
  r.status === 201 && r.body.data.respondent === 'subject' && r.body.data.age_band === 'unknown',
  r.body,
);

// ── 11. profiles that never asked keep working ─────────────────────────────────────────────────
section('11. unchanged: profiles with self-attested consent or no request are never blocked');
const LEG = await mkAdult('legacy');
await addTeamMember(LEG.id, lead, 'lead', admin.token, owner.token);
r = await http('GET', `/profiles/${LEG.id}/case`, L);
check('no request: the lead reads the case (open)', r.status === 200, r.body);
r = await http('GET', reqUrl(LEG.id), owner.token);
check(
  '  status self_attested (the owner confirmed the lead through the existing consent path), does not block',
  r.body?.data?.consent_status === 'self_attested' && r.body.data.blocks_ai_and_providers === false,
  r.body,
);
r = await http('POST', `/profiles/${LEG.id}/consent`, owner.token, {
  consentType: 'care_coordination',
  status: 'granted',
});
check(
  'the existing self-attested consent route (consent:grant) -> 201, unchanged: granted_by is the caller',
  r.status === 201 && r.body.data.granted_by === r.body.data.account_user_id,
  r.body,
);
r = await http('GET', `/profiles/${LEG.id}/case`, L);
check('  the lead still reads the case', r.status === 200, r.body);
check(
  '  and the case’s consent section keeps verified:false (the account holder’s own word)',
  (r.body?.data?.consent?.value ?? r.body?.data?.consent)?.verified === false,
  r.body?.data?.consent,
);
r = await http('POST', `/profiles/${LEG.id}/rro/domain-classification`, owner.token, undefined, AI);
check('  the AI route is not refused', notBlocked(r), r.body);
check(
  '  caregiver_consent is untouched by part 1: only the one row the owner’s own grant upserted (care_coordination)',
  (
    await sql`SELECT count(*)::int AS n FROM caregiver_consent WHERE profile_id = ${LEG.id}::uuid`
  )[0]?.n === 1,
);
const PLAIN = await mkAdult('plain');
r = await http('GET', reqUrl(PLAIN.id), owner.token);
check(
  'a dependent with no request and no consent at all: not_requested, does not block',
  r.body?.data?.consent_status === 'not_requested' && r.body.data.blocks_ai_and_providers === false,
  r.body,
);
r = await http(
  'POST',
  `/profiles/${PLAIN.id}/rro/domain-classification`,
  owner.token,
  undefined,
  AI,
);
check('  its AI route is not refused', notBlocked(r), r.body);

// ── 12. rate limits on the public endpoints ────────────────────────────────────────────────────
section('12. public endpoints: 429 after the per-address budget');
const hammerIp = randIp();
const pub: number[] = [];
for (let i = 0; i < Number(NOTE_BASE) + 5; i++) pub.push((await GET_INFO('nope', hammerIp)).status);
const budget = Number(NOTE_BASE);
check(
  `GET: ${budget} answers 404, then 429`,
  pub.slice(0, budget).every((s) => s === 404) && pub.slice(budget).every((s) => s === 429),
  pub,
);
r = await AGREE('nope', hammerIp);
check(
  '  the budget is shared by POST /consent/verify from the same address -> 429',
  r.status === 429,
  r.body,
);
r = await DECLINE('nope', hammerIp);
check('  and POST /consent/decline -> 429', r.status === 429, r.body);
r = await GET_INFO('nope', randIp());
check('  another address is unaffected', r.status === 404);
check(
  '  the 429 body is the standard envelope with RATE_LIMITED',
  (await GET_INFO('nope', hammerIp)).body?.error?.code === 'RATE_LIMITED',
);
await Bun.$`docker exec w7redis redis-cli DEL ratelimit:consent-public:ip:${hammerIp}`.quiet();

// ── 13. reminders and expiry through the HMAC scan with its test clock ─────────────────────────
section('13. scan: auth and validation');
r = await hmac('POST', '/internal/consent-scan', {}, { omitHeaders: true });
check('no signature -> 401', r.status === 401, r.body);
r = await http('POST', '/internal/consent-scan', owner.token, {});
check('a user bearer token is not a credential here -> 401', r.status === 401, r.body);
r = await hmac('POST', '/internal/consent-scan', { asOf: 'tomorrow' }, { service: 'ops-timer' });
check('asOf that is not an ISO instant -> 400', r.status === 400, r.body);
r = await hmac(
  'POST',
  '/internal/consent-scan',
  { asOf: new Date().toISOString(), extra: true },
  { service: 'ops-timer' },
);
check('unknown field -> 400 (strict)', r.status === 400, r.body);
r = await hmac('POST', '/internal/consent-scan', {}, { service: 'ops-timer' });
check(
  'an empty body scans as of now: 200 with the counters',
  r.status === 200 &&
    ['evaluated', 'reminded', 'expired', 'failed', 'skipped_inactive', 'not_due'].every(
      (k) => typeof r.body.data[k] === 'number',
    ),
  r.body,
);

section('13b. scan: reminders on day 3 and day 10, exactly two, idempotent');
const SCN = await mkAdult('scan');
r = await http('POST', reqUrl(SCN.id), owner.token, {});
const SID = r.body.data.id;
const srow0 = await row(SID);
const t0 = new Date(srow0.created_at).getTime();
const scan = (offsetMs: number) =>
  hmac(
    'POST',
    '/internal/consent-scan',
    { asOf: new Date(t0 + offsetMs).toISOString() },
    { service: 'ops-timer' },
  );
const mailTo = async () => (await mails(SCN.email)).length;
await waitMails(SCN.email, 1);
check('the request email is the only one so far', (await mailTo()) === 1);
r = await scan(2 * DAY + 23 * 3600_000);
check(
  'day 2 + 23h: no reminder',
  r.status === 200 && (await mailTo()) === 1 && (await row(SID)).reminders_sent === 0,
  r.body,
);
r = await scan(3 * DAY + 60_000);
check(
  'day 3: one reminder sent (counted in the scan)',
  r.status === 200 &&
    r.body.data.reminded >= 1 &&
    r.body.data.as_of === new Date(t0 + 3 * DAY + 60_000).toISOString(),
  r.body,
);
const m2 = await waitMails(SCN.email, 2);
check(
  'Mailpit: the reminder arrived at the same address',
  m2.length === 2 && /reminder/i.test(m2[1]?.subject ?? ''),
  m2.map((m) => m.subject),
);
check(
  'DB: reminders_sent 1, last_sent_at = the clock of the scan, still pending',
  (await row(SID)).reminders_sent === 1 &&
    (await row(SID)).status === 'pending' &&
    iso((await row(SID)).last_sent_at) === new Date(t0 + 3 * DAY + 60_000).toISOString(),
);
const stok1 = tokenIn(m2[1] as Mail);
const staleOld = tokenIn((await waitMails(SCN.email, 1))[0] as Mail);
r = await GET_INFO(staleOld);
check(
  'the first email’s link was replaced by the reminder’s (old -> 404, documented)',
  r.status === 404 && code(r) === 'CONSENT_LINK_INVALID',
  r.body,
);
r = await GET_INFO(stok1);
check('the reminder’s link works', r.status === 200, r.body);
await scan(3 * DAY + 120_000);
await scan(3 * DAY + 3600_000);
await scan(9 * DAY);
check(
  'repeating the scan the same day (and until day 10) sends nothing more',
  (await mailTo()) === 2 && (await row(SID)).reminders_sent === 1,
);
r = await scan(10 * DAY + 60_000);
check(
  'day 10: the second reminder',
  r.status === 200 &&
    (await waitMails(SCN.email, 3)).length === 3 &&
    (await row(SID)).reminders_sent === 2,
);
await scan(10 * DAY + 120_000);
await scan(13 * DAY);
check(
  'and then no third, ever: exactly three emails in total (request + two reminders)',
  (await mailTo()) === 3 && (await row(SID)).reminders_sent === 2,
);
check(
  'audit: requested, reminded, reminded (system, with the reminder number)',
  (await audits(SID)).map((a) => a.action).join() === 'requested,reminded,reminded' &&
    (await audits(SID))
      .slice(1)
      .every((a) => a.actor_kind === 'system' && a.actor_user_id === null) &&
    (await audits(SID))[1].metadata.reminder === 1 &&
    (await audits(SID))[2].metadata.reminder === 2,
  await audits(SID),
);
check(
  'notification_log: three consent rows (request, reminder, reminder), all sent, none holding a token',
  (await logs(SCN.id)).map((n) => n.metadata.kind).join() ===
    'consent_request,consent_reminder,consent_reminder' &&
    (await logs(SCN.id)).every((n) => n.status === 'sent' && !n.body.includes(stok1)),
);
const bigNow = await hmac(
  'POST',
  '/internal/consent-scan',
  { asOf: new Date(t0 + 4 * DAY).toISOString() },
  { service: 'ops-timer' },
);
check(
  'the scan reports its own counters consistently (evaluated >= reminded + expired + not_due)',
  bigNow.body.data.evaluated >=
    bigNow.body.data.reminded + bigNow.body.data.expired + bigNow.body.data.not_due,
  bigNow.body,
);

section('13c. scan: expiry at 14 days, surfaces stay blocked, a new request is allowed');
await addTeamMember(SCN.id, lead, 'lead', admin.token, owner.token);
r = await http('GET', `/profiles/${SCN.id}/case`, L);
check('before expiry the lead is refused (pending)', blocked(r), r.body);
r = await scan(14 * DAY - 1000);
check('one second before day 14: still pending', (await row(SID)).status === 'pending');
r = await scan(14 * DAY + 60_000);
check('day 14: expired (counted)', r.status === 200 && r.body.data.expired >= 1, r.body);
const erow = await row(SID);
check(
  'DB: expired, expired_at = the scan clock, the other timestamps untouched',
  erow.status === 'expired' &&
    iso(erow.expired_at) === new Date(t0 + 14 * DAY + 60_000).toISOString() &&
    erow.verified_at === null &&
    erow.declined_at === null,
  erow,
);
check(
  'audit: ... then expired (system)',
  (await audits(SID)).map((a) => a.action).join() === 'requested,reminded,reminded,expired' &&
    (await audits(SID))[3].actor_kind === 'system',
);
r = await http('GET', `/profiles/${SCN.id}/case`, L);
check('after expiry the provider surface stays blocked (403 CONSENT_PENDING)', blocked(r), r.body);
r = await hmac('GET', `/internal/profiles/${SCN.id}/consent-gate`, undefined, {
  service: 'ai-content-service',
});
check(
  'HMAC consent-gate: expired blocks',
  r.body?.data?.blocks === true && r.body.data.consentStatus === 'expired',
  r.body,
);
r = await http('POST', `/profiles/${SCN.id}/rro/domain-classification`, owner.token, undefined, AI);
check('AI analysis stays refused after expiry', blocked(r), r.body);
r = await GET_INFO(stok1);
check(
  'the expired link is dead -> 404',
  r.status === 404 && code(r) === 'CONSENT_LINK_INVALID',
  r.body,
);
r = await AGREE(stok1);
check('and cannot agree -> 404', r.status === 404 && code(r) === 'CONSENT_LINK_INVALID', r.body);
await scan(20 * DAY);
check(
  'a repeated scan does not touch the expired row or send mail',
  (await row(SID)).status === 'expired' &&
    (await mailTo()) === 3 &&
    (await audits(SID)).length === 4,
);
r = await http('GET', `/profiles/${SCN.id}/notifications`, owner.token);
check(
  'owner read says expired',
  (await http('GET', reqUrl(SCN.id), owner.token)).body?.data?.consent_status === 'expired',
);
r = await http('POST', reqUrl(SCN.id), owner.token, {});
check(
  'after expiry a NEW request is allowed (201), a second row, the first stays expired',
  r.status === 201 && (await rowsFor(SCN.id)).length === 2 && (await row(SID)).status === 'expired',
  r.body,
);
check(
  '  the new request is pending again and the mail count rose by one',
  (await row(r.body.data.id)).status === 'pending' && (await waitMails(SCN.email, 4)).length === 4,
);
check(
  'owner history shows both, newest first',
  (await http('GET', reqUrl(SCN.id), owner.token)).body?.data?.history
    ?.map((h: Json) => h.status)
    .join() === 'pending,expired',
);

section('13d. scan: a deactivated profile is not reminded');
const DEAD = await mkAdult('dead');
r = await http('POST', reqUrl(DEAD.id), owner.token, {});
const DDID = r.body.data.id;
await waitMails(DEAD.email, 1);
await deactivateProfile(owner.token, DEAD.id);
const drow0 = await row(DDID);
r = await hmac(
  'POST',
  '/internal/consent-scan',
  { asOf: new Date(new Date(drow0.created_at).getTime() + 4 * DAY).toISOString() },
  { service: 'ops-timer' },
);
check(
  'scan: the deactivated profile is skipped (skipped_inactive >= 1), no reminder mail',
  r.status === 200 &&
    r.body.data.skipped_inactive >= 1 &&
    (await mails(DEAD.email)).length === 1 &&
    (await row(DDID)).reminders_sent === 0,
  r.body,
);

// ── 14. audit consistency ───────────────────────────────────────────────────────────────────────
section('14. every request has coherent audit and notification trails');
const rowsAll =
  (await sql`SELECT id FROM consent_verification WHERE profile_id IN (${MAIN.id}::uuid, ${DEC.id}::uuid, ${INV.id}::uuid, ${RES.id}::uuid, ${SCN.id}::uuid, ${KID.id}::uuid)`) as Json[];
let coherent = true;
for (const { id } of rowsAll) {
  const a = await audits(id);
  if (a.length === 0 || a[0].action !== 'requested' || a[0].actor_kind !== 'requester')
    coherent = false;
  if (a.some((x) => JSON.stringify(x.metadata ?? {}).match(/token|@/i))) coherent = false;
}
check(
  `all ${rowsAll.length} requests start with a requester 'requested' row and no audit metadata holds a token or an address`,
  coherent,
);
const cleanRows = (
  await sql`SELECT count(*)::int AS n FROM consent_verification WHERE (status = 'pending' AND (verified_at IS NOT NULL OR declined_at IS NOT NULL OR revoked_at IS NOT NULL OR expired_at IS NOT NULL))`
)[0]?.n;
check('no row anywhere breaks the status/timestamp coherence', cleanRows === 0);
leak = await tokenLeaks([TOKEN1, RTOKEN, rtok0, rtok1, stok1, itoken, dtoken]);
check(
  `final sweep: none of the 7 tokens appears in any of ${leak.tables} tables`,
  leak.hits.length === 0,
  leak.hits,
);

await finish();
