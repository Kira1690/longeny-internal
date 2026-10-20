/**
 * Self profile is unique (V-W13-9, G114), framework section 12 step 1 / Week 7 tenancy, diagram
 * "1 Sign up & consent", under the testing improvement principle (prep/testing/README.md): zero
 * mock, zero stub, zero seeding.
 *
 * G114: duplicate self profiles appeared when more than one user-provider instance consumed the
 * registration event. This suite REPRODUCES that situation for real: it starts a SECOND
 * user-provider instance (a real process on its own port, same database, same Redis channel) and
 * registers accounts through auth-service, so both instances consume every user.registered event.
 *
 * Covered:
 *  - real registration -> exactly one active self profile per account (DB), one users row, one
 *    rro_state, one creation transition, one processed_events row, one onboarding_state;
 *  - a concurrent API storm against both instances for a fresh account -> still one;
 *  - the SAME registration event published again through the real publisher (same event id) and an
 *    event for the same account with a NEW event id -> no second profile, nothing else duplicated;
 *  - the index profiles_one_active_self_idx exists, is partial and unique; constraint probes
 *    (commented SQL): a second active self is refused, two inactive + one active are allowed, an
 *    inactive one cannot be reactivated beside an active one, a retired self may be followed by a
 *    new one and the API then serves the new one; non-self profiles are unlimited;
 *  - negatives: 401, revoked token (real logout), cross-tenant self id as active profile (404),
 *    self relation via POST /profiles (400), 429 on the profiles limiter.
 *
 * Run (ports of the V-W13-9 run; peers via env):
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3281 TEST_BASE_URL=http://localhost:3282 \
 *     bun run apps/user-provider-service/test/self-profile-unique.e2e.ts
 * Optional: SELF_UNIQUE_SECOND_PORT (default 3195) for the second instance this suite starts and
 * stops (only its own pid).
 */
import { EventPublisher } from '@longeny/events';
import { EVENT_NAMES, type EventEnvelope } from '@longeny/types';
import Redis from 'ioredis';
import {
  http,
  AUTH,
  type Account,
  type Json,
  UP,
  check,
  clearRateLimit,
  expectRevoked,
  finish,
  onCleanup,
  register,
  requireServices,
  section,
  core as sql,
  userRowId,
  waitFor,
} from '../../../testing/real-api.js';

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
]);

const redisUrl = `redis://${process.env.REDIS_PASSWORD ? `:${process.env.REDIS_PASSWORD}@` : ''}${process.env.REDIS_HOST ?? 'localhost'}:${process.env.REDIS_PORT ?? '6379'}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── A second user-provider instance: the situation that produced G114 ─────────
section('setup: a second real user-provider instance on the same database and Redis');
const SECOND_PORT = Number(process.env.SELF_UNIQUE_SECOND_PORT ?? 3195);
const UP2 = `http://localhost:${SECOND_PORT}`;
const second = Bun.spawn(['bun', 'run', 'src/index.ts'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: { ...process.env, USER_PROVIDER_SERVICE_PORT: String(SECOND_PORT) },
  stdout: 'ignore',
  stderr: 'ignore',
});
onCleanup(async () => {
  second.kill(); // this process only
});
let up2Healthy = false;
for (let i = 0; i < 30 && !up2Healthy; i++) {
  await sleep(1000);
  try {
    const h = await fetch(`${UP2}/health`);
    up2Healthy = h.ok && (await h.text()).includes('user-provider-service');
  } catch {}
}
check('second user-provider instance is healthy', up2Healthy, UP2);
if (!up2Healthy) await finish();
await sleep(1500); // let its Redis subscription attach

// Listen on the real channel so the exact registration envelope can be replayed later.
const seen = new Map<string, EventEnvelope>(); // credentialId -> user.registered envelope
const tap = new Redis(redisUrl);
await tap.subscribe('longeny:events');
tap.on('message', (_c, msg) => {
  try {
    const env = JSON.parse(msg) as EventEnvelope;
    if (env.eventType === EVENT_NAMES.USER_REGISTERED)
      seen.set((env.payload as Json).credentialId, env);
  } catch {}
});
onCleanup(async () => {
  await tap.quit();
});
const publisher = new EventPublisher(redisUrl, 'self-profile-unique-suite');
onCleanup(async () => {
  await publisher.disconnect();
});

interface SelfFacts {
  userId: string;
  active: Json[];
  all: Json[];
  users: number;
  userProfiles: number;
  rroState: number;
  creationTransitions: number;
  onboarding: number;
  processed: number;
}
async function facts(a: Account): Promise<SelfFacts> {
  const userId = await userRowId(a.credentialId);
  const all = await sql`SELECT * FROM profiles WHERE account_user_id = ${userId}::uuid AND is_self`;
  const active = all.filter((p) => p.status === 'active');
  const ids = all.map((p) => p.id as string);
  const env = seen.get(a.credentialId);
  const count = async (q: Promise<Json[]>) => Number((await q)[0].n);
  return {
    userId,
    active,
    all,
    users: await count(
      sql`SELECT count(*)::int n FROM users WHERE auth_id = ${a.credentialId}::uuid`,
    ),
    userProfiles: await count(
      sql`SELECT count(*)::int n FROM user_profiles WHERE user_id = ${userId}::uuid`,
    ),
    rroState: await count(
      sql`SELECT count(*)::int n FROM rro_state WHERE profile_id = ANY(${ids}::uuid[])`,
    ),
    creationTransitions: await count(
      sql`SELECT count(*)::int n FROM rro_transition WHERE profile_id = ANY(${ids}::uuid[]) AND from_state IS NULL`,
    ),
    onboarding: await count(
      sql`SELECT count(*)::int n FROM onboarding_state WHERE user_id = ${userId}::uuid`,
    ),
    processed: env
      ? await count(
          sql`SELECT count(*)::int n FROM processed_events WHERE event_id = ${env.correlationId}::uuid`,
        )
      : -1,
  };
}
/** Wait until the registration has been consumed (onboarding seeded), then let both instances settle. */
async function settled(a: Account): Promise<SelfFacts> {
  await waitFor(
    () => facts(a).catch(() => null as unknown as SelfFacts),
    (f) => !!f && f.onboarding >= 1 && f.processed >= 1,
    15000,
  );
  await sleep(1500); // the slower instance must have finished too
  return facts(a);
}

// ── 1. Real registration with two consumers ──────────────────────────────────
section('1. registration consumed by TWO instances creates exactly one self profile');
const accounts: Account[] = [];
for (let i = 0; i < 6; i++) accounts.push(await register(`su${i}`, 'selfu'));
for (const a of accounts) {
  const f = await settled(a);
  check(`${a.label}: one registration event captured on the bus`, seen.has(a.credentialId));
  check(`${a.label}: exactly ONE active self profile`, f.active.length === 1, f.active.length);
  check(`${a.label}: no other self profile row (active or not)`, f.all.length === 1, f.all.length);
  check(
    `${a.label}: one users row, one user_profiles row`,
    f.users === 1 && f.userProfiles === 1,
    f,
  );
  check(
    `${a.label}: one rro_state, one creation transition for the self profile`,
    f.rroState === 1 && f.creationTransitions === 1,
    f,
  );
  check(
    `${a.label}: one onboarding_state row, one processed_events row for the event`,
    f.onboarding === 1 && f.processed === 1,
    f,
  );
  const p = f.active[0];
  check(
    `${a.label}: self profile fields (relation self, name from registration, status active)`,
    p.relation === 'self' &&
      p.is_self === true &&
      p.status === 'active' &&
      p.first_name === a.label,
    p,
  );
  const [onb] =
    await sql`SELECT profile_id FROM onboarding_state WHERE user_id = ${f.userId}::uuid`;
  check(
    `${a.label}: the onboarding intake belongs to that same self profile`,
    onb.profile_id === p.id,
    onb,
  );
}

section('1b. both instances serve the same single self profile through the API');
for (const a of accounts.slice(0, 3)) {
  const f = await facts(a);
  const r1 = await http('GET', '/profiles', a.token);
  const r2 = await http('GET', '/profiles', a.token, undefined, UP2);
  const selfs1 = (r1.body?.data ?? []).filter((p: Json) => p.is_self);
  const selfs2 = (r2.body?.data ?? []).filter((p: Json) => p.is_self);
  check(
    `${a.label}: GET /profiles on instance 1 and 2 -> 200, one is_self, same id as the DB row`,
    r1.status === 200 &&
      r2.status === 200 &&
      selfs1.length === 1 &&
      selfs2.length === 1 &&
      selfs1[0].id === f.active[0].id &&
      selfs2[0].id === f.active[0].id,
    { r1: r1.status, r2: r2.status, db: f.active[0].id },
  );
}

// ── 2. Concurrent storm on a fresh account ───────────────────────────────────
section('2. a concurrent API storm across both instances while the event is still being consumed');
const storm = await register('storm', 'selfu');
const calls = Array.from({ length: 24 }, (_, i) =>
  http('GET', '/profiles', storm.token, undefined, i % 2 ? UP2 : UP),
);
const results = await Promise.all(calls);
check(
  'storm: every call answered 200',
  results.every((r) => r.status === 200),
  results.map((r) => r.status),
);
const stormIds = new Set(results.map((r) => (r.body?.data ?? []).find((p: Json) => p.is_self)?.id));
const sf = await settled(storm);
check(
  'storm: every call saw the same self profile id',
  stormIds.size === 1 && stormIds.has(sf.active[0]?.id),
  [...stormIds],
);
check(
  'storm: exactly one self profile row, one rro_state, one creation transition',
  sf.all.length === 1 && sf.rroState === 1 && sf.creationTransitions === 1,
  sf,
);

// ── 3. Replay through the real consumer path ─────────────────────────────────
section(
  '3. the same registration event published again does nothing; a retried event with a new id creates no second',
);
const base = accounts[0];
const before = await facts(base);
const [obBefore] =
  await sql`SELECT updated_at, step_data, completed_steps FROM onboarding_state WHERE user_id = ${before.userId}::uuid`;
const [pBefore] =
  await sql`SELECT updated_at FROM profiles WHERE id = ${before.active[0].id}::uuid`;
const env = seen.get(base.credentialId) as EventEnvelope;
await publisher.publish(EVENT_NAMES.USER_REGISTERED, env.payload, env.correlationId); // same event id
await sleep(2500);
const afterSame = await facts(base);
check(
  'replay (same event id): still one self profile, same id',
  afterSame.all.length === 1 && afterSame.active[0].id === before.active[0].id,
  afterSame.all.length,
);
check(
  'replay (same event id): users, rro_state, transitions, onboarding, processed_events unchanged',
  afterSame.users === 1 &&
    afterSame.rroState === 1 &&
    afterSame.creationTransitions === 1 &&
    afterSame.onboarding === 1 &&
    afterSame.processed === 1,
  afterSame,
);
const [obAfter] =
  await sql`SELECT updated_at, step_data, completed_steps FROM onboarding_state WHERE user_id = ${before.userId}::uuid`;
const [pAfter] = await sql`SELECT updated_at FROM profiles WHERE id = ${before.active[0].id}::uuid`;
check(
  'replay: the onboarding row and the profile row were not rewritten',
  String(obAfter.updated_at) === String(obBefore.updated_at) &&
    JSON.stringify(obAfter.step_data) === JSON.stringify(obBefore.step_data) &&
    String(pAfter.updated_at) === String(pBefore.updated_at),
  { obBefore, obAfter },
);
await publisher.publish(EVENT_NAMES.USER_REGISTERED, env.payload); // new event id, same account
await sleep(2500);
const afterNew = await facts(base);
check(
  'retried event (new event id): still one self profile, same id',
  afterNew.all.length === 1 && afterNew.active[0].id === before.active[0].id,
  afterNew.all.length,
);
check(
  'retried event: one users row, one rro_state, one creation transition, one onboarding',
  afterNew.users === 1 &&
    afterNew.rroState === 1 &&
    afterNew.creationTransitions === 1 &&
    afterNew.onboarding === 1,
  afterNew,
);

// ── 4. The index and its semantics ───────────────────────────────────────────
section('4. profiles_one_active_self_idx (constraint probes: direct SQL, commented)');
const [idx] =
  await sql`SELECT indexdef FROM pg_indexes WHERE indexname = 'profiles_one_active_self_idx'`;
check(
  'the index exists, is UNIQUE, on (account_user_id), partial on is_self AND status = active',
  !!idx &&
    /UNIQUE/.test(idx.indexdef) &&
    /account_user_id/.test(idx.indexdef) &&
    /is_self/.test(idx.indexdef) &&
    /'active'/.test(idx.indexdef),
  idx,
);
const [dupAccounts] = await sql`
  SELECT count(*)::int n FROM (SELECT 1 FROM profiles WHERE is_self AND status = 'active'
    GROUP BY account_user_id HAVING count(*) > 1) s`;
check('no account in this database has two active self profiles', dupAccounts.n === 0, dupAccounts);

const probe = accounts[1];
const pf = await facts(probe);
const S = pf.active[0].id as string;
const acct = pf.userId;
const insertSelf = (status: 'active' | 'inactive') =>
  sql`INSERT INTO profiles (account_user_id, relation, is_self, first_name, status)
      VALUES (${acct}::uuid, 'self', true, 'Probe', ${status}) RETURNING id`;
const probeIds: string[] = [];
onCleanup(async () => {
  if (probeIds.length) await sql`DELETE FROM profiles WHERE id = ANY(${probeIds}::uuid[])`;
  await sql`UPDATE profiles SET status = 'active' WHERE id = ${S}::uuid`;
});

// Probe a: a second ACTIVE self profile for the same account is refused by the index.
let code = '';
let cname = '';
try {
  const r = await insertSelf('active');
  probeIds.push(r[0].id);
} catch (e) {
  code = (e as Json).code;
  cname = (e as Json).constraint_name ?? (e as Json).constraint ?? '';
}
check(
  'probe a: INSERT of a second active self profile -> 23505 on profiles_one_active_self_idx',
  code === '23505' && cname === 'profiles_one_active_self_idx',
  { code, cname },
);
const [still] =
  await sql`SELECT count(*)::int n FROM profiles WHERE account_user_id = ${acct}::uuid AND is_self AND status = 'active'`;
check('probe a: nothing was written (still one active self)', still.n === 1, still);

// Probe b: two inactive + one active are allowed (the index covers active rows only).
try {
  probeIds.push((await insertSelf('inactive'))[0].id, (await insertSelf('inactive'))[0].id);
  const [n] =
    await sql`SELECT count(*)::int total, count(*) FILTER (WHERE status = 'active')::int act FROM profiles WHERE account_user_id = ${acct}::uuid AND is_self`;
  check(
    'probe b: two inactive self rows beside the active one are allowed (3 rows, 1 active)',
    n.total === 3 && n.act === 1,
    n,
  );
} catch (e) {
  check('probe b: two inactive self rows beside the active one are allowed', false, String(e));
}

// Probe c: an inactive self profile cannot be reactivated beside an active one.
code = '';
try {
  await sql`UPDATE profiles SET status = 'active' WHERE id = ${probeIds[0]}::uuid`;
} catch (e) {
  code = (e as Json).code;
}
check(
  'probe c: reactivating an inactive self beside an active one -> 23505',
  code === '23505',
  code,
);

// Probe d: retire the self profile (the API cannot; this is what the dedupe migration does), then a
// new active self is allowed and the API serves it.
await sql`UPDATE profiles SET status = 'inactive' WHERE id = ${S}::uuid`;
let newSelf = '';
try {
  newSelf = (await insertSelf('active'))[0].id;
  probeIds.push(newSelf);
} catch (e) {
  check(
    'probe d: a new active self after the previous one was retired is allowed',
    false,
    String(e),
  );
}
check('probe d: a new active self after the previous one was retired is allowed', !!newSelf);
await clearRateLimit('profiles', probe.credentialId);
const served = await http('GET', '/profiles', probe.token);
const servedSelfs = (served.body?.data ?? []).filter((p: Json) => p.is_self);
check(
  'probe d: GET /profiles returns exactly the new active self (the retired and inactive ones are hidden)',
  served.status === 200 && servedSelfs.length === 1 && servedSelfs[0].id === newSelf,
  { status: served.status, selfs: servedSelfs.map((p: Json) => p.id), newSelf },
);
const afterD =
  await sql`SELECT count(*)::int n FROM profiles WHERE account_user_id = ${acct}::uuid AND is_self`;
check('probe d: the API did not create another self profile', afterD[0].n === 4, afterD);
// restore the fixture: the new self is retired, the original active again
await sql`UPDATE profiles SET status = 'inactive' WHERE id = ${newSelf}::uuid`;
await sql`UPDATE profiles SET status = 'active' WHERE id = ${S}::uuid`;

// Probe e: the index does not touch non-self profiles.
section('4b. non-self profiles are unaffected');
await clearRateLimit('profiles', probe.credentialId);
const made: number[] = [];
for (let i = 0; i < 3; i++) {
  const r = await http('POST', '/profiles', probe.token, {
    relation: 'father',
    firstName: `Dep${i}x`,
  });
  made.push(r.status);
}
check(
  'three non-self profiles created through POST /profiles -> 201 x3',
  made.every((s) => s === 201),
  made,
);
const rSelf = await http('POST', '/profiles', probe.token, {
  relation: 'self',
  firstName: 'Again',
});
check('POST /profiles relation self when one exists -> 400', rSelf.status === 400, rSelf.body);
const [selfNow] =
  await sql`SELECT count(*)::int n FROM profiles WHERE account_user_id = ${acct}::uuid AND is_self AND status = 'active'`;
check('still one active self after those calls', selfNow.n === 1, selfNow);

// ── 5. Negatives on the route that resolves the self profile ─────────────────
section('5. negatives: GET /profiles resolves the self profile');
const noTok = await http('GET', '/profiles', null);
check('no token -> 401', noTok.status === 401, noTok.body);
await expectRevoked(accounts[2], 'GET', '/profiles');
const other = accounts[3];
const otherSelf = (await facts(other)).active[0].id as string;
await clearRateLimit('profiles', probe.credentialId);
const cross = await http('GET', `/profiles/${otherSelf}`, probe.token);
check("cross-tenant: another account's self profile id -> 404", cross.status === 404, cross.body);
const crossHdr = await http('GET', '/profiles', probe.token, undefined, UP, {
  'X-Active-Profile-Id': otherSelf,
});
check(
  "cross-tenant: another account's self id as X-Active-Profile-Id never exposes it",
  !JSON.stringify(crossHdr.body).includes(otherSelf),
  crossHdr.status,
);
const bad = await http('GET', '/profiles/not-a-uuid', probe.token);
check('malformed profile id -> 400', bad.status === 400, bad.body);

section('5b. rate limit: 429 on the profiles limiter (120 per minute per account)');
const lim = accounts[4];
await clearRateLimit('profiles', lim.credentialId);
let got429 = 0;
let okCount = 0;
for (let i = 0; i < 130; i++) {
  const r = await http('GET', '/profiles', lim.token);
  if (r.status === 200) okCount++;
  if (r.status === 429) {
    got429++;
    break;
  }
}
check('the 121st request in a minute -> 429', got429 === 1 && okCount === 120, { okCount, got429 });
await clearRateLimit('profiles', lim.credentialId);

await finish();
