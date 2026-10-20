/**
 * Gateway health honesty, end to end (M-W8-4) — under the testing improvement principle
 * (prep/testing/README.md): zero mock, zero stub, zero seeding.
 *
 * Starts real gateway processes on spare ports with different GATEWAY_ABSENT_SERVICES settings and
 * reads their /health. The downstreams are the real services that are running (auth, user-provider,
 * booking, ai-content, payment — run-e2e.sh starts them); a closed port stands in for a service that
 * has died, and a real service queried on a path it does not have stands in for one that answers
 * with an error. Health is public, so no token is involved — the suite checks that too.
 *
 *   set -a; source .env; set +a
 *   bun run apps/gateway/test/gateway-health.e2e.ts
 *
 * Ports: the four gateways bind GATEWAY_HEALTH_PORT_BASE .. +3 (default 3091..3094; override when
 * those are taken).
 */
import { type Subprocess, spawn } from 'bun';
import { check, finish, onCleanup, section } from '../../../testing/real-api.js';

const DEAD = 'http://127.0.0.1:3999'; // nothing listens here
const BASE = Number(process.env.GATEWAY_HEALTH_PORT_BASE ?? 3091);
const AUTH_URL = process.env.AUTH_SERVICE_URL ?? 'http://localhost:3001';

const running: Subprocess[] = [];
onCleanup(async () => {
  for (const proc of running) proc.kill();
});

async function gateway(port: number, env: Record<string, string>) {
  const proc = spawn(['bun', 'run', 'apps/gateway/src/index.ts'], {
    env: { ...process.env, GATEWAY_PORT: String(port), ...env },
    stdout: 'ignore',
    stderr: 'pipe',
  });
  running.push(proc);
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://localhost:${port}/health/live`);
      if (res.ok) return proc;
    } catch {}
    await Bun.sleep(250);
  }
  return proc;
}

// biome-ignore lint/suspicious/noExplicitAny: parsed JSON of unknown shape in a test
async function health(
  port: number,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://localhost:${port}/health`, { headers });
  return { status: res.status, body: await res.json() };
}

const ALL = ['auth', 'user-provider', 'booking', 'ai-content', 'payment'];

section('0. the whole stack up, nothing configured absent');
await gateway(BASE, { GATEWAY_ABSENT_SERVICES: '' });
let r = await health(BASE);
check(
  '200 and healthy when every downstream really answers',
  r.status === 200 && r.body.status === 'healthy',
  r,
);
check(
  'every one of the five services is listed, expected and healthy with its real status code',
  r.body.services?.length === 5 &&
    ALL.every((n) =>
      r.body.services.some(
        (s: { name: string; expected: boolean; status: string; statusCode: number }) =>
          s.name === n && s.expected === true && s.status === 'healthy' && s.statusCode === 200,
      ),
    ),
  r.body.services,
);
check(
  'nothing failing, nothing not deployed',
  r.body.failing?.length === 0 && r.body.notDeployed?.length === 0,
  r.body,
);
check(
  'the gateway reports itself up and stamps the time',
  r.body.gateway === 'healthy' && !Number.isNaN(Date.parse(r.body.timestamp)),
  r.body,
);
r = await health(BASE, { Authorization: 'Bearer not-a-token' });
check(
  'health is public: a garbage bearer token changes nothing',
  r.status === 200 && r.body.status === 'healthy',
  r,
);
const live = await (await fetch(`http://localhost:${BASE}/health/live`)).json();
check(
  '/health/live: the process alone, with no downstream detail',
  live.gateway === 'healthy' && live.services === undefined,
  live,
);

section('1. booking and payment configured as not deployed');
await gateway(BASE + 1, {
  GATEWAY_ABSENT_SERVICES: 'booking,payment',
  BOOKING_SERVICE_URL: DEAD,
  PAYMENT_SERVICE_URL: DEAD,
});
r = await health(BASE + 1);
check('200 — their absence is not an outage', r.status === 200, r);
check('status healthy', r.body.status === 'healthy', r.body);
check(
  'and they are named as not deployed',
  JSON.stringify(r.body.notDeployed) === JSON.stringify(['booking', 'payment']),
  r.body.notDeployed,
);
check('nothing failing', r.body.failing?.length === 0, r.body.failing);
check(
  'their entries say so: expected false, status not_deployed, never probed',
  ['booking', 'payment'].every((n) =>
    r.body.services.some(
      (s: { name: string; expected: boolean; status: string; statusCode?: number }) =>
        s.name === n &&
        s.expected === false &&
        s.status === 'not_deployed' &&
        s.statusCode === undefined,
    ),
  ),
  r.body.services,
);
check(
  'while the other three are probed for real and healthy',
  ['auth', 'user-provider', 'ai-content'].every((n) =>
    r.body.services.some(
      (s: { name: string; status: string }) => s.name === n && s.status === 'healthy',
    ),
  ),
  r.body.services,
);

section('2. an expected service is down');
await gateway(BASE + 2, {
  GATEWAY_ABSENT_SERVICES: 'booking,payment',
  AI_CONTENT_SERVICE_URL: DEAD,
});
r = await health(BASE + 2);
check('503 on the first check', r.status === 503, r.status);
check('status unhealthy', r.body.status === 'unhealthy', r.body);
check('the dead one is named', JSON.stringify(r.body.failing) === '["ai-content"]', r.body.failing);
check(
  'and reported unreachable, expected, with no status code',
  r.body.services.some(
    (s: { name: string; expected: boolean; status: string; statusCode?: number }) =>
      s.name === 'ai-content' &&
      s.expected === true &&
      s.status === 'unreachable' &&
      s.statusCode === undefined,
  ),
  r.body.services,
);
check('the gateway itself still says it is up', r.body.gateway === 'healthy', r.body);
const live2 = await fetch(`http://localhost:${BASE + 2}/health/live`);
check('/health/live is 200 — the process is fine', live2.status === 200, live2.status);

section('3. nothing configured absent, booking and payment missing');
await gateway(BASE + 3, {
  GATEWAY_ABSENT_SERVICES: '',
  BOOKING_SERVICE_URL: DEAD,
  PAYMENT_SERVICE_URL: DEAD,
});
r = await health(BASE + 3);
check('a service that should be here and is not → 503', r.status === 503, r.status);
check(
  'both are failing, not "not deployed"',
  JSON.stringify(r.body.failing) === '["booking","payment"]',
  r.body.failing,
);
check(
  'and nothing is listed as not deployed',
  r.body.notDeployed?.length === 0,
  r.body.notDeployed,
);

section('4. a real service that answers, but not healthily');
// auth-service really is up; asked for /auth/health it answers 404, which is an error response
// from a live process rather than a refused connection.
await gateway(BASE + 4, {
  GATEWAY_ABSENT_SERVICES: 'booking,payment',
  AUTH_SERVICE_URL: `${AUTH_URL}/auth`,
});
r = await health(BASE + 4);
check(
  '503 when an expected service answers with an error status',
  r.status === 503 && r.body.status === 'unhealthy',
  r,
);
check(
  'it is named failing and reported unhealthy with the code it returned (not "unreachable")',
  JSON.stringify(r.body.failing) === '["auth"]' &&
    r.body.services.some(
      (s: { name: string; status: string; statusCode: number }) =>
        s.name === 'auth' && s.status === 'unhealthy' && s.statusCode === 404,
    ),
  r.body.services,
);

section('5. a misspelt service name');
const bad = spawn(['bun', 'run', 'apps/gateway/src/index.ts'], {
  env: { ...process.env, GATEWAY_PORT: String(BASE + 5), GATEWAY_ABSENT_SERVICES: 'bookings' },
  stdout: 'ignore',
  stderr: 'ignore',
});
running.push(bad);
const code = await Promise.race([bad.exited, Bun.sleep(8000).then(() => 'still running')]);
check(
  'stops the gateway at boot rather than being ignored',
  code !== 'still running' && code !== 0,
  code,
);
const never = await fetch(`http://localhost:${BASE + 5}/health/live`)
  .then((x) => x.status)
  .catch(() => 0);
check('and nothing is listening on its port afterwards', never === 0, never);

await finish();
