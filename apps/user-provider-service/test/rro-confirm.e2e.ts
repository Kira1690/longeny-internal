/**
 * Physician-confirm gate (V-W11-7), test plan week-11 section 4 and 6.1.
 *
 * Zero mock, zero stub, zero seeding (prep/testing/README.md). Every account comes from
 * auth-service register + login; the providers from /providers/register, admin verify and a
 * super_admin role assignment; profiles from user-provider; the care team from the real
 * care-team routes with the owner's consent; intake and classifications from the real
 * ai-content routes. Every token is a real login token.
 *
 * Direct SQL is used for exactly three things: seedRroDomain() (reference data), READ-ONLY
 * verification, and the two constraint probes (an INSERT and an UPDATE the CHECK must refuse,
 * test plan 4.4) plus cleanup of this run's rows. The legacy classifier is triggered the way
 * production triggers it: an HMAC-signed service call (it has no browser route).
 *
 * Needs auth :3011 (LOGIN_RATE_LIMIT_MAX=1000), user-provider :3012 (AI_CONTENT_SERVICE_URL ->
 * :3014), ai-content :3014 (USER_PROVIDER_SERVICE_URL -> :3012). Optional: UP_DEAD_AI_URL=<base>
 * of a second user-provider whose AI_CONTENT_SERVICE_URL points at a dead port, to exercise the
 * 502 path.
 *
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3011 AI_URL=http://localhost:3014 \
 *   TEST_BASE_URL=http://localhost:3012 bun run apps/user-provider-service/test/rro-confirm.e2e.ts
 */
import crypto from 'node:crypto';
import postgres from 'postgres';
import { seedRroDomain } from '../../ai-content-service/src/db/seed-rro-domain.js';

const AUTH = process.env.AUTH_URL ?? 'http://localhost:3001';
const UP = process.env.TEST_BASE_URL ?? 'http://localhost:3002';
const AI = process.env.AI_URL ?? 'http://localhost:3004';
const DEAD = process.env.UP_DEAD_AI_URL;
const HMAC_SECRET = process.env.HMAC_SECRET as string;
if (!process.env.AI_CONTENT_DATABASE_URL || !process.env.CORE_DATABASE_URL || !HMAC_SECRET) {
  console.error('env missing — did you `source .env`?');
  process.exit(1);
}
const ai = postgres(process.env.AI_CONTENT_DATABASE_URL);
const core = postgres(process.env.CORE_DATABASE_URL);

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(
      `  ✗ ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)?.slice(0, 900)}`}`,
    );
  }
}

// biome-ignore lint/suspicious/noExplicitAny: parsed JSON of unknown shape in a test helper
type Json = any;
async function http(
  base: string,
  method: string,
  path: string,
  token?: string | null,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: Json = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, body: parsed as Json };
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
async function hmac(base: string, method: string, path: string, payload?: unknown, sign = true) {
  const body = payload === undefined ? '' : JSON.stringify(payload);
  const ts = Date.now().toString();
  const sig = crypto
    .createHmac('sha256', HMAC_SECRET)
    .update(`${method}\n${path}\n${ts}\n${sha256(body)}`)
    .digest('hex');
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Service-Name': 'rro-confirm-suite',
      'X-Timestamp': ts,
      'X-Signature': sign ? sig : 'deadbeef',
    },
    body: body || undefined,
  });
  const text = await res.text();
  let parsed: Json = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, body: parsed as Json };
}

const RUN = Date.now().toString(36);
const PASSWORD = 'Confirm123!@#x';
const claims = (t: string): Json =>
  JSON.parse(Buffer.from(t.split('.')[1] as string, 'base64').toString());

interface Account {
  label: string;
  email: string;
  credentialId: string;
  token: string;
}
async function register(label: string): Promise<Account> {
  const email = `w11cf-${label}-${RUN}@longeny.test`;
  const r = await http(AUTH, 'POST', '/auth/register', null, {
    email,
    password: PASSWORD,
    firstName: label,
    lastName: 'Confirm',
  });
  if (r.status !== 201)
    throw new Error(`register ${label} failed: ${r.status} ${JSON.stringify(r.body)}`);
  const token = await login(email, PASSWORD);
  return { label, email, credentialId: r.body.data.user.id, token };
}
async function login(email: string, password: string): Promise<string> {
  const r = await http(AUTH, 'POST', '/auth/login', null, { email, password });
  if (r.status !== 200)
    throw new Error(`login ${email} failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data.accessToken;
}

// ── Preflight ────────────────────────────────────────────────────────────────
for (const [n, u] of [
  ['auth', `${AUTH}/health`],
  ['user-provider', `${UP}/health`],
  ['ai-content', `${AI}/health`],
] as const) {
  try {
    if (!(await fetch(u)).ok) throw new Error('not ok');
  } catch (e) {
    console.error(`${n} not reachable at ${u}: ${e}`);
    process.exit(1);
  }
}

const profileIds: string[] = [];
let createdRoleId = '';
const [{ t0 }] = (await core`SELECT now() AS t0`) as unknown as { t0: Date }[];

try {
  await seedRroDomain(); // reference data: the domain config the engine reads

  // ── Setup: every actor through the real API ──────────────────────────────────
  console.log('\n[ setup through real routes ]');
  const A = await register('owner');
  const B = await register('stranger-user');
  const P1 = await register('lead');
  const P2 = await register('member');
  const P3 = await register('outsider');
  const P4 = await register('exlead');
  const A2 = await register('admin2');
  const C = await register('noperm');
  const superToken = await login('superadmin@longeny.com', 'SuperAdmin123!@#');
  const roles = await http(AUTH, 'GET', '/auth/roles', superToken);
  const roleId = (name: string) => roles.body?.data?.find((r: Json) => r.name === name)?.id;
  check(
    'provider and admin roles exist',
    Boolean(roleId('provider') && roleId('admin')),
    roles.body,
  );

  const providerOf: Record<string, { providerId: string; token: string; userId: string }> = {};
  for (const p of [P1, P2, P3, P4]) {
    const reg = await http(UP, 'POST', '/providers/register', p.token, {
      businessName: `Confirm Clinic ${p.label} ${RUN}`,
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
    check(`${p.label}: POST /providers/register -> 201`, reg.status === 201, reg);
    const providerId = reg.body?.data?.id as string;
    const ver = await http(UP, 'POST', `/admin/providers/${providerId}/verify`, superToken, {});
    check(`${p.label}: admin verifies the provider`, ver.status === 200, ver);
    const assign = await http(AUTH, 'PUT', `/auth/users/${p.credentialId}/roles`, superToken, {
      roleIds: [roleId('provider')],
    });
    check(`${p.label}: provider role assigned`, assign.status === 200, assign);
    const token = await login(p.email, PASSWORD);
    const [u] = await core`SELECT id FROM users WHERE auth_id = ${p.credentialId}::uuid`;
    providerOf[p.label] = { providerId, token, userId: u?.id as string };
    check(
      `${p.label}: token carries provider + rro:write`,
      claims(token).roles.includes('provider') && claims(token).permissions.includes('rro:write'),
      claims(token),
    );
  }
  const adminRes = await http(AUTH, 'PUT', `/auth/users/${A2.credentialId}/roles`, superToken, {
    roleIds: [roleId('admin')],
  });
  const admin2Token = await login(A2.email, PASSWORD);
  check(
    'admin2 token carries admin',
    adminRes.status === 200 && claims(admin2Token).role === 'admin',
  );
  const noPermRole = await http(AUTH, 'POST', '/auth/roles', superToken, {
    name: `w11cf-noperm-${RUN}`,
    description: 'e2e role with no permissions',
  });
  createdRoleId = noPermRole.body?.data?.id;
  await http(AUTH, 'PUT', `/auth/users/${C.credentialId}/roles`, superToken, {
    roleIds: [createdRoleId],
  });
  const noPermToken = await login(C.email, PASSWORD);
  check('noperm token lacks rro:write', !claims(noPermToken).permissions.includes('rro:write'));

  const p1 = providerOf.lead as { providerId: string; token: string; userId: string };
  const p2 = providerOf.member as typeof p1;
  const p3 = providerOf.outsider as typeof p1;
  const p4 = providerOf.exlead as typeof p1;

  const mine = await http(UP, 'GET', '/profiles', A.token);
  const selfA: string = mine.body.data.find((p: Json) => p.is_self).id;
  const mkProfile = async (label: string) => {
    const r = await http(UP, 'POST', '/profiles', A.token, {
      relation: 'father',
      firstName: `${label}-${RUN}`,
    });
    if (r.status !== 201) throw new Error(`create profile ${label}: ${JSON.stringify(r)}`);
    profileIds.push(r.body.data.id);
    return r.body.data.id as string;
  };
  const dadId = await mkProfile('Dad');
  const mumId = await mkProfile('Mum');
  const goneId = await mkProfile('Gone');
  profileIds.push(selfA);

  const addMember = async (profileId: string, who: typeof p1, role: string, byToken: string) => {
    const add = await http(UP, 'POST', `/profiles/${profileId}/care-team`, byToken, {
      providerId: who.providerId,
      role,
    });
    check(`care team: ${role} proposed (201)`, add.status === 201, add);
    const consent = await http(
      UP,
      'POST',
      `/profiles/${profileId}/care-team/${add.body?.data?.id}/consent`,
      A.token,
    );
    check(`care team: owner confirms ${role}`, consent.body?.data?.status === 'active', consent);
    return add.body?.data?.id as string;
  };
  const m1 = await addMember(dadId, p1, 'lead', admin2Token);
  const m2 = await addMember(dadId, p2, 'doctor', p1.token);
  await addMember(mumId, p4, 'lead', admin2Token);
  await addMember(goneId, p1, 'lead', admin2Token);
  const mumTeam = await http(UP, 'GET', `/profiles/${mumId}/care-team`, A.token);
  const p4Seat = mumTeam.body?.data?.find((m: Json) => m.provider.user_id === p4.userId)?.id;
  const rm = await http(UP, 'DELETE', `/profiles/${mumId}/care-team/${p4Seat}`, A.token);
  check('owner removes the mum lead (expired lead case)', rm.status === 200, rm);
  const gone = await http(UP, 'DELETE', `/profiles/${goneId}`, A.token);
  check('owner deactivates Gone (inactive-profile case)', gone.status === 200, gone);
  const selfB: string = (await http(UP, 'GET', '/profiles', B.token)).body.data.find(
    (p: Json) => p.is_self,
  ).id;
  profileIds.push(selfB);

  // ── Helpers ──────────────────────────────────────────────────────────────────
  const auditCalls: Record<string, { status: number }[]> = {};
  const confirm = async (
    token: string | null,
    profileId: string,
    body: unknown,
    audited = true,
  ) => {
    const r = await http(UP, 'POST', `/profiles/${profileId}/rro-state/confirm`, token, body);
    if (audited) {
      auditCalls[profileId] = [...(auditCalls[profileId] ?? []), { status: r.status }];
    }
    return r;
  };
  const stateRow = async (pid: string) =>
    ((await core`SELECT * FROM rro_state WHERE profile_id = ${pid}::uuid`)[0] as Json) ?? null;
  const trans = (pid: string) =>
    core`SELECT * FROM rro_transition WHERE profile_id = ${pid}::uuid ORDER BY created_at, id`;
  const dstate = (pid: string) =>
    core`SELECT * FROM rro_domain_state WHERE profile_id = ${pid}::uuid ORDER BY domain`;
  const dtrans = (pid: string) =>
    core`SELECT * FROM rro_domain_transition WHERE profile_id = ${pid}::uuid ORDER BY created_at, domain`;
  const team = (pid: string) =>
    core`SELECT * FROM care_team_member WHERE profile_id = ${pid}::uuid ORDER BY id`;
  const snapshot = async (pids: string[]) => ({
    state:
      await core`SELECT * FROM rro_state WHERE profile_id = ANY(${pids}::uuid[]) ORDER BY profile_id`,
    transitions:
      await core`SELECT * FROM rro_transition WHERE profile_id = ANY(${pids}::uuid[]) ORDER BY id`,
    domains:
      await core`SELECT * FROM rro_domain_state WHERE profile_id = ANY(${pids}::uuid[]) ORDER BY profile_id, domain`,
    domainTransitions:
      await core`SELECT * FROM rro_domain_transition WHERE profile_id = ANY(${pids}::uuid[]) ORDER BY id`,
    team: await core`SELECT * FROM care_team_member WHERE profile_id = ANY(${pids}::uuid[]) ORDER BY id`,
  });
  const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);
  const withTracked = [dadId, mumId, goneId, selfA, selfB];

  // ── 1. Negative matrix (before anything has happened) ────────────────────────
  console.log('\n[ 1. confirm: negative matrix, nothing may change ]');
  const body0 = { state: 'reverse', reason: 'Lead review' };
  const before = await snapshot(withTracked);
  check('start: dad is intake, no suggestion', (await stateRow(dadId)).current_state === 'intake');

  let r = await confirm(null, dadId, body0);
  check('no token -> 401', r.status === 401, r);
  r = await confirm(A.token, dadId, body0);
  check('owner (no rro:write) -> 403', r.status === 403, r);
  r = await confirm(noPermToken, dadId, body0);
  check('role without permissions -> 403', r.status === 403, r);
  r = await confirm(admin2Token, dadId, body0);
  check(
    'admin (holds rro:write) -> 403 FORBIDDEN from the lead rule',
    r.status === 403 && r.body?.error?.code === 'FORBIDDEN',
    r,
  );
  r = await confirm(p2.token, dadId, body0);
  check('active non-lead member -> 403', r.status === 403, r);
  r = await confirm(p3.token, dadId, body0);
  check('provider with no relationship -> 404', r.status === 404, r);
  r = await confirm(p1.token, selfB, body0);
  check("lead of another patient on someone else's profile -> 404", r.status === 404, r);
  r = await confirm(p4.token, mumId, body0);
  check('removed (expired) lead -> 403', r.status === 403, r);
  r = await confirm(p1.token, goneId, body0);
  check('inactive profile -> 404', r.status === 404, r);
  r = await confirm(p1.token, crypto.randomUUID(), body0);
  check('unknown profile -> 404', r.status === 404, r);
  r = await confirm(p1.token, 'not-a-uuid', body0, false);
  check('malformed profile id -> 400', r.status === 400, r);
  for (const [name, b] of [
    ['state intake is not a target', { state: 'intake', reason: 'x' }],
    ['unknown state', { state: 'cured', reason: 'x' }],
    ['missing state', { reason: 'x' }],
    ['missing reason', { state: 'reverse' }],
    ['empty reason', { state: 'reverse', reason: '   ' }],
    ['reason over 1000', { state: 'reverse', reason: 'x'.repeat(1001) }],
    ['unknown field (strict)', { state: 'reverse', reason: 'x', actor: 'me' }],
    ['classificationId not a uuid', { state: 'reverse', reason: 'x', classificationId: 'abc' }],
    [
      'unknown domain',
      { state: 'reverse', reason: 'x', domains: [{ domain: 'bones', status: 'reverse' }] },
    ],
    [
      'unknown domain status',
      { state: 'reverse', reason: 'x', domains: [{ domain: 'liver', status: 'fine' }] },
    ],
    [
      'score 5',
      {
        state: 'reverse',
        reason: 'x',
        domains: [{ domain: 'liver', status: 'reverse', score: 5 }],
      },
    ],
    [
      'score 1.5',
      {
        state: 'reverse',
        reason: 'x',
        domains: [{ domain: 'liver', status: 'reverse', score: 1.5 }],
      },
    ],
    [
      'duplicate domain',
      {
        state: 'reverse',
        reason: 'x',
        domains: [
          { domain: 'liver', status: 'reverse' },
          { domain: 'liver', status: 'restore' },
        ],
      },
    ],
    [
      'extra field on a domain',
      { state: 'reverse', reason: 'x', domains: [{ domain: 'liver', status: 'reverse', note: 1 }] },
    ],
  ] as const) {
    r = await confirm(p1.token, dadId, b);
    check(`malformed body (${name}) -> 400`, r.status === 400, r.body);
  }
  r = await confirm(p1.token, dadId, '{not json');
  check('non-JSON body -> 400', r.status === 400 || r.status === 422, r);
  r = await confirm(p1.token, dadId, { state: 'restore', reason: 'skip' });
  check(
    'invalid transition intake -> restore: 422 INVALID_TRANSITION',
    r.status === 422 && r.body?.error?.code === 'INVALID_TRANSITION',
    r,
  );
  r = await confirm(p1.token, dadId, { state: 'optimise', reason: 'skip' });
  check('invalid transition intake -> optimise: 422', r.status === 422, r);
  r = await confirm(p1.token, dadId, { ...body0, classificationId: crypto.randomUUID() });
  check('classificationId that does not exist -> 404', r.status === 404, r);
  const after1 = await snapshot(withTracked);
  check(
    'every refusal above changed nothing (all 5 tables, all 5 profiles)',
    Bun.deepEquals(after1, before),
    {
      t: [before.transitions.length, after1.transitions.length],
    },
  );

  // ── 2. Engine + legacy classifier only suggest ───────────────────────────────
  console.log('\n[ 2. classification writes a suggestion, never the stage ]');
  const intake = await http(
    AI,
    'POST',
    '/intake',
    A.token,
    {
      symptoms: ['bloating', 'poor sleep', 'fatigue in the afternoon'],
      conditions: ['type 2 diabetes'],
      medications: ['metformin 500 mg'],
      goals: ['reverse diabetes'],
      functional: { gripStrengthKg: 14, method: 'clinician_measured' },
    },
    { 'X-Active-Profile-Id': dadId },
  );
  check('POST /intake -> 201', intake.status === 201, intake);

  const legacyGet = (token: string, pid: string) =>
    http(AI, 'GET', `/rro/${pid}/classification`, token);
  r = await legacyGet(A.token, dadId);
  check('legacy GET before any legacy row: 404', r.status === 404, r);

  r = await http(AI, 'POST', `/profiles/${dadId}/rro/domain-classification`, A.token);
  check('domain-classification -> 200', r.status === 200, r);
  const dom1 = r.body.data;
  check(
    'suggestionDelivered true, suggested_state reverse',
    dom1.suggestionDelivered === true && dom1.suggested_state === 'reverse',
    dom1,
  );
  let st = await stateRow(dadId);
  check(
    'rro_state: suggestion landed (reverse, rules, this classification, rationale), stage still intake',
    st.current_state === 'intake' &&
      st.suggested_state === 'reverse' &&
      st.suggested_by === 'rules' &&
      st.suggested_classification_id === dom1.id &&
      typeof st.suggested_rationale === 'string' &&
      st.suggested_rationale.length > 0 &&
      st.suggested_at !== null,
    st,
  );
  check(
    'and no transition other than the creation row',
    (await trans(dadId)).length === 1 && (await trans(dadId))[0]?.source === 'system',
  );
  r = await legacyGet(A.token, dadId);
  check(
    'legacy GET after a domain run: still 404, the domain row is never surfaced',
    r.status === 404,
    r,
  );

  // The legacy classifier, HMAC-signed service call, as production triggers it.
  const legacy = await hmac(AI, 'POST', '/internal/ai/classify', {
    profileId: dadId,
    ageBand: '40_59',
  });
  check('legacy classifier -> 200', legacy.status === 200, legacy);
  const leg = legacy.body.data;
  const [legRow] = await ai`SELECT * FROM rro_classifications WHERE id = ${leg.id}::uuid`;
  check(
    'legacy row: state reverse, transitioned false, awaiting_physician_confirmation, floor flag stored',
    legRow?.state === 'reverse' &&
      legRow?.transitioned === false &&
      legRow?.not_transitioned_reason === 'awaiting_physician_confirmation' &&
      legRow?.below_confidence_floor === Number(legRow?.confidence) < 0.7 &&
      leg.transitioned === false &&
      leg.not_transitioned_reason === 'awaiting_physician_confirmation',
    legRow,
  );
  st = await stateRow(dadId);
  check(
    'rro_state: suggestion replaced by the legacy one, stage still intake',
    st.current_state === 'intake' &&
      st.suggested_classification_id === leg.id &&
      st.suggested_by === 'rules',
    st,
  );
  check('still only the creation transition', (await trans(dadId)).length === 1);

  r = await http(AI, 'POST', `/profiles/${dadId}/rro/domain-classification`, A.token);
  const dom2 = r.body.data;
  check(
    'second domain run -> 200 and suggestion delivered',
    r.status === 200 && dom2.suggestionDelivered === true,
    r,
  );
  r = await legacyGet(A.token, dadId);
  check(
    'legacy GET still returns the LEGACY row (contract v1, state set), never the domain row',
    r.status === 200 &&
      r.body.data?.id === leg.id &&
      r.body.data?.contract_version === 'v1' &&
      r.body.data?.state === 'reverse' &&
      r.body.data?.id !== dom2.id,
    r.body.data,
  );
  check(
    'legacy GET keeps the old shape (no domain_scores surfaced as the answer, confidence is a number)',
    typeof r.body.data?.confidence === 'number' && r.body.data?.domain_scores === null,
    r.body.data,
  );

  // Section 4.4 as a real SQL check.
  const aiSources =
    await core`SELECT count(*)::int AS n FROM rro_transition WHERE source = 'ai_classifier' AND created_at > ${t0}`;
  check(
    '4.4: rro_transition rows with source ai_classifier created in this suite = 0',
    aiSources[0]?.n === 0,
    aiSources,
  );

  // Baseline is written ONLY by a confirm.
  let drows = await dstate(dadId);
  check(
    'unconfirmed profile (after engine + legacy + suggestions): 0 or 8 domain rows, every baseline NULL',
    (drows.length === 0 || drows.length === 8) && drows.every((x) => x.baseline_status === null),
    drows,
  );

  st = await stateRow(dadId);
  r = await http(UP, 'GET', `/profiles/${dadId}/rro-state`, A.token);
  check(
    'GET rro-state exposes the suggestion (suggested_state/by/at, review_required)',
    r.status === 200 &&
      r.body.data.suggested_state === 'reverse' &&
      r.body.data.suggested_by === 'rules' &&
      iso(r.body.data.suggested_at) === iso(st.suggested_at) &&
      r.body.data.review_required === false &&
      r.body.data.current_state === 'intake',
    r.body.data,
  );

  // ── 3. The gate at every write path ──────────────────────────────────────────
  console.log('\n[ 3. ai_classifier can never write a transition ]');
  const tBefore = await snapshot(withTracked);
  r = await hmac(UP, 'POST', '/internal/rro-state/transition', {
    profileId: dadId,
    toState: 'reverse',
    reason: 'ai',
    source: 'ai_classifier',
  });
  check(
    'internal transition with source ai_classifier -> 422 AI_SOURCE_NOT_ALLOWED',
    r.status === 422 && r.body?.error?.code === 'AI_SOURCE_NOT_ALLOWED',
    r,
  );
  check('and nothing changed', Bun.deepEquals(await snapshot(withTracked), tBefore));
  let dbErr: Json = null;
  try {
    await core`INSERT INTO rro_transition (profile_id, to_state, source) VALUES (${dadId}::uuid, 'reverse', 'ai_classifier')`;
  } catch (e) {
    dbErr = e;
  }
  check(
    'DB CHECK rro_transition_no_ai_source refuses an INSERT with that source',
    dbErr?.code === '23514' &&
      String(dbErr?.constraint_name ?? dbErr?.message).includes('rro_transition_no_ai_source'),
    dbErr?.message,
  );
  dbErr = null;
  try {
    await core`UPDATE rro_transition SET source = 'ai_classifier' WHERE profile_id = ${dadId}::uuid`;
  } catch (e) {
    dbErr = e;
  }
  check('and an UPDATE to that source', dbErr?.code === '23514', dbErr?.message);
  check(
    'rro_transition unchanged by the probes',
    Bun.deepEquals(await snapshot(withTracked), tBefore),
  );

  // Suggestion route (HMAC).
  const sugBody = {
    profileId: dadId,
    suggestedState: 'reverse',
    suggestedBy: 'rules',
    classificationId: dom2.id,
    rationale: 'r',
  };
  r = await hmac(UP, 'POST', '/internal/rro-state/suggestion', sugBody, false);
  check('suggestion: bad signature -> 401', r.status === 401, r);
  r = await http(UP, 'POST', '/internal/rro-state/suggestion', A.token, sugBody);
  check('suggestion: a user token is not HMAC -> 401', r.status === 401, r);
  r = await hmac(UP, 'POST', '/internal/rro-state/suggestion', {
    ...sugBody,
    suggestedState: 'intake',
  });
  check('suggestion: state intake -> 400', r.status === 400, r);
  r = await hmac(UP, 'POST', '/internal/rro-state/suggestion', {
    ...sugBody,
    suggestedBy: 'clinician',
  });
  check('suggestion: suggestedBy clinician -> 400', r.status === 400, r);
  r = await hmac(UP, 'POST', '/internal/rro-state/suggestion', {
    ...sugBody,
    classificationId: 'x',
  });
  check('suggestion: classificationId not uuid -> 400', r.status === 400, r);
  r = await hmac(UP, 'POST', '/internal/rro-state/suggestion', { ...sugBody, extra: 1 });
  check('suggestion: unknown field -> 400', r.status === 400, r);
  r = await hmac(UP, 'POST', '/internal/rro-state/suggestion', {
    ...sugBody,
    suggestedState: 'optimise',
  });
  check(
    'suggestion: intake -> optimise unreachable: 422 INVALID_TRANSITION',
    r.status === 422 && r.body?.error?.code === 'INVALID_TRANSITION',
    r,
  );
  r = await hmac(UP, 'POST', '/internal/rro-state/suggestion', {
    ...sugBody,
    profileId: crypto.randomUUID(),
  });
  check('suggestion: unknown profile -> 404', r.status === 404, r);
  r = await hmac(UP, 'POST', '/internal/rro-state/suggestion', { ...sugBody, profileId: goneId });
  check('suggestion: inactive profile -> 404', r.status === 404, r);
  check('none of those changed anything', Bun.deepEquals(await snapshot(withTracked), tBefore));

  // ── 4. Classification of another profile cannot be cited ─────────────────────
  console.log('\n[ 4. cross-tenant classification ]');
  r = await http(AI, 'POST', `/profiles/${selfA}/rro/domain-classification`, A.token);
  check(
    'classification on the owner’s self profile -> 200 (refusal row, no intake)',
    r.status === 200,
    r,
  );
  const otherClsId = r.body.data.id;
  r = await confirm(p1.token, dadId, {
    state: 'reverse',
    reason: 'x',
    classificationId: otherClsId,
  });
  check('lead cites a classification of ANOTHER profile -> 404', r.status === 404, r);
  r = await hmac(AI, 'GET', `/internal/classifications/${otherClsId}?profileId=${dadId}`);
  check('ai-content internal read with the wrong profile -> 404', r.status === 404, r);
  r = await hmac(AI, 'GET', `/internal/classifications/${dom2.id}?profileId=${dadId}`);
  check(
    'ai-content internal read with the right profile -> 200, same row',
    r.status === 200 && r.body.data.id === dom2.id && r.body.data.profile_id === dadId,
    r,
  );
  r = await hmac(
    AI,
    'GET',
    `/internal/classifications/${dom2.id}?profileId=${dadId}`,
    undefined,
    false,
  );
  check('ai-content internal read: bad signature -> 401', r.status === 401, r);
  check(
    'stage and domains still untouched',
    (await stateRow(dadId)).current_state === 'intake' &&
      (await dstate(dadId)).length === drows.length,
  );

  // ── 5. The lead confirms, modifying one domain ───────────────────────────────
  console.log('\n[ 5. first confirm by the lead (state + domains + baseline) ]');
  const [domRow] = await ai`SELECT * FROM rro_classifications WHERE id = ${dom2.id}::uuid`;
  const clsDomains = domRow?.domain_scores?.domains as Json;
  const snapBefore = await snapshot([dadId]);
  const othersBefore = await snapshot([mumId, goneId, selfA, selfB]);
  const reason1 = 'Agree with the engine except the liver, which I score as restore.';
  r = await confirm(p1.token, dadId, {
    state: 'reverse',
    classificationId: dom2.id,
    domains: [{ domain: 'liver', status: 'restore', score: 2 }],
    reason: reason1,
  });
  check('lead -> 200', r.status === 200 && r.body.success === true, r);
  const c1 = r.body.data;
  const stNow = await stateRow(dadId);
  const trs = await trans(dadId);
  const newTr = trs.find((t) => t.id === c1.transitionId);
  check(
    'rro_state: reverse, suggestion cleared (all five suggested_* columns)',
    stNow.current_state === 'reverse' &&
      stNow.suggested_state === null &&
      stNow.suggested_by === null &&
      stNow.suggested_at === null &&
      stNow.suggested_classification_id === null &&
      stNow.suggested_rationale === null,
    stNow,
  );
  check(
    'response rroState equals the row, field by field',
    c1.rroState.id === stNow.id &&
      c1.rroState.profile_id === dadId &&
      c1.rroState.current_state === stNow.current_state &&
      c1.rroState.goal === stNow.goal &&
      iso(c1.rroState.entered_at) === iso(stNow.entered_at) &&
      c1.rroState.review_required === stNow.review_required &&
      c1.rroState.review_reason === stNow.review_reason &&
      c1.rroState.suggested_state === null &&
      iso(c1.rroState.updated_at) === iso(stNow.updated_at) &&
      iso(c1.rroState.created_at) === iso(stNow.created_at),
  );
  check(
    'exactly one new rro_transition row, intake -> reverse, source clinician, reason as sent',
    trs.length === 2 &&
      newTr?.from_state === 'intake' &&
      newTr?.to_state === 'reverse' &&
      newTr?.source === 'clinician' &&
      newTr?.reason === reason1 &&
      c1.previousState === 'intake' &&
      c1.stateChanged === true,
    trs,
  );
  const md = newTr?.metadata as Json;
  check(
    'transition metadata names the lead, membership, classification, suggestion and the modification',
    md?.actorUserId === p1.userId &&
      md?.careTeamMemberId === m1 &&
      md?.classificationId === dom2.id &&
      md?.suggestedState === 'reverse' &&
      md?.suggestedBy === 'rules' &&
      md?.modifiedSuggestion === true &&
      Bun.deepEquals(md?.modifiedDomains, ['liver']) &&
      md?.via === 'physician_confirm',
    md,
  );
  drows = await dstate(dadId);
  check('eight domain rows', drows.length === 8 && c1.domains.length === 8, drows.length);
  let allMatch = true;
  for (const row of drows) {
    const res = c1.domains.find((x: Json) => x.id === row.id);
    const expect =
      row.domain === 'liver' ? { status: 'restore', score: 2 } : clsDomains[row.domain];
    const ok =
      res &&
      res.profile_id === dadId &&
      res.domain === row.domain &&
      res.status === row.status &&
      res.score === row.score &&
      res.baseline_status === row.baseline_status &&
      res.status_90d === row.status_90d &&
      res.goal_status === row.goal_status &&
      res.set_by === row.set_by &&
      iso(res.set_at) === iso(row.set_at) &&
      row.status === expect.status &&
      row.score === expect.score &&
      row.set_by === 'clinician' &&
      row.baseline_status === (row.status === 'insufficient_data' ? null : row.status);
    if (!ok) {
      allMatch = false;
      console.log('    mismatch', row.domain, JSON.stringify({ row, res, expect }).slice(0, 400));
    }
  }
  check(
    'every domain: response = row = classification (liver = the lead’s change), set_by clinician, baseline = confirmed status (null only for insufficient_data)',
    allMatch,
  );
  check(
    'liver is the lead’s value, not the engine’s',
    drows.find((x) => x.domain === 'liver')?.status === 'restore' &&
      clsDomains.liver.status !== 'restore',
  );
  const dts = await dtrans(dadId);
  check(
    'one rro_domain_transition per domain, from null, source clinician, with the reason',
    dts.length === 8 &&
      dts.every(
        (t) => t.from_status === null && t.source === 'clinician' && t.reason === reason1,
      ) &&
      dts.every((t) => drows.find((x) => x.domain === t.domain)?.status === t.to_status),
    dts.length,
  );
  const snapAfter = await snapshot([dadId]);
  check('care_team_member unchanged', Bun.deepEquals(snapAfter.team, snapBefore.team));
  check(
    'only this profile changed: other profiles’ five tables identical',
    Bun.deepEquals(await snapshot([mumId, goneId, selfA, selfB]), othersBefore),
  );
  check(
    'rro_classifications row untouched (read-only for the confirm)',
    Bun.deepEquals(
      (await ai`SELECT * FROM rro_classifications WHERE id = ${dom2.id}::uuid`)[0],
      domRow,
    ),
  );
  const baselinesAfterFirst = Object.fromEntries(drows.map((x) => [x.domain, x.baseline_status]));
  const nullBaselineDomain = drows.find((x) => x.baseline_status === null)?.domain as
    | string
    | undefined;
  check(
    'this fixture leaves at least one domain without evidence (insufficient_data, baseline NULL)',
    Boolean(nullBaselineDomain),
    baselinesAfterFirst,
  );

  // ── 6. Double confirm, then a second confirm with different statuses ────────
  console.log('\n[ 6. double confirm = 409; second confirm moves status, never baseline ]');
  const s6 = await snapshot(withTracked);
  r = await confirm(p1.token, dadId, {
    state: 'reverse',
    classificationId: dom2.id,
    domains: [{ domain: 'liver', status: 'restore', score: 2 }],
    reason: reason1,
  });
  check(
    'identical second confirm -> 409 NOTHING_TO_CONFIRM',
    r.status === 409 && r.body?.error?.code === 'NOTHING_TO_CONFIRM',
    r,
  );
  check('and it changed nothing', Bun.deepEquals(await snapshot(withTracked), s6));

  const reason2 = 'Metabolic improving; gut resolved; cardiovascular now measured.';
  const second = [
    { domain: 'metabolic', status: 'restore', score: 2 },
    { domain: 'gut', status: 'optimise', score: 0 },
    ...(nullBaselineDomain ? [{ domain: nullBaselineDomain, status: 'optimise', score: 1 }] : []),
  ];
  const trBefore2 = (await trans(dadId)).length;
  const dtBefore2 = (await dtrans(dadId)).length;
  const prior = Object.fromEntries((await dstate(dadId)).map((x) => [x.domain, x]));
  r = await confirm(p1.token, dadId, { state: 'reverse', domains: second, reason: reason2 });
  check(
    'second confirm, same stage, different statuses -> 200, stateChanged false, transitionId null',
    r.status === 200 && r.body.data.stateChanged === false && r.body.data.transitionId === null,
    r,
  );
  check(
    'no new rro_transition row (the stage did not move)',
    (await trans(dadId)).length === trBefore2,
  );
  const now2 = Object.fromEntries((await dstate(dadId)).map((x) => [x.domain, x]));
  check(
    'statuses changed as the lead said',
    now2.metabolic.status === 'restore' &&
      now2.metabolic.score === 2 &&
      now2.gut.status === 'optimise' &&
      now2.gut.score === 0,
  );
  check(
    'baseline of metabolic and gut UNCHANGED (first confirmed status kept)',
    now2.metabolic.baseline_status === prior.metabolic.baseline_status &&
      now2.metabolic.baseline_status !== now2.metabolic.status &&
      now2.gut.baseline_status === prior.gut.baseline_status &&
      now2.gut.baseline_status !== now2.gut.status,
    {
      m: [prior.metabolic.baseline_status, now2.metabolic.status],
      g: [prior.gut.baseline_status, now2.gut.status],
    },
  );
  check(
    'all eight baselines identical to after the first confirm except the one that had none',
    Object.entries(baselinesAfterFirst).every(([d, b]) =>
      d === nullBaselineDomain ? true : now2[d].baseline_status === b,
    ),
  );
  if (nullBaselineDomain) {
    check(
      'a domain with no baseline gets it at the first confirm that gives it a real status',
      now2[nullBaselineDomain].baseline_status === 'optimise' &&
        now2[nullBaselineDomain].status === 'optimise',
    );
  }
  const dt2 = await dtrans(dadId);
  check(
    'exactly one domain transition per changed domain, from the previous status',
    dt2.length === dtBefore2 + second.length &&
      dt2
        .slice(dtBefore2)
        .every(
          (t) =>
            t.source === 'clinician' &&
            t.reason === reason2 &&
            t.from_status === prior[t.domain].status,
        ),
    dt2.length - dtBefore2,
  );
  check(
    'untouched domains are byte-identical',
    Object.keys(prior)
      .filter((d) => !second.some((x) => x.domain === d))
      .every((d) => Bun.deepEquals(prior[d], now2[d])),
  );

  // ── 7. Suggestion rules and a confirm that answers a suggestion ─────────────
  console.log('\n[ 7. suggestion semantics, confirm to the next stage ]');
  r = await hmac(UP, 'POST', '/internal/rro-state/suggestion', {
    ...sugBody,
    suggestedState: 'reverse',
  });
  check(
    'suggestion equal to the current stage: 200 recorded=false same_as_current',
    r.status === 200 && r.body.data.recorded === false && r.body.data.reason === 'same_as_current',
    r,
  );
  st = await stateRow(dadId);
  check(
    'and it recorded and cleared nothing',
    st.suggested_state === null && st.suggested_by === null,
  );
  r = await hmac(UP, 'POST', '/internal/rro-state/suggestion', {
    ...sugBody,
    suggestedState: 'restore',
    rationale: 'Metabolic and gut improving',
  });
  check(
    'suggestion reverse -> restore: recorded',
    r.status === 200 && r.body.data.recorded === true,
    r,
  );
  st = await stateRow(dadId);
  check(
    'rro_state holds it; stage still reverse',
    st.suggested_state === 'restore' &&
      st.suggested_classification_id === dom2.id &&
      st.suggested_rationale === 'Metabolic and gut improving' &&
      st.current_state === 'reverse',
  );
  r = await hmac(UP, 'POST', '/internal/rro-state/suggestion', {
    ...sugBody,
    suggestedState: 'reverse',
  });
  check(
    'a same-as-current suggestion does not clear the pending restore one',
    (await stateRow(dadId)).suggested_state === 'restore',
  );

  r = await confirm(p1.token, dadId, { state: 'restore', reason: 'Agree: restore stage reached.' });
  check(
    'confirm reverse -> restore (suggestion unmodified) -> 200',
    r.status === 200 &&
      r.body.data.stateChanged === true &&
      r.body.data.previousState === 'reverse',
    r,
  );
  const tr3 = (await trans(dadId)).find((t) => t.id === r.body.data.transitionId);
  check(
    'transition: reverse -> restore, clinician, metadata modifiedSuggestion false, cites the suggestion',
    tr3?.to_state === 'restore' &&
      tr3?.source === 'clinician' &&
      (tr3.metadata as Json).modifiedSuggestion === false &&
      (tr3.metadata as Json).suggestedState === 'restore' &&
      (tr3.metadata as Json).classificationId === dom2.id,
    tr3,
  );
  check(
    'suggestion cleared; domain rows untouched by a state-only confirm',
    (await stateRow(dadId)).suggested_state === null &&
      Bun.deepEquals(Object.fromEntries((await dstate(dadId)).map((x) => [x.domain, x])), now2),
  );

  r = await hmac(UP, 'POST', '/internal/rro-state/suggestion', {
    ...sugBody,
    suggestedState: 'optimise',
  });
  check(
    'suggestion restore -> optimise recorded',
    r.status === 200 && r.body.data.recorded === true,
  );
  const t7 = (await trans(dadId)).length;
  r = await confirm(p1.token, dadId, { state: 'restore', reason: 'Not yet: staying in restore.' });
  check(
    'lead rejects the suggestion by confirming the CURRENT stage: 200, no transition row, suggestion cleared',
    r.status === 200 &&
      r.body.data.stateChanged === false &&
      r.body.data.transitionId === null &&
      (await trans(dadId)).length === t7 &&
      (await stateRow(dadId)).suggested_state === null,
    r,
  );
  r = await confirm(p1.token, dadId, { state: 'restore', reason: 'again' });
  check('and confirming it once more is a 409', r.status === 409, r);

  // ── 8. Lead changes: the old lead loses the right, the new one has it ───────
  console.log('\n[ 8. transfer of the lead ]');
  r = await http(UP, 'PATCH', `/profiles/${dadId}/care-team/${m2}`, p1.token, {
    transfer_lead: true,
  });
  check(
    'lead transfers the lead role to the member',
    r.status === 200 && r.body.data.is_lead === true,
    r,
  );
  r = await confirm(p1.token, dadId, { state: 'reverse', reason: 'old lead' });
  check('former lead (now a member) -> 403', r.status === 403, r);
  r = await confirm(p2.token, dadId, {
    state: 'reverse',
    reason: 'Regression seen on repeat labs; stepping back.',
  });
  check(
    'new lead: restore -> reverse (fallback) -> 200',
    r.status === 200 &&
      r.body.data.rroState.current_state === 'reverse' &&
      r.body.data.previousState === 'restore',
    r,
  );
  const trLast = (await trans(dadId)).find((t) => t.id === r.body.data.transitionId);
  check(
    'that transition names the NEW lead',
    (trLast?.metadata as Json)?.actorUserId === p2.userId &&
      (trLast?.metadata as Json)?.careTeamMemberId === m2,
    trLast?.metadata,
  );
  const e4 =
    await core`SELECT count(*)::int AS n FROM rro_transition WHERE source = 'ai_classifier' AND created_at > ${t0}`;
  check('4.4 again at the end of the suite: 0 ai_classifier transitions', e4[0]?.n === 0);
  const allSources =
    await core`SELECT DISTINCT source FROM rro_transition WHERE profile_id = ANY(${withTracked}::uuid[]) AND created_at > ${t0}`;
  check(
    'every transition of this run is system or clinician',
    allSources.every((x) => ['system', 'clinician'].includes(x.source as string)),
    allSources,
  );

  // ── 9. PHI audit ─────────────────────────────────────────────────────────────
  console.log('\n[ 9. phi_access_log ]');
  await Bun.sleep(600);
  for (const [pid, label] of [
    [dadId, 'dad'],
    [mumId, 'mum'],
    [goneId, 'gone'],
  ] as const) {
    const expected = auditCalls[pid] ?? [];
    const rowsAudit =
      await core`SELECT * FROM phi_access_log WHERE profile_id = ${pid}::uuid AND action = 'rro.confirm' ORDER BY occurred_at`;
    const ok =
      rowsAudit.length === expected.length &&
      [...rowsAudit.map((x) => x.status_code)].sort().join() ===
        expected
          .map((x) => x.status)
          .sort()
          .join() &&
      rowsAudit.every(
        (x) =>
          x.success === x.status_code < 400 &&
          x.method === 'POST' &&
          x.path === `/profiles/${pid}/rro-state/confirm` &&
          x.resource_type === 'rro_state',
      );
    check(
      `${label}: one phi_access_log row per call (success and refusals), status and success consistent`,
      ok,
      {
        expected: expected.map((x) => x.status),
        got: rowsAudit.map((x) => [x.status_code, x.success]),
      },
    );
  }
  const dadAudit =
    await core`SELECT * FROM phi_access_log WHERE profile_id = ${dadId}::uuid AND action = 'rro.confirm' AND status_code = 200`;
  check(
    'successful confirms are attributed to the leads',
    dadAudit.length >= 4 &&
      dadAudit.every((x) => x.success === true && x.actor_role === 'provider'),
    dadAudit.length,
  );

  // ── 10. ai-content unreachable ───────────────────────────────────────────────
  console.log('\n[ 10. ai-content unreachable -> 502, nothing changes ]');
  if (!DEAD) {
    console.log('  (skipped: UP_DEAD_AI_URL not set)');
  } else {
    const s10 = await snapshot(withTracked);
    r = await http(DEAD, 'POST', `/profiles/${dadId}/rro-state/confirm`, p2.token, {
      state: 'reverse',
      classificationId: dom2.id,
      domains: [{ domain: 'liver', status: 'optimise', score: 0 }],
      reason: 'dead ai-content',
    });
    check(
      'classificationId cited while ai-content is down -> 502 AI_CONTENT_UNAVAILABLE',
      r.status === 502 && r.body?.error?.code === 'AI_CONTENT_UNAVAILABLE',
      r,
    );
    check('nothing changed', Bun.deepEquals(await snapshot(withTracked), s10));
  }
} finally {
  const pids = profileIds.filter(Boolean);
  if (pids.length) {
    await ai`DELETE FROM rro_classifications WHERE profile_id = ANY(${pids}::uuid[])`.catch(
      () => {},
    );
    await ai`DELETE FROM intake_submissions WHERE profile_id = ANY(${pids}::uuid[])`.catch(
      () => {},
    );
  }
  if (createdRoleId) {
    const authDb = postgres(process.env.AUTH_DATABASE_URL as string);
    await authDb`DELETE FROM user_roles WHERE role_id = ${createdRoleId}::uuid`.catch(() => {});
    await authDb`DELETE FROM role_permissions WHERE role_id = ${createdRoleId}::uuid`.catch(
      () => {},
    );
    await authDb`DELETE FROM roles WHERE id = ${createdRoleId}::uuid`.catch(() => {});
    await authDb.end();
  }
  await ai.end();
  await core.end();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
