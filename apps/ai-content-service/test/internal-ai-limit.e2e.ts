/**
 * G157: the HMAC-only model routes POST /internal/ai/classify and /internal/ai/summary are limited
 * per CALLING SERVICE (60 a minute in production), keyed on X-Service-Name AFTER the signature has
 * been verified, and every refusal is logged. Zero mock, zero stub, zero seeding.
 *
 * Real instances, all started by this suite: auth :3331 and user-provider :3332 (the handler reads
 * the profile there) and two ai-content:
 *   LOW    :3335  no LIMITS_MULTIPLIER, LIMITS_INTERNAL_AI_*_MAX=3: the budget is reachable in 3 calls
 *   NORMAL :3334  LIMITS_MULTIPLIER=1000, like the runner: the relaxation covers these routes too
 *
 * The calls are real HMAC-signed requests to the real routes for a profile that has no intake: the
 * route answers 404 after the limiter and calls no model, so reaching the budget costs nothing. A
 * 404 counts, exactly like a 200 (the limiter runs before the handler).
 *
 * Run:
 *   set -a; source .env; set +a
 *   bun run apps/ai-content-service/test/internal-ai-limit.e2e.ts
 * Needs Postgres and Redis. Ports: RL_AUTH_PORT (3331), RL_UP_PORT (3332), RL_AI_NORMAL_PORT (3334), RL_AI_LOW_PORT (3335). Stops only what
 * it started. phi_access_log is append-only, so the rate_limited rows (unique service names) stay.
 */
import { resolve } from 'node:path';
import { RUN, check, db, finish, hmac, section } from '../../../testing/real-api.js';

for (const k of Object.keys(process.env)) if (k.startsWith('LIMITS_')) delete process.env[k];

const REPO = resolve(import.meta.dir, '../../..');
const LOW = Number(process.env.RL_AI_LOW_PORT ?? 3335);
const NORMAL = Number(process.env.RL_AI_NORMAL_PORT ?? 3334);
const MAX = 3;
const AUTH_PORT = Number(process.env.RL_AUTH_PORT ?? 3331);
const UP_PORT = Number(process.env.RL_UP_PORT ?? 3332);
const PEERS = {
  AUTH_SERVICE_URL: `http://localhost:${AUTH_PORT}`,
  USER_PROVIDER_SERVICE_URL: `http://localhost:${UP_PORT}`,
};

const procs: Array<ReturnType<typeof Bun.spawn>> = [];
process.on('exit', () => {
  for (const p of procs) p.kill();
});

async function spawn(
  dir: string,
  portVar: string,
  name: string,
  port: number,
  extra: Record<string, string>,
) {
  if (await fetch(`http://localhost:${port}/health`).catch(() => null)) {
    throw new Error(`port ${port} is already in use`);
  }
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  const proc = Bun.spawn(['bun', 'src/index.ts'], {
    cwd: resolve(REPO, 'apps', dir),
    env: { ...env, [portVar]: String(port), ...PEERS, ...extra },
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

const spawnAi = (port: number, extra: Record<string, string>) =>
  spawn('ai-content-service', 'AI_CONTENT_SERVICE_PORT', 'ai-content-service', port, extra);

section('setup: own auth + user-provider (the handler reads the profile there) and two ai-content');
await spawn('auth-service', 'AUTH_SERVICE_PORT', 'auth-service', AUTH_PORT, {
  LOGIN_RATE_LIMIT_MAX: '1000',
});
await spawn(
  'user-provider-service',
  'USER_PROVIDER_SERVICE_PORT',
  'user-provider-service',
  UP_PORT,
  {},
);
await spawnAi(LOW, {
  LIMITS_INTERNAL_AI_CLASSIFY_MAX: String(MAX),
  LIMITS_INTERNAL_AI_SUMMARY_MAX: String(MAX),
});
await spawnAi(NORMAL, { LIMITS_MULTIPLIER: '1000' });
check('all four instances are healthy', procs.length === 4);

const LOWU = `http://localhost:${LOW}`;
const NORMALU = `http://localhost:${NORMAL}`;
const ai = db('AI_CONTENT_DATABASE_URL');
const svc = (tag: string) => `e2e-${tag}-${RUN}`;
const call = (
  base: string,
  route: 'classify' | 'summary',
  service: string,
  opts: Parameters<typeof hmac>[3] = {},
  profileId: string = crypto.randomUUID(),
) => hmac('POST', `/internal/ai/${route}`, { profileId }, { service, ...opts }, base);
const logged = (service: string) =>
  ai`SELECT * FROM phi_access_log WHERE actor_id = ${`system:${service}`} AND action = 'rate_limited' ORDER BY occurred_at`;

for (const route of ['classify', 'summary'] as const) {
  section(`${route}: the budget is ${MAX} per service`);
  const a = svc(`${route}-a`);
  const b = svc(`${route}-b`);
  const statuses: number[] = [];
  for (let i = 0; i < MAX; i++) statuses.push((await call(LOWU, route, a)).status);
  check(
    `requests 1..${MAX} reach the handler (404: no intake, no model call)`,
    statuses.every((s) => s === 404),
    statuses,
  );
  check('no refusal logged yet', (await logged(a)).length === 0);

  const over = await call(LOWU, route, a);
  check(`request ${MAX + 1} is 429`, over.status === 429, over.text);
  const retry = Number(over.headers.get('Retry-After'));
  check('Retry-After is whole seconds >= 1', Number.isInteger(retry) && retry >= 1, retry);
  const err = (over.body as { error?: { code?: string; details?: { retryAfterSeconds?: number } } })
    ?.error;
  check(
    'standard error body: RATE_LIMITED with retryAfterSeconds == Retry-After',
    err?.code === 'RATE_LIMITED' && err?.details?.retryAfterSeconds === retry,
    over.body,
  );
  check(
    'X-RateLimit headers describe the budget',
    over.headers.get('X-RateLimit-Limit') === String(MAX) &&
      over.headers.get('X-RateLimit-Remaining') === '0',
  );

  section(`${route}: every 429 is logged, without content`);
  const secretProfile = crypto.randomUUID();
  await call(LOWU, route, a, {}, secretProfile); // a second refusal
  const rows = await logged(a);
  check('one phi_access_log row per 429 (2 so far)', rows.length === 2, rows.length);
  const row = rows[0] as Record<string, unknown>;
  check(
    'row: action rate_limited, actor system:<service>, status 429, success false',
    row.action === 'rate_limited' &&
      row.actor_id === `system:${a}` &&
      row.status_code === 429 &&
      row.success === false &&
      row.method === 'POST' &&
      row.path === `/internal/ai/${route}`,
    row,
  );
  check(
    'row names the limiter, nothing else',
    row.purpose === `rate_limit:internal-ai.${route}` && row.resource_id === `internal-ai.${route}`,
    row,
  );
  check(
    'row holds no profile and no request content',
    row.profile_id === null &&
      !JSON.stringify(rows).includes(secretProfile) &&
      row.user_agent === null,
  );

  section(`${route}: another service has its own bucket`);
  const other = await call(LOWU, route, b);
  check('service B is not throttled by service A', other.status === 404, other.text);

  section(`${route}: the limiter sits behind the signature`);
  const c = svc(`${route}-c`);
  const bad: number[] = [];
  bad.push((await call(LOWU, route, c, { signature: 'deadbeef'.repeat(8) })).status);
  bad.push((await call(LOWU, route, c, { omitHeaders: true })).status);
  bad.push((await call(LOWU, route, c, { timestamp: Date.now() - 120_000 })).status);
  for (let i = 0; i < MAX + 3; i++) {
    bad.push((await call(LOWU, route, c, { signature: 'ab'.repeat(32) })).status);
  }
  check(
    'unsigned, mis-signed and stale calls are all 401',
    bad.every((s) => s === 401),
    bad,
  );
  const afterBad: number[] = [];
  for (let i = 0; i < MAX; i++) afterBad.push((await call(LOWU, route, c)).status);
  check(
    'and they spent nothing: the full budget is still there for the real service',
    afterBad.every((s) => s === 404),
    afterBad,
  );
  check('nothing was logged for the 401s', (await logged(c)).length === 0);
  check('the next signed call is the 429', (await call(LOWU, route, c)).status === 429);
}

section('the two routes have separate budgets for one service');
const both = svc('both');
for (let i = 0; i < MAX; i++) await call(LOWU, 'classify', both);
check('classify exhausted', (await call(LOWU, 'classify', both)).status === 429);
check(
  'summary for the same service still answers',
  (await call(LOWU, 'summary', both)).status === 404,
);

section('a forged service name needs a valid signature: the name is only read after it');
const forged = svc('forged');
const forgedStatuses: number[] = [];
for (let i = 0; i < MAX + 2; i++) {
  forgedStatuses.push(
    (await call(LOWU, 'classify', forged, { signature: '00'.repeat(32) })).status,
  );
}
check(
  'forging a name with a bad signature is 401 every time, never a 429',
  forgedStatuses.every((s) => s === 401),
  forgedStatuses,
);

section('normal instance (LIMITS_MULTIPLIER=1000, as the runner): the routes are unaffected');
const calm = svc('calm');
const calmStatuses: number[] = [];
for (let i = 0; i < 70; i++)
  calmStatuses.push((await call(NORMALU, i % 2 ? 'summary' : 'classify', calm)).status);
check(
  '70 calls (more than the production 60) are never throttled',
  calmStatuses.every((s) => s === 404),
  [...new Set(calmStatuses)],
);
check('and nothing was logged', (await logged(calm)).length === 0);

for (const p of procs) p.kill();
await finish(async () => {
  for (const p of procs) p.kill();
});
