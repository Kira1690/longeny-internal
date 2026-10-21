/**
 * G42 (V-W14-2): the rate-limit address cannot be chosen by the caller. REAL services, REAL Redis,
 * REAL database; the exploit is performed, not described.
 *
 * The exploit: before the fix `clientAddress` believed the first `X-Forwarded-For` of any caller,
 * so a client sent a fresh value on every request and never reached the login limit (5 per 15
 * minutes). Here a client does exactly that, from its own socket address, against:
 *
 *   A  auth-service, nothing trusted (the production default)        -> 429 at the limit, one bucket
 *   B  auth-service, loopback trusted (local run / e2e runner)       -> the proxy's header is believed
 *   G3 gateway trusting only 127.0.0.1, in front of B                -> the real client address reaches B
 *   G1 gateway trusting loopback (the local topology), in front of B -> a client behind the proxy is
 *                                                                      counted by the address it forwards
 *
 * Distinct real client addresses come from the loopback range (127.0.0.0/8 is all local): requests
 * are made with `curl --interface 127.0.0.N`, so the SOCKET address is genuinely different, as it
 * would be for two internet clients. Nothing is mocked: the counters are read back from Redis, and
 * the audit trail is read from the auth database.
 *
 * Own instances (ports RL_PORT_BASE .. +3, default 3361); only those processes are stopped.
 *   set -a; source .env; set +a
 *   bun run testing/security-ratelimit.e2e.ts
 */
import { resolve } from 'node:path';
import {
  type Json,
  PASSWORD,
  RUN,
  check,
  db,
  finish,
  onCleanup,
  register,
  section,
} from './real-api.js';

const REPO = resolve(import.meta.dir, '..');
const BASE = Number(process.env.RL_PORT_BASE ?? 3361);
const P = { authA: BASE, authB: BASE + 1, gwG1: BASE + 2, gwG3: BASE + 3 };
const url = (port: number) => `http://localhost:${port}`;

// ── own instances ────────────────────────────────────────────────────────────

const procs: Array<ReturnType<typeof Bun.spawn>> = [];
onCleanup(async () => {
  for (const p of procs) p.kill();
});
process.on('exit', () => {
  for (const p of procs) p.kill();
});

function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    // production numbers: no relaxation of any limit leaks into this suite
    if (v === undefined || k === 'LOGIN_RATE_LIMIT_MAX' || k.startsWith('LIMITS_')) continue;
    if (k === 'TRUSTED_PROXY_CIDRS') continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}
async function spawnService(
  dir: string,
  extra: Record<string, string>,
  port: number,
  name: string,
) {
  if ((await fetch(`${url(port)}/health`).catch(() => null))?.ok) {
    throw new Error(`port ${port} is in use; set RL_PORT_BASE`);
  }
  procs.push(
    Bun.spawn(['bun', 'src/index.ts'], {
      cwd: resolve(REPO, 'apps', dir),
      env: cleanEnv(extra),
      stdout: 'ignore',
      stderr: 'ignore',
    }),
  );
  for (let i = 0; i < 60; i++) {
    await Bun.sleep(500);
    const r = await fetch(`${url(port)}/health`).catch(() => null);
    if (r?.ok && (await r.text()).includes(name)) return;
  }
  throw new Error(`${name} did not become healthy on :${port}`);
}

const LOOP = '127.0.0.1/32,::1/128';
section('setup: own instances at the PRODUCTION login limit (5 per 15 minutes)');
await spawnService(
  'auth-service',
  { AUTH_SERVICE_PORT: String(P.authA), TRUSTED_PROXY_CIDRS: '' },
  P.authA,
  'auth-service',
);
await spawnService(
  'auth-service',
  { AUTH_SERVICE_PORT: String(P.authB), TRUSTED_PROXY_CIDRS: LOOP },
  P.authB,
  'auth-service',
);
await spawnService(
  'gateway',
  {
    GATEWAY_PORT: String(P.gwG1),
    TRUSTED_PROXY_CIDRS: LOOP,
    AUTH_SERVICE_URL: url(P.authB),
    GATEWAY_ABSENT_SERVICES: 'user-provider,booking,ai-content,payment',
  },
  P.gwG1,
  'gateway',
);
await spawnService(
  'gateway',
  {
    GATEWAY_PORT: String(P.gwG3),
    TRUSTED_PROXY_CIDRS: '127.0.0.1/32',
    AUTH_SERVICE_URL: url(P.authB),
    GATEWAY_ABSENT_SERVICES: 'user-provider,booking,ai-content,payment',
  },
  P.gwG3,
  'gateway',
);
check(
  'four own instances are healthy (auth untrusted, auth loopback-trusted, two gateways)',
  procs.length === 4,
);

// ── helpers ──────────────────────────────────────────────────────────────────

const REDIS = ['exec', 'w7redis', 'redis-cli'];
async function redis(...args: string[]): Promise<string> {
  const p = Bun.spawn(['docker', ...REDIS, ...args], { stdout: 'pipe', stderr: 'ignore' });
  return (await new Response(p.stdout).text()).trim();
}
const count = async (key: string) => Number((await redis('GET', key)) || 0);
const keysMatching = async (pattern: string) =>
  (await redis('--scan', '--pattern', pattern)).split('\n').filter(Boolean);
const touched: string[] = [];
onCleanup(async () => {
  for (const k of touched) await redis('DEL', k);
});

/** One login attempt (a nonexistent account: nothing to lock out) from a chosen SOCKET address. */
async function attempt(
  from: string | null,
  base: string,
  path: string,
  headers: Record<string, string>,
  email = `nobody-${RUN}-${Math.random().toString(36).slice(2)}@longeny.test`,
): Promise<number> {
  const args = ['-s', '--max-time', '15', '-o', '/dev/null', '-w', '%{http_code}'];
  if (from) args.push('--interface', from);
  args.push('-X', 'POST', '-H', 'Content-Type: application/json');
  for (const [k, v] of Object.entries(headers)) args.push('-H', `${k}: ${v}`);
  args.push('-d', JSON.stringify({ email, password: 'Wrong-Pass-1!' }), `${base}${path}`);
  const p = Bun.spawn(['curl', ...args], { stdout: 'pipe' });
  return Number((await new Response(p.stdout).text()).trim());
}

/** A per-run client address in 127.0.0.0/8, never 127.0.0.1, unique per call. */
let nextClient = 40 + (Math.floor(Math.random() * 100) % 150);
const client = () =>
  `127.0.${(Math.floor(nextClient / 250) % 200) + 20}.${(nextClient++ % 250) + 2}`;
const forged = () => `203.0.113.${Math.floor(Math.random() * 250) + 1}`;

// ── A: the exploit against a service that trusts nothing ─────────────────────

section('A. the exploit: a fresh forged X-Forwarded-For on every request, nothing trusted');
{
  const me = client();
  const forgedSeen: string[] = [];
  const statuses: number[] = [];
  for (let i = 0; i < 12; i++) {
    const f = forged();
    forgedSeen.push(f);
    statuses.push(
      await attempt(me, url(P.authA), '/auth/login', {
        'X-Forwarded-For': f,
        'X-Real-IP': `198.51.100.${i + 1}`,
      }),
    );
  }
  touched.push(`ratelimit:login:ip:${me}`);
  console.log(`  statuses from ${me}: ${statuses.join(' ')}`);
  check(
    'requests 1-5 are answered (401: wrong credentials)',
    statuses.slice(0, 5).every((s) => s === 401),
    statuses,
  );
  check('request 6 is 429 although its X-Forwarded-For was new', statuses[5] === 429, statuses);
  check(
    'every request after the limit is 429',
    statuses.slice(5).every((s) => s === 429),
    statuses,
  );
  check(
    'the Redis counter is under the SOCKET address, and counted all 12',
    (await count(`ratelimit:login:ip:${me}`)) >= 12,
    await redis('GET', `ratelimit:login:ip:${me}`),
  );
  const leaked: string[] = [];
  for (const f of new Set(forgedSeen))
    if ((await redis('EXISTS', `ratelimit:login:ip:${f}`)) !== '0') leaked.push(f);
  for (let i = 1; i <= 12; i++)
    if ((await redis('EXISTS', `ratelimit:login:ip:198.51.100.${i}`)) !== '0')
      leaked.push(`198.51.100.${i}`);
  check(
    'no counter exists under any forged address (X-Forwarded-For or X-Real-IP)',
    leaked.length === 0,
    leaked,
  );

  // two real clients are independent: the limit is per address, not global
  const other = client();
  const first = await attempt(other, url(P.authA), '/auth/login', {
    'X-Forwarded-For': forgedSeen[0] as string,
  });
  touched.push(`ratelimit:login:ip:${other}`);
  check('a different real address still has its full budget (401, not 429)', first === 401, first);

  // the same exploit through the other headers
  const third = client();
  const viaReal: number[] = [];
  for (let i = 0; i < 7; i++)
    viaReal.push(await attempt(third, url(P.authA), '/auth/login', { 'X-Real-IP': forged() }));
  touched.push(`ratelimit:login:ip:${third}`);
  check(
    'X-Real-IP rotation alone is also 429 at the limit',
    viaReal[5] === 429 && viaReal[6] === 429,
    viaReal,
  );

  // and a malformed / chained header does not help either
  const fourth = client();
  const odd: number[] = [];
  const headersList = [
    'garbage',
    '1.1.1.1, 2.2.2.2, 3.3.3.3',
    '',
    '[::1]:80',
    '999.1.1.1',
    `${forged()}, ${forged()}`,
    'unknown',
  ];
  for (const h of headersList)
    odd.push(await attempt(fourth, url(P.authA), '/auth/login', { 'X-Forwarded-For': h || ' ' }));
  touched.push(`ratelimit:login:ip:${fourth}`);
  check(
    'malformed, empty and chained X-Forwarded-For values are all ignored (429 on the 6th)',
    odd[5] === 429,
    odd,
  );
}

// ── B: loopback trusted (the local / runner topology) ────────────────────────

section('B. a service that trusts loopback believes a loopback caller (why the default is EMPTY)');
{
  const statuses: number[] = [];
  const seen: string[] = [];
  for (let i = 0; i < 8; i++) {
    const f = `198.51.100.${(Math.floor(Math.random() * 200) + 20) % 250}`;
    seen.push(f);
    statuses.push(
      await attempt('127.0.0.1', url(P.authB), '/auth/login', { 'X-Forwarded-For': f }),
    );
  }
  for (const f of seen) touched.push(`ratelimit:login:ip:${f}`);
  console.log(`  loopback caller, rotating X-Forwarded-For: ${statuses.join(' ')}`);
  check(
    'a trusted peer (the gateway, or a local test client) picks the address: no 429 while it rotates',
    statuses.every((s) => s === 401),
    statuses,
  );
  const real = client();
  const direct: number[] = [];
  for (let i = 0; i < 7; i++)
    direct.push(await attempt(real, url(P.authB), '/auth/login', { 'X-Forwarded-For': forged() }));
  touched.push(`ratelimit:login:ip:${real}`);
  check(
    'the same rotation from a NON-loopback socket against the same instance is 429 at the limit',
    direct[5] === 429,
    direct,
  );
}

// ── G3: the gateway in front, the client is a stranger ───────────────────────

section('G3. gateway trusting only its load balancer (127.0.0.1); the client is another address');
{
  const me = client();
  const statuses: number[] = [];
  const forgedSeen: string[] = [];
  for (let i = 0; i < 9; i++) {
    const f = forged();
    forgedSeen.push(f);
    statuses.push(await attempt(me, url(P.gwG3), '/api/v1/auth/login', { 'X-Forwarded-For': f }));
  }
  touched.push(`ratelimit:login:ip:${me}`, `ratelimit:gateway:ip:${me}`);
  console.log(`  through the gateway from ${me}: ${statuses.join(' ')}`);
  check(
    'requests 1-5 reach auth (401)',
    statuses.slice(0, 5).every((s) => s === 401),
    statuses,
  );
  check(
    'request 6 is 429 from auth’s login limiter: the gateway forwarded the REAL address',
    statuses[5] === 429,
    statuses,
  );
  check(
    'auth’s counter is under the client’s socket address as seen by the gateway',
    (await count(`ratelimit:login:ip:${me}`)) >= 6,
    await redis('GET', `ratelimit:login:ip:${me}`),
  );
  check(
    'the gateway’s own budget is keyed the same way',
    (await count(`ratelimit:gateway:ip:${me}`)) >= 9,
    await redis('GET', `ratelimit:gateway:ip:${me}`),
  );
  const leaked: string[] = [];
  for (const f of forgedSeen)
    if ((await redis('EXISTS', `ratelimit:login:ip:${f}`)) !== '0') leaked.push(f);
  check(
    'no counter under any forged address, at the gateway or at auth',
    leaked.length === 0,
    leaked,
  );
}

// ── G1: a client behind the proxy ────────────────────────────────────────────

section('G1. gateway trusting loopback: the forwarded client address is what is counted');
{
  const realClient = `198.51.100.${Math.floor(Math.random() * 200) + 20}`;
  const other = `198.51.100.${((Math.floor(Math.random() * 200) + 120) % 230) + 20}`;
  const statuses: number[] = [];
  for (let i = 0; i < 7; i++) {
    statuses.push(
      await attempt('127.0.0.1', url(P.gwG1), '/api/v1/auth/login', {
        'X-Forwarded-For': realClient,
      }),
    );
  }
  touched.push(`ratelimit:login:ip:${realClient}`, `ratelimit:login:ip:${other}`);
  check(
    'one forwarded client address: 401 x5 then 429',
    statuses.slice(0, 5).every((s) => s === 401) && statuses[5] === 429 && statuses[6] === 429,
    statuses,
  );
  check(
    'auth counted it under that client, not under the gateway’s 127.0.0.1',
    (await count(`ratelimit:login:ip:${realClient}`)) >= 7,
  );
  const second = await attempt('127.0.0.1', url(P.gwG1), '/api/v1/auth/login', {
    'X-Forwarded-For': other,
  });
  check('another forwarded client address has its own budget (401)', second === 401, second);

  // a chain through the proxy: the leftmost entry is the attacker’s claim, the rightmost the proxy-observed
  const real2 = `198.51.100.${Math.floor(Math.random() * 200) + 20}`;
  const claim = '6.6.6.6';
  const chained: number[] = [];
  for (let i = 0; i < 7; i++) {
    chained.push(
      await attempt('127.0.0.1', url(P.gwG1), '/api/v1/auth/login', {
        'X-Forwarded-For': `${claim}, ${real2}`,
      }),
    );
  }
  touched.push(`ratelimit:login:ip:${real2}`, `ratelimit:login:ip:${claim}`);
  check(
    '"claim, real": the right-most untrusted hop is counted (429 on the 6th)',
    chained[5] === 429,
    chained,
  );
  check(
    'the claimed leftmost address has no counter',
    (await redis('EXISTS', `ratelimit:login:ip:${claim}`)) === '0',
  );
}

// ── the audit trail records the address that was decided ─────────────────────

section('H. the audit trail records the decided address, not the claimed one');
{
  const acct = await register('rl-audit', 'rlx');
  const me = client();
  const claim = '1.2.3.4';
  const code = await attempt(
    me,
    url(P.authA),
    '/auth/login',
    { 'X-Forwarded-For': claim },
    acct.email,
  );
  touched.push(`ratelimit:login:ip:${me}`);
  check('a wrong password for a real account is 401', code === 401, code);
  const rows = await db('AUTH_DATABASE_URL')`
    SELECT ip_address, event_type FROM audit_logs
    WHERE credential_id = ${acct.credentialId}::uuid AND event_type = 'user.login.failed'
    ORDER BY created_at DESC LIMIT 1`;
  check(
    'the failed-login audit row stores the socket address',
    rows[0]?.ip_address === me,
    rows[0] as Json,
  );
  check('…and not the forged one', rows[0]?.ip_address !== claim);
}

void PASSWORD;
await finish();
