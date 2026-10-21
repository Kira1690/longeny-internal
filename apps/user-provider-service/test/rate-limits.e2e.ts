/**
 * Rate limits (V-W13-7), under the testing improvement principle (prep/testing/README.md): zero
 * mock, zero stub, zero seeding.
 *
 * What it proves, against PRODUCTION limits:
 *   1. coverage: every route of user-provider, ai-content and auth that is not /health, /docs or an
 *      HMAC /internal route has a limiter, and the limiter on it is the registry's number
 *      (read from the compiled route table of each service, not from the route files);
 *   2. for each class of limiter, a representative route: requests 1..max answer normally, request
 *      max+1 is 429 with the product's error body, a Retry-After header and the X-RateLimit-*
 *      headers; the body carries no data of the account or the resource;
 *   3. limits are per account (a second account is untouched) or per address (a second address is
 *      untouched) as the class says;
 *   4. the window resets (a second user-provider instance started with LIMITS_WINDOW_MS=4000);
 *   5. exempt routes (/health, HMAC /internal) are not governed by the account limiters;
 *   6. a refused request changes nothing: one email for a repeated consent request, not eleven.
 *
 * The suite starts its OWN service instances without LIMITS_MULTIPLIER (the runner raises the
 * limits for every other suite) and with TRUSTED_PROXY_CIDRS empty (G42) and stops only the processes it started. Nothing is signed here:
 * accounts come from auth-service, the internal route is called with the real HMAC signature.
 *
 * Run:
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3301 TEST_BASE_URL=http://localhost:3302 \
 *     bun run apps/user-provider-service/test/rate-limits.e2e.ts
 * Needs auth-service, Postgres, Redis, Mailpit. Own instances use RL_PORT_BASE (default 3312) .. +3.
 */
import { resolve } from 'node:path';
import { LIMIT_POLICIES, type LimitName, resolveLimit } from '@longeny/middleware';
import {
  http,
  AUTH,
  type Json,
  MAILPIT,
  check,
  createProfile,
  finish,
  hmac,
  mailSearch,
  register,
  requireServices,
  section,
  core as sql,
  waitFor,
} from '../../../testing/real-api.js';

// This suite states PRODUCTION numbers: the runner's relaxation must not leak into its own arithmetic.
for (const k of Object.keys(process.env)) if (k.startsWith('LIMITS_')) delete process.env[k];

await requireServices([['auth', AUTH]]);
try {
  if (!(await fetch(`${MAILPIT}/api/v1/info`)).ok) throw new Error('not ok');
} catch (e) {
  console.error(`mailpit not reachable at ${MAILPIT}: ${e}`);
  process.exit(1);
}

const REPO = resolve(import.meta.dir, '../../..');
const BASE = Number(process.env.RL_PORT_BASE ?? 3312);
const PORTS = { up: BASE, upShort: BASE + 1, auth: BASE + 2, ai: BASE + 3 };
const URLS = Object.fromEntries(
  Object.entries(PORTS).map(([k, v]) => [k, `http://localhost:${v}`]),
);
const SHORT_WINDOW_MS = 4000;

/** The environment of a PRODUCTION-limits instance: no LIMITS_* at all, login limit at its default. */
function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k.startsWith('LIMITS_') || k === 'LOGIN_RATE_LIMIT_MAX') continue;
    env[k] = v;
  }
  // Trust no proxy either (the production default): the runner trusts loopback for the other
  // suites, and this one proves the budget follows the socket address, not a header.
  return { ...env, TRUSTED_PROXY_CIDRS: '', ...extra };
}

// ── own instances ────────────────────────────────────────────────────────────

const procs: Array<ReturnType<typeof Bun.spawn>> = [];
async function spawnService(dir: string, portVar: string, port: number, name: string, extra = {}) {
  const probe = await fetch(`http://localhost:${port}/health`).catch(() => null);
  if (probe) throw new Error(`port ${port} is already in use; set RL_PORT_BASE`);
  const proc = Bun.spawn(['bun', 'src/index.ts'], {
    cwd: resolve(REPO, 'apps', dir),
    env: cleanEnv({ [portVar]: String(port), ...extra }),
    stdout: 'ignore',
    stderr: 'ignore',
  });
  procs.push(proc);
  for (let i = 0; i < 40; i++) {
    await Bun.sleep(500);
    const r = await fetch(`http://localhost:${port}/health`).catch(() => null);
    if (r?.ok && (await r.text()).includes(name)) return;
  }
  throw new Error(`${name} did not become healthy on :${port}`);
}
const stopOwn = async () => {
  for (const p of procs) p.kill();
};
// A crash must not leave instances behind: they would hold the ports and keep consuming events.
process.on('exit', () => {
  for (const p of procs) p.kill();
});

section('setup: own instances with production limits');
await spawnService(
  'user-provider-service',
  'USER_PROVIDER_SERVICE_PORT',
  PORTS.up,
  'user-provider-service',
);
await spawnService(
  'user-provider-service',
  'USER_PROVIDER_SERVICE_PORT',
  PORTS.upShort,
  'user-provider-service',
  { LIMITS_WINDOW_MS: String(SHORT_WINDOW_MS) },
);
await spawnService('auth-service', 'AUTH_SERVICE_PORT', PORTS.auth, 'auth-service');
await spawnService('ai-content-service', 'AI_CONTENT_SERVICE_PORT', PORTS.ai, 'ai-content-service');
check('four own instances are healthy', procs.length === 4);

const uuid = () => crypto.randomUUID();
const UP = URLS.up;
const hdr = (r: { headers: Headers }, k: string) => r.headers.get(k);

/** Sends `max` requests expecting none to be refused, then one more expecting the 429. */
async function exhaust(
  label: string,
  max: number,
  send: (i: number) => Promise<{ status: number; body: Json; headers: Headers; text: string }>,
  extra?: { expectFirst?: (status: number) => boolean; used?: number },
) {
  const statuses: number[] = [];
  let last: Awaited<ReturnType<typeof send>> | null = null;
  // `used`: requests of this class the account already made while setting up.
  for (let i = 1; i <= max - (extra?.used ?? 0); i++) {
    last = await send(i);
    statuses.push(last.status);
  }
  check(
    `${label}: requests 1..${max} are not limited`,
    statuses.every((s) => s !== 429) && (extra?.expectFirst?.(statuses[0]) ?? true),
    statuses,
  );
  check(
    `${label}: request ${max} reports Remaining 0 and Limit ${max}`,
    hdr(last as { headers: Headers }, 'x-ratelimit-remaining') === '0' &&
      hdr(last as { headers: Headers }, 'x-ratelimit-limit') === String(max),
    last && [...last.headers.entries()].filter(([k]) => k.startsWith('x-ratelimit')),
  );
  const over = await send(max + 1);
  check(`${label}: request ${max + 1} is 429`, over.status === 429, over.status);
  check(
    `${label}: the 429 is the product's error body`,
    over.body?.success === false &&
      over.body?.error?.code === 'RATE_LIMITED' &&
      typeof over.body?.error?.message === 'string' &&
      Number.isInteger(over.body?.error?.details?.retryAfterSeconds) &&
      typeof over.body?.meta?.timestamp === 'string',
    over.body,
  );
  const retry = Number(hdr(over, 'retry-after'));
  check(
    `${label}: Retry-After is whole seconds and equals details.retryAfterSeconds`,
    Number.isInteger(retry) && retry >= 1 && retry === over.body?.error?.details?.retryAfterSeconds,
    { header: hdr(over, 'retry-after'), body: over.body?.error?.details },
  );
  check(
    `${label}: the 429 carries X-RateLimit-Limit ${max} and Remaining 0`,
    hdr(over, 'x-ratelimit-limit') === String(max) && hdr(over, 'x-ratelimit-remaining') === '0',
  );
  const again = await send(max + 2);
  check(`${label}: still refused inside the window`, again.status === 429, again.status);
  return over;
}

// ── 1. coverage and numbers, from the compiled route tables ────────────────────

section(
  '1. coverage: no public or account route without a limiter, and the numbers are the registry',
);
const ALLOWED_UNLIMITED = (path: string) =>
  path === '/health' || path === '/docs' || path === '/docs/json' || path.startsWith('/internal/');
for (const svc of ['user-provider', 'ai-content', 'auth']) {
  // Production environment for the child too: the numbers it prints are the production numbers.
  const out = await Bun.$`bun run scripts/audit-rate-limits.ts ${svc}`
    .cwd(REPO)
    .env(cleanEnv())
    .quiet()
    .text();
  const rows = out
    .split('\n')
    .filter((l) => l.includes('=>'))
    .map((l) => {
      const [left, right] = l.split('=>').map((x) => x.trim());
      const [method, path] = left.split(/\s+/);
      const lims = right === 'NONE' ? [] : right.split(' + ');
      return { method, path, lims };
    });
  const missing = rows.filter((r) => r.lims.length === 0 && !ALLOWED_UNLIMITED(r.path));
  check(`${svc}: ${rows.length} routes listed`, rows.length > 10, rows.length);
  check(
    `${svc}: every route outside /health, /docs and /internal has a limiter`,
    missing.length === 0,
    missing.map((m) => `${m.method} ${m.path}`),
  );
  const internal = rows.filter((r) => r.path.startsWith('/internal/'));
  check(
    `${svc}: ${internal.length} HMAC /internal routes carry no account limiter (exempt by design; only a per-service limiter, G157, is allowed)`,
    internal.length > 0 && internal.every((r) => r.lims.every((l) => /,service\]$/.test(l))),
    internal
      .filter((r) => r.lims.some((l) => !/,service\]$/.test(l)))
      .map((r) => `${r.method} ${r.path} ${r.lims}`),
  );
  // Every limiter printed must be a registry entry at the registry's production number.
  const wrong: string[] = [];
  const seen = new Set<string>();
  for (const r of rows)
    for (const l of r.lims) {
      const m = /^(.+)\[(\d+)\/(\d+)s,(ip|account|service)(,writes)?\]$/.exec(l);
      if (!m) {
        wrong.push(l);
        continue;
      }
      const [, name, max, windowS, by, writes] = m;
      seen.add(name);
      // The credential budget keeps its own knob (LOGIN_RATE_LIMIT_MAX, default 5 per 15 minutes).
      if (name === 'login') {
        if (max !== '5' || windowS !== '900') wrong.push(`login: table says ${l}`);
        continue;
      }
      if (!(name in LIMIT_POLICIES)) {
        wrong.push(`${name}: not in the registry`);
        continue;
      }
      const pol = resolveLimit(name as LimitName);
      if (
        pol.max !== Number(max) ||
        pol.windowMs !== Number(windowS) * 1000 ||
        pol.by !== by ||
        (pol.methods === 'writes') !== Boolean(writes)
      )
        wrong.push(`${name}: table says ${l}`);
    }
  check(
    `${svc}: every limiter on a route is the registry's production number`,
    wrong.length === 0,
    wrong,
  );
  check(`${svc}: ${seen.size} distinct limiters in use`, seen.size > 0, [...seen]);
}

// ── accounts: through the real routes ────────────────────────────────────────

section('2. accounts and a dependent profile through the real routes');
const A = await register('rlA', 'rlim'); // exhausts limits
const B = await register('rlB', 'rlim'); // must stay untouched
const dep = await createProfile(A.token, 'Meera');
check('a dependent profile exists', typeof dep.id === 'string', dep);
const absent = uuid();

// ── 3. per-class representatives (production instance) ───────────────────────

section('3a. write class (30/min): DELETE /profiles/{unknown}, per account');
{
  const res = await exhaust(
    'profiles.write',
    resolveLimit('profiles.write').max,
    () => http('DELETE', `/profiles/${absent}`, A.token, undefined, UP),
    { expectFirst: (s) => s === 404, used: 1 }, // the setup POST /profiles was the first write
  );
  check(
    '429 leaks nothing: no profile id, no email, no name in the body or headers',
    !res.text.includes(absent) &&
      !res.text.includes(A.email) &&
      !res.text.includes(dep.id) &&
      !res.text.includes('Meera') &&
      ![...res.headers.values()].some((v) => v.includes(A.email) || v.includes(dep.id)),
    res.text,
  );
  // per account: B's budget is its own
  const b = await http('DELETE', `/profiles/${absent}`, B.token, undefined, UP);
  check('a second account is not affected (404, not 429)', b.status === 404, b.status);
  check(
    'and its counter starts at its own count (Remaining 29)',
    hdr(b, 'x-ratelimit-remaining') === String(resolveLimit('profiles.write').max - 1),
    hdr(b, 'x-ratelimit-remaining'),
  );
  // the Redis key is per account and nothing else
  const key =
    await Bun.$`docker exec w7redis redis-cli GET ratelimit:profiles.write:account:${A.credentialId}`
      .quiet()
      .text();
  check('Redis holds the counter under the account key', Number(key.trim()) > 30, key.trim());
  const ttl = Number(
    (
      await Bun.$`docker exec w7redis redis-cli TTL ratelimit:profiles.write:account:${A.credentialId}`
        .quiet()
        .text()
    ).trim(),
  );
  check('the key carries a TTL no longer than the window', ttl > 0 && ttl <= 60, ttl);
}

section('3b. the other write limiters of Weeks 10-13 (30/min each)');
{
  const cases: Array<[LimitName, string, string, Json | undefined, number]> = [
    ['care-plans.write', 'POST', `/profiles/${absent}/care-plans/${absent}/archive`, {}, 403],
    ['care-team.write', 'DELETE', `/profiles/${absent}/care-team/${absent}`, undefined, 404],
    [
      'red-flags.write',
      'POST',
      `/profiles/${absent}/red-flags/${absent}/clear`,
      { note: 'x' },
      403,
    ],
    ['care-review.write', 'POST', `/profiles/${absent}/reassessments/${absent}/done`, {}, 403],
    [
      'health-map.write',
      'PUT',
      `/profiles/${absent}/health-map/goals/gut`,
      { target: 'optimise' },
      403,
    ],
  ];
  for (const [name, method, path, body, first] of cases) {
    const acct = await register(`rl-${name.replace(/\W/g, '')}`, 'rlim');
    const max = resolveLimit(name).max;
    await exhaust(name, max, () => http(method, path, acct.token, body, UP), {
      expectFirst: (s) => s === first,
    });
  }
  // A read on the same router is NOT spent by the write budget: methods 'writes' counts writes only.
  const acct = await register('rl-split', 'rlim');
  for (let i = 0; i < 31; i++)
    await http('DELETE', `/profiles/${absent}/care-team/${absent}`, acct.token, undefined, UP);
  const read = await http('GET', `/profiles/${absent}/care-team`, acct.token, undefined, UP);
  check(
    'a write budget that is spent does not refuse a read on the same router',
    read.status === 404,
    read.status,
  );
}

section('3c. read class (120/min), one representative: GET /profiles/{unknown}/care-team');
{
  const acct = await register('rl-read', 'rlim');
  await exhaust(
    'care-team (read)',
    resolveLimit('care-team').max,
    () => http('GET', `/profiles/${absent}/care-team`, acct.token, undefined, UP),
    { expectFirst: (s) => s === 404 },
  );
}

section('3d. emailing write (10/min): consent request, and a refused request sends nothing');
{
  const acct = await register('rl-consent', 'rlim');
  const kid = await createProfile(acct.token, 'Tara');
  const guardian = `guardian-${Date.now().toString(36)}@example.test`;
  const max = resolveLimit('consent-request').max;
  const over = await exhaust(
    'consent-request',
    max,
    () =>
      http('POST', `/profiles/${kid.id}/consent-verification`, acct.token, { email: guardian }, UP),
    { expectFirst: (s) => s === 201 },
  );
  check('the 429 names no address', !over.text.includes(guardian), over.text);
  const mails = await waitFor(
    () => mailSearch(`to:${guardian}`),
    (m) => m.length > 0,
    8000,
  );
  await Bun.sleep(500);
  const mailsLater = await mailSearch(`to:${guardian}`);
  check(
    'one email went to the guardian, not one per request (409s and the 429 send nothing)',
    mails.length === 1 && mailsLater.length === 1,
    { first: mails.length, later: mailsLater.length },
  );
  const rows =
    await sql`SELECT count(*)::int AS n FROM consent_verification WHERE profile_id = ${kid.id}::uuid`;
  check('one consent_verification row exists for the profile', rows[0].n === 1, rows);
}

section('3e. sensitive account route (5/min): GET /users/me/data-export');
{
  const acct = await register('rl-export', 'rlim');
  await exhaust(
    'users.sensitive',
    resolveLimit('users.sensitive').max,
    () => http('GET', '/users/me/data-export', acct.token, undefined, UP),
    { expectFirst: (s) => s === 200 || s === 202 },
  );
}

section('3f. AI class (10/min) on ai-content: POST /ai/kb/upload with a refused file type');
{
  const acct = await register('rl-ai', 'rlim');
  const send = async () => {
    // The controller refuses the type before reading the file: no model, no storage, no queue.
    const fd = new FormData();
    fd.append('file', new File(['x'], 'x.png', { type: 'image/png' }));
    const res = await fetch(`${URLS.ai}/ai/kb/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.token}` },
      body: fd,
    });
    const text = await res.text();
    let body: Json = text;
    try {
      body = JSON.parse(text);
    } catch {}
    return { status: res.status, body, headers: res.headers, text };
  };
  await exhaust('ai.generate', resolveLimit('ai.generate').max, send, {
    expectFirst: (s) => s === 400,
  });
  const other = await register('rl-ai2', 'rlim');
  const fd = new FormData();
  fd.append('file', new File(['x'], 'x.png', { type: 'image/png' }));
  const r = await fetch(`${URLS.ai}/ai/kb/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${other.token}` },
    body: fd,
  });
  check('a second account is not affected on the AI class either', r.status === 400, r.status);
}

section('3g. auth: per account (change-password 5/min) and per address (verify-email 20/min)');
{
  const acct = await register('rl-pw', 'rlim');
  await exhaust(
    'auth.change-password',
    resolveLimit('auth.change-password').max,
    () =>
      http(
        'POST',
        '/auth/change-password',
        acct.token,
        { currentPassword: 'definitely-wrong-1A!', newPassword: 'Another-Pass-1A!x' },
        URLS.auth,
      ),
    { expectFirst: (s) => s === 400 || s === 401 },
  );
  // G42 closed (V-W14-2): the per-address budget is keyed on the SOCKET address. The own auth
  // instance trusts no proxy (TRUSTED_PROXY_CIDRS is empty, the production default), so a caller's
  // X-Forwarded-For is a claim and changes nothing. Distinct real clients are distinct loopback
  // source addresses (127.0.0.0/8 is all local), the approach of testing/security-ratelimit.e2e.ts.
  const AUTH_V4 = URLS.auth.replace('localhost', '127.0.0.1');
  const forged = () => `203.0.113.${Math.floor(Math.random() * 250) + 1}`;
  const verify = (ip: string) =>
    http('POST', '/auth/verify-email', null, { token: 'not-a-real-token-value' }, AUTH_V4, {
      'X-Forwarded-For': ip,
    });
  const from = async (source: string, forgedFor: string) => {
    const p = Bun.spawn(
      [
        'curl',
        '-s',
        '--max-time',
        '15',
        '-o',
        '/dev/null',
        '-w',
        '%{http_code}',
        '--interface',
        source,
        '-X',
        'POST',
        '-H',
        'Content-Type: application/json',
        '-H',
        `X-Forwarded-For: ${forgedFor}`,
        '-d',
        JSON.stringify({ token: 'not-a-real-token-value' }),
        `${AUTH_V4}/auth/verify-email`,
      ],
      { stdout: 'pipe' },
    );
    return Number((await new Response(p.stdout).text()).trim());
  };
  const max = resolveLimit('auth.verify-email').max;
  const forgedSeen: string[] = [];
  const over = await exhaust('auth.verify-email', max, () => {
    // a fresh forged address on every request: the old rule would count each one separately
    const f = forged();
    forgedSeen.push(f);
    return verify(f);
  });
  check('rotating forged X-Forwarded-For from one socket still reaches 429', over.status === 429, {
    status: over.status,
  });
  check(
    'the per-address 429 names no address',
    !over.text.includes('127.0.0.1') && !forgedSeen.some((a) => over.text.includes(a)),
    over.text,
  );
  const realOther = `127.0.${20 + (Date.now() % 150)}.${(Date.now() % 240) + 2}`;
  const other = await from(realOther, forgedSeen[0] as string);
  check(
    'a second real source address is not affected (it has its own counter)',
    other !== 429 && other !== 0,
    { realOther, status: other },
  );
  const redisGet = async (key: string) =>
    (await Bun.$`docker exec w7redis redis-cli GET ${key}`.quiet().text()).trim();
  const socketCount = Number(await redisGet('ratelimit:auth.verify-email:ip:127.0.0.1'));
  check(
    'the counter is keyed on the socket address (127.0.0.1), not on X-Forwarded-For',
    socketCount > max,
    socketCount,
  );
  check(
    'no counter exists under any forged address',
    (await redisGet(`ratelimit:auth.verify-email:ip:${forgedSeen[0]}`)) === '',
  );
  await Bun.$`docker exec w7redis redis-cli DEL ratelimit:auth.verify-email:ip:127.0.0.1 ratelimit:auth.verify-email:ip:${realOther}`.quiet();
}

// ── 4. the window resets ─────────────────────────────────────────────────────

section(`4. the window resets (own instance, LIMITS_WINDOW_MS=${SHORT_WINDOW_MS})`);
{
  const acct = await register('rl-win', 'rlim');
  const max = resolveLimit('users.sensitive').max;
  const SH = URLS.upShort;
  const send = () => http('GET', '/users/me/data-export', acct.token, undefined, SH);
  let over = await send();
  const statuses: number[] = [over.status];
  for (let i = 1; i <= max; i++) {
    over = await send();
    statuses.push(over.status);
  }
  check(`${max + 1} requests inside the short window end in 429`, over.status === 429, statuses);
  const retry = Number(hdr(over, 'retry-after'));
  check(
    'Retry-After is at most the short window',
    retry >= 1 && retry <= SHORT_WINDOW_MS / 1000,
    retry,
  );
  await Bun.sleep(retry * 1000 + 600);
  const after = await send();
  check(
    'after Retry-After the same account is served again (not 429)',
    after.status !== 429,
    after.status,
  );
  check(
    'and the counter restarted (Remaining is max - 1)',
    hdr(after, 'x-ratelimit-remaining') === String(max - 1),
    hdr(after, 'x-ratelimit-remaining'),
  );
}

// ── 5. exempt routes ─────────────────────────────────────────────────────────

section('5. exempt routes: /health and HMAC /internal are not governed by the account limiters');
{
  const statuses: number[] = [];
  let anyHeader = false;
  for (let i = 0; i < 150; i++) {
    const r = await fetch(`${UP}/health`);
    statuses.push(r.status);
    anyHeader ||= r.headers.has('x-ratelimit-limit');
  }
  check(
    '150 GET /health answer 200 and carry no rate-limit header',
    statuses.every((s) => s === 200) && !anyHeader,
  );

  const internal: number[] = [];
  let internalHeader = false;
  for (let i = 0; i < 130; i++) {
    const r = await hmac('GET', `/internal/profiles/${dep.id}/consent-gate`, undefined, {}, UP);
    internal.push(r.status);
    internalHeader ||= r.headers.has('x-ratelimit-limit');
  }
  check(
    '130 signed GET /internal/profiles/{id}/consent-gate: none is 429 and none carries a rate-limit header',
    internal.every((s) => s === 200) && !internalHeader,
    [...new Set(internal)],
  );
  const stranger = await http(
    'GET',
    `/internal/profiles/${dep.id}/consent-gate`,
    A.token,
    undefined,
    UP,
  );
  check(
    'an unsigned call to the same internal route is 401, not 429',
    stranger.status === 401,
    stranger.status,
  );
}

await finish(stopOwn);
