/**
 * One endpoint, fixed concurrency, no think time: the ceiling of a single route (V-W14-3, docs/39).
 *
 * Companion to scripts/load-test.ts. After a `load-test.ts --keep` run it uses the scratch stack and the
 * accounts that run left in its state file, picks one account and hammers one path from N concurrent
 * workers for a few seconds, either through the gateway (:3401) or straight at a service. Comparing
 * the same route through the gateway and directly shows what the gateway costs; comparing routes
 * shows which layer (auth, audit row, fan-out to other services) a route pays for.
 *
 *   bun run scripts/load-probe.ts --path /profiles --who patient --conc 8 --seconds 8
 *   bun run scripts/load-probe.ts --path /profiles --who patient --direct user      # skip the gateway
 *   bun run scripts/load-probe.ts --path /health --who none --direct user
 *
 *   --path <p>        route, as the gateway sees it without /api/v1 (e.g. /profiles/{self}/dashboard);
 *                     `{self}` is replaced by the account's self profile id, `{lead}` by a profile
 *                     the provider leads
 *   --who <w>         patient | provider | none (default patient): whose token is sent
 *   --direct <svc>    user | ai | booking | auth: call that service on its own port, with the same token
 *   --conc <n>        concurrent workers (default 8);  --seconds <s>  (default 8)
 *   --state <file>    the state file of the --keep run (default $TMPDIR/longeny-load-state.json)
 *
 * Every worker uses its own X-Forwarded-For, and the account's per-minute budgets are the production
 * ones, so a probe above them is answered 429 and the output says so: use a route whose budget you
 * mean to exceed with LIMITS_*_MAX on a restarted service, or spread the workers over accounts (--accounts).
 */
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = (name: string, dflt: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? dflt) : dflt;
};
const PATH = opt('path', '/profiles');
const WHO = opt('who', 'patient');
const DIRECT = opt('direct', '');
const CONC = Number(opt('conc', '8'));
const SECONDS = Number(opt('seconds', '8'));
const ACCOUNTS = Number(opt('accounts', '1'));
const STATE = opt('state', join(tmpdir(), 'longeny-load-state.json'));

const PORTS: Record<string, number> = { user: 3403, ai: 3405, booking: 3404, auth: 3402 };
const BASE = DIRECT ? `http://127.0.0.1:${PORTS[DIRECT]}` : 'http://127.0.0.1:3401/api/v1';

interface StateActor {
  email: string;
}
interface State {
  patients: Array<{ actor: StateActor; profiles: string[] }>;
  providers: Array<{ actor: StateActor; patients: string[] }>;
}
const state = JSON.parse(readFileSync(STATE, 'utf8')) as State;

// The state file's tokens are old (15 minute expiry): log in again, the way a client would.
async function loginToken(email: string): Promise<string> {
  const res = await fetch('http://127.0.0.1:3401/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.91.0.1' },
    body: JSON.stringify({ email, password: 'LoadTest123!@#x' }),
  });
  const body = (await res.json()) as { data?: { accessToken?: string } };
  if (!body.data?.accessToken) throw new Error(`login ${email}: ${res.status}`);
  return body.data.accessToken;
}

const tokens: Array<{ token: string; self: string; lead: string }> = [];
for (let i = 0; i < Math.max(1, ACCOUNTS); i++) {
  if (WHO === 'provider') {
    const p = state.providers[i % state.providers.length];
    if (p)
      tokens.push({
        token: await loginToken(p.actor.email),
        self: p.patients[0] ?? '',
        lead: p.patients[0] ?? '',
      });
  } else if (WHO === 'patient') {
    const p = state.patients[i % state.patients.length];
    if (p)
      tokens.push({ token: await loginToken(p.actor.email), self: p.profiles[0] ?? '', lead: '' });
  } else tokens.push({ token: '', self: '', lead: '' });
}

const lat: number[] = [];
const codes = new Map<number, number>();
const stopAt = Date.now() + SECONDS * 1000;

async function worker(id: number) {
  const t = tokens[id % tokens.length] as (typeof tokens)[number];
  const path = PATH.replaceAll('{self}', t.self).replaceAll('{lead}', t.lead);
  while (Date.now() < stopAt) {
    const t0 = performance.now();
    let status = 0;
    try {
      const res = await fetch(`${BASE}${path}`, {
        headers: {
          // a new client address per request: the gateway's 100 a minute per address is not what a probe measures
          'X-Forwarded-For': `10.${90 + (id & 7)}.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}`,
          ...(t.token ? { Authorization: `Bearer ${t.token}` } : {}),
        },
        signal: AbortSignal.timeout(20_000),
      });
      status = res.status;
      await res.text();
    } catch {}
    lat.push(performance.now() - t0);
    codes.set(status, (codes.get(status) ?? 0) + 1);
  }
}

function cpuTicks(port: number): { pid: number; ticks: number } | null {
  try {
    const out = Bun.spawnSync(['ss', '-lptnH', `sport = :${port}`]).stdout.toString();
    const pid = Number(out.match(/pid=(\d+)/)?.[1]);
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { pid, ticks: Number(rest[11]) + Number(rest[12]) };
  } catch {
    return null;
  }
}

const watched: Array<[string, number]> = [
  ['gateway', 3401],
  ['auth', 3402],
  ['user', 3403],
  ['booking', 3404],
  ['ai', 3405],
];
const before = new Map(watched.map(([n, p]) => [n, cpuTicks(p)]));
const t0 = Date.now();
await Promise.all(Array.from({ length: CONC }, (_, i) => worker(i)));
const secs = (Date.now() - t0) / 1000;
lat.sort((a, b) => a - b);
const pct = (p: number) =>
  lat[Math.min(lat.length - 1, Math.ceil((p / 100) * lat.length) - 1)] ?? 0;
const cpu = watched
  .map(([n, p]) => {
    const a = before.get(n);
    const b = cpuTicks(p);
    return a && b ? `${n} ${Math.round(((b.ticks - a.ticks) / 100 / secs) * 100)}%` : '';
  })
  .filter(Boolean)
  .join(', ');
console.log(
  JSON.stringify({
    target: `${DIRECT ? `direct:${DIRECT}` : 'gateway'} ${PATH}`,
    who: WHO,
    conc: CONC,
    accounts: tokens.length,
    requests: lat.length,
    rps: Math.round((lat.length / secs) * 10) / 10,
    p50: Math.round(pct(50) * 10) / 10,
    p95: Math.round(pct(95) * 10) / 10,
    p99: Math.round(pct(99) * 10) / 10,
    statuses: Object.fromEntries(codes),
    cpu,
  }),
);
