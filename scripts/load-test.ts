/**
 * HTTP load test through the gateway, on a scratch stack (V-W14-3, docs/39-load-test.md).
 *
 * It never touches the dev databases, the dev Redis or the dev Mailpit. It starts its own Postgres
 * 16 (`longeny-load-pg`, :5547, pg_stat_statements loaded), Redis (`longeny-load-redis`, :6392) and
 * Mailpit (`longeny-load-mail`, :1027), creates five scratch databases (lt_auth, lt_core, lt_booking,
 * lt_ai, lt_pay) from the REAL migrations, starts every service plus the gateway on :3401-3406 from
 * this working tree, builds the accounts THROUGH THE GATEWAY with the same calls a client makes
 * (register, login, provider registration and verification, profile, care team proposal and
 * consent, care plan draft and approval, goal) and then drives N concurrent virtual users, each
 * with its own account and token, over a fixed duration. At the end it removes everything it made.
 *
 *   bun run scripts/load-test.ts                       # 50 / 100 / 200 VUs, 60 s each, then a 3 min soak
 *   bun run scripts/load-test.ts --levels 100 --duration 30 --soak-seconds 0     # a smoke run
 *   bun run scripts/load-test.ts --soak-seconds 600 --soak-vus 50                # the 10 minute soak
 *
 * Options (all optional):
 *   --levels <a,b,c>      VU levels, one run each (default 50,100,200)
 *   --duration <s>        measured seconds per level (default 60), after a ramp-up that is not measured
 *   --ramp <s>            seconds over which a level's VUs are started (default 10)
 *   --think-ms <ms>       mean pause between a VU's requests, +-50% uniform (default 800)
 *   --soak-vus <n>        VUs in the soak (default 50);  --soak-seconds <s>  soak length, 0 = none (default 180)
 *   --volume <scale>      background volume from scripts/perf-seed (core.sql, ai.sql); 1 = 20,000 profiles,
 *                         0 = none (default 0.25). Adds three "vol" probe VUs on top of N (see docs/39)
 *   --providers <n>       provider accounts (default 30);  --patients <n>  patient accounts (default 240)
 *   --out <file>          full results as JSON (default $TMPDIR/longeny-load-<time>.json)
 *   --keep                leave containers and services running afterwards (for --reuse)
 *   --reuse               use the stack and accounts a --keep run left (skips create, migrate, seed, setup)
 *   --state <file>        where --keep/--reuse store the account tokens (default $TMPDIR/longeny-load-state.json)
 *
 * Production limits would throttle a load test, so, exactly like scripts/run-e2e.sh, the services
 * run with LIMITS_MULTIPLIER=1000 and LOGIN_RATE_LIMIT_MAX=100000, loopback is the trusted proxy,
 * and each virtual user gets its own X-Forwarded-For address. Budgets docs/33 marks "earlier"
 * ignore the multiplier and stay at their production number (120 reads, 60 heavy reads a minute per
 * account); the gateway's own 100 a minute per address is NOT raised. So a 429 here is a real
 * finding, not a setup artefact. Reminders (CHECKIN_REMINDER_POLL_MS=0) and the LOG_LEVEL are the
 * only other deliberate differences from a stock dev stack.
 *
 * Needs: docker, the images pgvector/pgvector:pg16, redis:7-alpine, axllent/mailpit, free ports
 * 3401-3406, 5547, 6392, 1027, 8027. It stops only what it started.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ── options ──────────────────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const opt = (name: string, dflt: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? dflt) : dflt;
};
const flag = (name: string) => args.includes(`--${name}`);

const LEVELS = opt('levels', '50,100,200')
  .split(',')
  .map(Number)
  .filter((n) => n > 0);
const DURATION = Number(opt('duration', '60'));
const RAMP = Number(opt('ramp', '10'));
const THINK_MS = Number(opt('think-ms', '800'));
const SOAK_VUS = Number(opt('soak-vus', '50'));
const SOAK_SECONDS = Number(opt('soak-seconds', '180'));
const VOLUME = Number(opt('volume', '0.25'));
const N_PROVIDERS = Number(opt('providers', '30'));
const N_PATIENTS = Number(opt('patients', '240'));
const KEEP = flag('keep');
const REUSE = flag('reuse');
const STAMP = new Date().toISOString().replace(/[:.]/g, '-');
const OUT = opt('out', join(tmpdir(), `longeny-load-${STAMP}.json`));
const STATE_FILE = opt('state', join(tmpdir(), 'longeny-load-state.json'));
if (!(VOLUME >= 0 && VOLUME <= 2)) throw new Error('--volume must be in [0, 2]');
if (LEVELS.length === 0 && SOAK_SECONDS === 0) throw new Error('nothing to run');

// ── fixed names and ports (nothing here overlaps the dev stack or perf-seed) ──────────────────

const ROOT = join(import.meta.dir, '..');
const PORT = { gateway: 3401, auth: 3402, user: 3403, booking: 3404, ai: 3405, payment: 3406 };
const GW = `http://127.0.0.1:${PORT.gateway}`;
const API = `${GW}/api/v1`;
const PG = {
  container: 'longeny-load-pg',
  port: 5547,
  user: 'longeny',
  password: 'load_scratch_pw',
};
const REDIS = { container: 'longeny-load-redis', port: 6392, password: 'load_scratch_pw' };
const MAIL = { container: 'longeny-load-mail', smtp: 1027, ui: 8027 };
const DB = {
  auth: 'lt_auth',
  core: 'lt_core',
  booking: 'lt_booking',
  ai: 'lt_ai',
  payment: 'lt_pay',
};
const dbUrl = (name: string) =>
  `postgresql://${PG.user}:${PG.password}@127.0.0.1:${PG.port}/${name}`;

// ── helpers ──────────────────────────────────────────────────────────────────────────────────

const log = (m: string) => console.error(`[load] ${m}`);
const sleep = (ms: number) => Bun.sleep(ms);
let LOG_DIR = mkdtempSync(join(tmpdir(), 'longeny-load-logs-'));
const started: Array<{ pid: number; name: string }> = [];

async function run(
  cmd: string[],
  opts: { cwd?: string; env?: Record<string, string>; stdin?: string } = {},
) {
  const p = Bun.spawn(cmd, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdin: opts.stdin ? Bun.file(opts.stdin) : undefined,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  return { code: await p.exited, out, err };
}

/** The repo .env (not exported to this process: bun only auto-loads it from the cwd). */
function loadDotEnv(): Record<string, string> {
  const file = join(ROOT, '.env');
  if (!existsSync(file)) throw new Error('.env not found: the services need JWT and HMAC secrets');
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1] as string] = (m[2] as string).replace(/^["']|["']$/g, '');
  }
  return out;
}

const rnd = (n: number) => Math.floor(Math.random() * n);
const pct = (sorted: number[], p: number) =>
  sorted.length === 0
    ? 0
    : (sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] as number);
const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

async function psql(db: string, sql: string, vars: Record<string, string | number> = {}) {
  const v = Object.entries(vars).flatMap(([k, x]) => ['-v', `${k}=${x}`]);
  const r = await run([
    'docker',
    'exec',
    PG.container,
    'psql',
    '-U',
    PG.user,
    '-d',
    db,
    '-tA',
    '-q',
    ...v,
    '-c',
    sql,
  ]);
  if (r.code !== 0) throw new Error(`psql ${db}: ${r.err.trim()}`);
  return r.out.trim();
}
async function psqlFile(db: string, file: string, vars: Record<string, string | number> = {}) {
  const v = Object.entries(vars).flatMap(([k, x]) => ['-v', `${k}=${x}`]);
  const r = await run(
    ['docker', 'exec', '-i', PG.container, 'psql', '-U', PG.user, '-d', db, '-q', ...v],
    { stdin: file },
  );
  if (r.code !== 0 || /ERROR/.test(r.err))
    throw new Error(`psql -f ${file}: ${r.err.trim().slice(0, 600)}`);
}
const redisCli = (...a: string[]) =>
  run([
    'docker',
    'exec',
    REDIS.container,
    'redis-cli',
    '-a',
    REDIS.password,
    '--no-auth-warning',
    ...a,
  ]);

async function waitHealthy(port: number, name: string, secs = 90) {
  for (let i = 0; i < secs; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      const body = await res.text();
      // The gateway answers 503 while a downstream is still down; it is up when it says so itself.
      if (
        name === 'gateway'
          ? body.includes('"gateway":"healthy"')
          : res.ok && body.includes(`"service":"${name}"`)
      )
        return;
    } catch {}
    await sleep(1000);
  }
  throw new Error(`${name} did not become healthy on :${port} (logs: ${LOG_DIR})`);
}

// ── infrastructure ───────────────────────────────────────────────────────────────────────────

async function portsFree() {
  const ports = [...Object.values(PORT), PG.port, REDIS.port, MAIL.smtp, MAIL.ui];
  const r = await run(['ss', '-lntH']);
  const busy = ports.filter((p) => new RegExp(`:${p}\\s`).test(r.out));
  if (busy.length)
    throw new Error(
      `ports in use: ${busy.join(', ')}. A leftover listener would share Redis with this run (Bun allows two listeners on one port).`,
    );
}

async function startContainers() {
  const have = (await run(['docker', 'ps', '-a', '--format', '{{.Names}}'])).out.split('\n');
  for (const c of [PG.container, REDIS.container, MAIL.container])
    if (have.includes(c))
      throw new Error(`container ${c} already exists (stale run? docker rm -f -v ${c})`);
  log('starting scratch Postgres, Redis, Mailpit');
  const pg = await run([
    'docker',
    'run',
    '-d',
    '--name',
    PG.container,
    '-p',
    `127.0.0.1:${PG.port}:5432`,
    '-e',
    `POSTGRES_USER=${PG.user}`,
    '-e',
    `POSTGRES_PASSWORD=${PG.password}`,
    '-e',
    'POSTGRES_DB=postgres',
    'pgvector/pgvector:pg16',
    '-c',
    'shared_preload_libraries=pg_stat_statements',
    '-c',
    'pg_stat_statements.track=all',
    '-c',
    'track_io_timing=on',
    '-c',
    'max_wal_size=4GB',
  ]);
  if (pg.code !== 0) throw new Error(`docker run postgres: ${pg.err}`);
  const rd = await run([
    'docker',
    'run',
    '-d',
    '--name',
    REDIS.container,
    '-p',
    `127.0.0.1:${REDIS.port}:6379`,
    'redis:7-alpine',
    'redis-server',
    '--requirepass',
    REDIS.password,
  ]);
  if (rd.code !== 0) throw new Error(`docker run redis: ${rd.err}`);
  const ml = await run([
    'docker',
    'run',
    '-d',
    '--name',
    MAIL.container,
    '-p',
    `127.0.0.1:${MAIL.smtp}:1025`,
    '-p',
    `127.0.0.1:${MAIL.ui}:8025`,
    'axllent/mailpit:latest',
  ]);
  if (ml.code !== 0) throw new Error(`docker run mailpit: ${ml.err}`);
  for (let i = 0; i < 60; i++) {
    if ((await run(['docker', 'exec', PG.container, 'pg_isready', '-U', PG.user])).code === 0) {
      await sleep(1500); // the entrypoint restarts the server once after init
      if ((await run(['docker', 'exec', PG.container, 'pg_isready', '-U', PG.user])).code === 0)
        return;
    }
    await sleep(500);
  }
  throw new Error('scratch Postgres did not start');
}

async function removeContainers() {
  for (const c of [PG.container, REDIS.container, MAIL.container])
    await run(['docker', 'rm', '-f', '-v', c]);
}

async function createDatabases() {
  for (const db of Object.values(DB)) {
    await psql('postgres', `CREATE DATABASE ${db}`);
    await psql(db, 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
  }
  await psql(DB.ai, 'CREATE EXTENSION IF NOT EXISTS vector');
}

async function migrateAndSeed(env: Record<string, string>) {
  const jobs: Array<[string, Record<string, string>]> = [
    ['auth-service', { AUTH_DATABASE_URL: dbUrl(DB.auth) }],
    ['user-provider-service', { CORE_DATABASE_URL: dbUrl(DB.core) }],
    ['booking-service', { BOOKING_DATABASE_URL: dbUrl(DB.booking) }],
    ['ai-content-service', { AI_CONTENT_DATABASE_URL: dbUrl(DB.ai) }],
    ['payment-service', { PAYMENT_DATABASE_URL: dbUrl(DB.payment) }],
  ];
  for (const [dir, e] of jobs) {
    const r = await run(['bunx', 'drizzle-kit', 'migrate'], {
      cwd: join(ROOT, 'apps', dir),
      env: { ...env, ...e },
    });
    if (r.code !== 0 || /ERROR|PostgresError/.test(r.out + r.err))
      throw new Error(`migrate ${dir}: ${(r.out + r.err).slice(-800)}`);
    log(`${dir}: migrations applied`);
  }
  // Roles, permissions and the committed local super admin (NODE_ENV=development), as run-e2e.sh does.
  const seed = await run(['bun', 'run', 'db:seed'], {
    cwd: join(ROOT, 'apps/auth-service'),
    env: { ...env, AUTH_DATABASE_URL: dbUrl(DB.auth), NODE_ENV: 'development' },
  });
  if (seed.code !== 0) throw new Error(`auth seed: ${(seed.out + seed.err).slice(-500)}`);
  // Reference data the product never creates through an API: domain config and marker dictionary.
  for (const script of ['db:seed-rro-domain', 'db:seed-reference']) {
    const r = await run(['bun', 'run', script], {
      cwd: join(ROOT, 'apps/ai-content-service'),
      env: { ...env, AI_CONTENT_DATABASE_URL: dbUrl(DB.ai) },
    });
    if (r.code !== 0) throw new Error(`ai-content ${script}: ${(r.out + r.err).slice(-500)}`);
  }
}

async function installAppendOnly() {
  await psqlFile(DB.core, join(ROOT, 'apps/user-provider-service/src/db/enforce-append-only.sql'));
  await psqlFile(DB.ai, join(ROOT, 'apps/ai-content-service/src/db/enforce-append-only.sql'));
}

// ── services ─────────────────────────────────────────────────────────────────────────────────

type ServiceKey = 'gateway' | 'auth' | 'user' | 'booking' | 'ai' | 'payment';
const SERVICES: Record<ServiceKey, { dir: string; health: string; portVar: string }> = {
  gateway: { dir: 'gateway', health: 'gateway', portVar: 'GATEWAY_PORT' },
  auth: { dir: 'auth-service', health: 'auth-service', portVar: 'AUTH_SERVICE_PORT' },
  user: {
    dir: 'user-provider-service',
    health: 'user-provider-service',
    portVar: 'USER_PROVIDER_SERVICE_PORT',
  },
  booking: { dir: 'booking-service', health: 'booking-service', portVar: 'BOOKING_SERVICE_PORT' },
  ai: {
    dir: 'ai-content-service',
    health: 'ai-content-service',
    portVar: 'AI_CONTENT_SERVICE_PORT',
  },
  payment: { dir: 'payment-service', health: 'payment-service', portVar: 'PAYMENT_SERVICE_PORT' },
};

function serviceEnv(dot: Record<string, string>): Record<string, string> {
  const e: Record<string, string> = {
    ...dot,
    NODE_ENV: 'development',
    LOG_LEVEL: 'info',
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: String(REDIS.port),
    REDIS_PASSWORD: REDIS.password,
    AUTH_DATABASE_URL: dbUrl(DB.auth),
    CORE_DATABASE_URL: dbUrl(DB.core),
    BOOKING_DATABASE_URL: dbUrl(DB.booking),
    AI_CONTENT_DATABASE_URL: dbUrl(DB.ai),
    PAYMENT_DATABASE_URL: dbUrl(DB.payment),
    GATEWAY_PORT: String(PORT.gateway),
    AUTH_SERVICE_PORT: String(PORT.auth),
    USER_PROVIDER_SERVICE_PORT: String(PORT.user),
    BOOKING_SERVICE_PORT: String(PORT.booking),
    AI_CONTENT_SERVICE_PORT: String(PORT.ai),
    PAYMENT_SERVICE_PORT: String(PORT.payment),
    AUTH_SERVICE_URL: `http://localhost:${PORT.auth}`,
    USER_PROVIDER_SERVICE_URL: `http://localhost:${PORT.user}`,
    BOOKING_SERVICE_URL: `http://localhost:${PORT.booking}`,
    AI_CONTENT_SERVICE_URL: `http://localhost:${PORT.ai}`,
    PAYMENT_SERVICE_URL: `http://localhost:${PORT.payment}`,
    GOOGLE_CALLBACK_URL: `${GW}/api/v1/auth/google/callback`,
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(MAIL.smtp),
    // docs/33, scripts/run-e2e.sh: the same relaxations the e2e runner makes, for the same reason.
    LIMITS_MULTIPLIER: '1000',
    LOGIN_RATE_LIMIT_MAX: '100000',
    TRUSTED_PROXY_CIDRS: '127.0.0.1/32,::1/128',
    REPORT_OCR_PROVIDER: 'fake',
    // Sends mail to every synthetic recipient; the reminder job is not what this test measures.
    CHECKIN_REMINDER_POLL_MS: '0',
  };
  return e;
}

async function startService(key: ServiceKey, env: Record<string, string>) {
  const s = SERVICES[key];
  const logFile = join(LOG_DIR, `${key}.log`);
  const proc = Bun.spawn(['bun', 'run', 'src/index.ts'], {
    cwd: join(ROOT, 'apps', s.dir),
    env: { ...process.env, ...env },
    stdout: Bun.file(logFile),
    stderr: Bun.file(logFile),
  });
  started.push({ pid: proc.pid, name: key });
  await waitHealthy(PORT[key], s.health);
  log(`${key}: up on :${PORT[key]} (pid ${proc.pid})`);
}

function stopServices() {
  for (const s of started.splice(0)) {
    try {
      process.kill(s.pid);
    } catch {}
  }
}

// ── the API, through the gateway ─────────────────────────────────────────────────────────────

// biome-ignore lint/suspicious/noExplicitAny: parsed JSON of unknown shape
type Json = any;
interface Res {
  status: number;
  body: Json;
}

/** One setup call. Retries a 429 after Retry-After (a setup call is not what is being measured). */
async function call(
  method: string,
  path: string,
  token?: string | null,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Res> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': `10.251.${rnd(256)}.${rnd(256)}`, // a setup call is its own client
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: Json = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {}
    if (res.status === 429) {
      await sleep((Number(res.headers.get('retry-after')) || 2) * 1000);
      continue;
    }
    return { status: res.status, body: parsed };
  }
  throw new Error(`${method} ${path}: still 429 after retries`);
}
const must = (r: Res, what: string, ok: number[] = [200, 201]) => {
  if (!ok.includes(r.status))
    throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`);
  return r.body;
};

async function pool<T, R>(items: T[], size: number, fn: (x: T, i: number) => Promise<R>) {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i] as T, i);
      }
    }),
  );
  return out;
}

// ── accounts ─────────────────────────────────────────────────────────────────────────────────

const PASSWORD = 'LoadTest123!@#x';
const RUN = Date.now().toString(36);

interface Actor {
  email: string;
  authId: string;
  access: string;
  refresh: string;
  issuedAt: number;
}
interface PatientVu {
  actor: Actor;
  profiles: string[]; // self first
  goalId: string;
  checkInSlots: Array<{ profile: string; date: string }>;
  lead: number; // provider index
}
interface ProviderVu {
  actor: Actor;
  providerId: string;
  patients: string[]; // profile ids this provider leads
}
interface VolumeProbes {
  provider: Actor;
  admin: Actor;
  patient: Actor;
  leadProfile: string;
  patientProfile: string;
}
interface State {
  patients: PatientVu[];
  providers: ProviderVu[];
  volume: VolumeProbes | null;
  logDir?: string;
}

const claimsOf = (t: string): Json =>
  JSON.parse(Buffer.from(t.split('.')[1] as string, 'base64').toString());

async function loginActor(email: string): Promise<Actor> {
  const r = must(
    await call('POST', '/auth/login', null, { email, password: PASSWORD }),
    `login ${email}`,
  );
  return {
    email,
    authId: claimsOf(r.data.accessToken).sub,
    access: r.data.accessToken,
    refresh: r.data.refreshToken,
    issuedAt: Date.now(),
  };
}
async function registerActor(label: string): Promise<Actor> {
  const email = `lt-${label}-${RUN}@longeny.test`.toLowerCase();
  must(
    await call('POST', '/auth/register', null, {
      email,
      password: PASSWORD,
      firstName: label,
      lastName: 'Load',
    }),
    `register ${label}`,
  );
  return loginActor(email);
}
async function refreshActor(a: Actor): Promise<boolean> {
  const r = await call('POST', '/auth/refresh', null, { refreshToken: a.refresh });
  if (r.status !== 200) return false;
  a.access = r.body.data.accessToken;
  a.refresh = r.body.data.refreshToken ?? a.refresh;
  a.issuedAt = Date.now();
  return true;
}

let roleIds: Map<string, string> | null = null;
async function assignRole(sup: string, a: Actor, role: string) {
  if (!roleIds) {
    const roles = must(await call('GET', '/auth/roles', sup), 'list roles');
    roleIds = new Map(roles.data.map((x: Json) => [x.name, x.id]));
  }
  const id = roleIds.get(role);
  if (!id) throw new Error(`role ${role} not found`);
  must(
    await call('PUT', `/auth/users/${a.authId}/roles`, sup, { roleIds: [id] }),
    `assign ${role}`,
  );
  Object.assign(a, await loginActor(a.email)); // new token carries the role
}

const today = (offset = 0) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

const PLAN = {
  title: 'Knee rehabilitation, phase 1',
  summary: 'Low-impact strengthening for six weeks.',
  items: [
    {
      item_key: 'morning_walk',
      label: 'Morning walk',
      category: 'movement',
      frequency: 'daily',
      target_count: 1,
    },
    {
      item_key: 'quad_strength_set',
      label: 'Quadriceps strengthening',
      category: 'movement',
      frequency: 'weekly',
      target_count: 3,
    },
    // Since V-W14-1 every plan must carry this clinician-written line before it can be approved.
    {
      item_key: 'general_urgent_care_clinician_line',
      label: 'When to seek urgent care',
      frequency: 'daily',
      target_count: 1,
      instructions: 'Call the clinic the same day if the knee swells or you cannot bear weight.',
    },
  ],
  notes_for_patient: 'Stop and tell us if the knee swells.',
};

async function selfProfile(token: string): Promise<string> {
  // The self profile is created by user-provider from the user.registered event, a moment after register.
  for (let i = 0; i < 40; i++) {
    const r = await call('GET', '/profiles', token);
    const self = r.status === 200 ? r.body.data.find((p: Json) => p.is_self) : null;
    if (self) return self.id as string;
    await sleep(250);
  }
  throw new Error('self profile never appeared');
}

async function setupAccounts(): Promise<State> {
  log(`creating ${N_PROVIDERS} providers and ${N_PATIENTS} patients through the gateway`);
  const t0 = Date.now();
  const superToken = must(
    await call('POST', '/auth/login', null, {
      email: 'superadmin@longeny.com',
      password: 'SuperAdmin123!@#',
    }),
    'super admin login',
  ).data.accessToken as string;
  const admins = await pool([0, 1, 2], 3, async (i) => {
    const a = await registerActor(`admin${i}`);
    await assignRole(superToken, a, 'admin');
    return a;
  });

  const providers: ProviderVu[] = await pool(
    Array.from({ length: N_PROVIDERS }, (_, i) => i),
    6,
    async (i) => {
      const a = await registerActor(`prov${i}`);
      const reg = must(
        await call('POST', '/providers/register', a.access, {
          businessName: `Load Clinic ${i} ${RUN}`,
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
        }),
        `provider register ${i}`,
      );
      const providerId = reg.data.id as string;
      must(
        await call('POST', `/admin/providers/${providerId}/verify`, superToken, {}),
        `verify ${i}`,
      );
      await assignRole(superToken, a, 'provider');
      return { actor: a, providerId, patients: [] };
    },
  );
  log(`providers ready (${Math.round((Date.now() - t0) / 1000)} s)`);

  const slotsFor = (profile: string) =>
    // check-ins may be dated today or up to 14 days back, one per profile per day (docs/26)
    Array.from({ length: 14 }, (_, d) => ({ profile, date: today(-d) }));
  const shuffle = <T>(xs: T[]) => xs.sort(() => Math.random() - 0.5);

  const patients: PatientVu[] = await pool(
    Array.from({ length: N_PATIENTS }, (_, i) => i),
    8,
    async (i) => {
      const a = await registerActor(`pat${i}`);
      const self = await selfProfile(a.access);
      const profiles = [self];
      if (i % 3 === 0) {
        const dep = must(
          await call('POST', '/profiles', a.access, {
            relation: 'father',
            firstName: `Dep${i}x`,
            lastName: 'Load',
          }),
          `dependent ${i}`,
        );
        profiles.push(dep.data.id as string);
      }
      const leadIdx = i % N_PROVIDERS;
      const lead = providers[leadIdx] as ProviderVu;
      for (const pid of profiles) {
        // The first lead is proposed by an admin, confirmed by the account holder (docs/22).
        const adm = admins[i % admins.length] as Actor;
        const seat = must(
          await call('POST', `/profiles/${pid}/care-team`, adm.access, {
            providerId: lead.providerId,
            role: 'lead',
          }),
          `propose lead ${i}`,
        );
        must(
          await call('POST', `/profiles/${pid}/care-team/${seat.data.id}/consent`, a.access),
          `consent ${i}`,
        );
        const plan = must(
          await call('POST', `/profiles/${pid}/care-plans`, lead.actor.access, PLAN),
          `plan ${i}`,
        );
        must(
          await call(
            'POST',
            `/profiles/${pid}/care-plans/${plan.data.id}/approve`,
            lead.actor.access,
          ),
          `approve ${i}`,
        );
        lead.patients.push(pid);
      }
      const goal = must(
        await call('POST', '/progress/goals', a.access, {
          title: 'Walk 100 km',
          startDate: today(),
          targetValue: 100,
          unit: 'km',
        }),
        `goal ${i}`,
      );
      return {
        actor: a,
        profiles,
        goalId: goal.data.id as string,
        checkInSlots: shuffle(profiles.flatMap(slotsFor)),
        lead: leadIdx,
      };
    },
  );
  log(`patients ready (${Math.round((Date.now() - t0) / 1000)} s total)`);
  return { patients, providers, volume: null };
}

// ── background volume (scripts/perf-seed SQL) ────────────────────────────────────────────────

const perfId = (kind: number, n: number) =>
  `00000000-0000-4${String(kind).padStart(3, '0')}-8000-${n.toString(16).padStart(12, '0')}`;

async function seedVolume(): Promise<VolumeProbes> {
  const sizes = {
    nA: Math.round(14000 * VOLUME),
    nP: Math.round(20000 * VOLUME),
    nProv: 200,
    nLog: Math.round(500000 * VOLUME),
    nAdminActions: Math.round(20000 * VOLUME),
    nNotif: Math.round(100000 * VOLUME),
    nClass: Math.round((50000 / 0.7) * VOLUME),
  };
  const superToken = must(
    await call('POST', '/auth/login', null, {
      email: 'superadmin@longeny.com',
      password: 'SuperAdmin123!@#',
    }),
    'super admin login',
  ).data.accessToken as string;
  const provider = await registerActor('volprovider');
  await assignRole(superToken, provider, 'provider');
  const admin = await registerActor('voladmin');
  await assignRole(superToken, admin, 'admin');
  const patient = await registerActor('volpatient');
  log(`seeding background volume (${sizes.nP} profiles, ${sizes.nLog} access-log rows)`);
  let t = Date.now();
  await psqlFile(DB.core, join(ROOT, 'scripts/perf-seed/core.sql'), {
    ...sizes,
    today: today(),
    perfProviderAuth: provider.authId,
    perfAdminAuth: admin.authId,
    perfPatientAuth: patient.authId,
  });
  log(`core seeded in ${Math.round((Date.now() - t) / 1000)} s`);
  t = Date.now();
  await psqlFile(DB.ai, join(ROOT, 'scripts/perf-seed/ai.sql'), {
    nP: sizes.nP,
    nClass: sizes.nClass,
    today: today(),
  });
  log(`ai-content seeded in ${Math.round((Date.now() - t) / 1000)} s`);
  await psql(DB.core, 'ANALYZE');
  await psql(DB.ai, 'ANALYZE');
  return { provider, admin, patient, leadProfile: perfId(2, 13), patientProfile: perfId(2, 1) };
}

// ── the workload ─────────────────────────────────────────────────────────────────────────────

interface Sample {
  cls: string;
  ms: number;
  status: number;
  expected: boolean;
}
const samples: Sample[] = [];
let measuring = false;
const sessionNote: Record<string, number> = { tokenRefreshes: 0, retried401: 0 };

const pick = <T>(xs: T[]): T => xs[rnd(xs.length)] as T;

interface Vu {
  id: number;
  actor: Actor;
  address: string;
}

/** One measured request. `expect` lists the 4xx codes that are a correct answer, not a failure. */
async function hit(
  vu: Vu,
  cls: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
  expect: string[] = [],
): Promise<void> {
  // A token older than 12 minutes (15 minute expiry) is refreshed the way a client would.
  if (Date.now() - vu.actor.issuedAt > 12 * 60_000) {
    const t0 = performance.now();
    const ok = await refreshActor(vu.actor);
    sessionNote.tokenRefreshes = (sessionNote.tokenRefreshes ?? 0) + 1;
    if (measuring)
      samples.push({
        cls: 'auth: token refresh',
        ms: performance.now() - t0,
        status: ok ? 200 : 401,
        expected: false,
      });
  }
  const t0 = performance.now();
  let status = 0;
  let code = '';
  try {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': vu.address,
        Authorization: `Bearer ${vu.actor.access}`,
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    status = res.status;
    const text = await res.text();
    if (status >= 400) {
      try {
        code = JSON.parse(text)?.error?.code ?? '';
      } catch {}
    }
  } catch {
    status = 0;
  }
  const ms = performance.now() - t0;
  if (!measuring) return;
  const expected = status >= 400 && status < 500 && expect.includes(code);
  samples.push({ cls, ms, status, expected });
}

type Action = { w: number; run: (vu: Vu) => Promise<void> };

function patientActions(p: PatientVu): Action[] {
  const prof = () => pick(p.profiles);
  const W = { 'X-Active-Profile-Id': p.profiles[0] as string };
  return [
    {
      w: 25,
      run: (v) => hit(v, 'read: dashboard (profile)', 'GET', `/profiles/${prof()}/dashboard`),
    },
    { w: 7, run: (v) => hit(v, 'read: dashboard (account list)', 'GET', '/dashboard') },
    { w: 6, run: (v) => hit(v, 'read: profiles list', 'GET', '/profiles') },
    { w: 15, run: (v) => hit(v, 'read: health map', 'GET', `/profiles/${prof()}/health-map`) },
    {
      w: 8,
      run: (v) => hit(v, 'read: reports list (ai-content)', 'GET', `/profiles/${prof()}/reports`),
    },
    {
      w: 6,
      run: (v) => hit(v, 'read: care plan tasks', 'GET', `/profiles/${prof()}/care-plan/tasks`),
    },
    { w: 6, run: (v) => hit(v, 'read: check-ins list', 'GET', `/profiles/${prof()}/check-ins`) },
    { w: 4, run: (v) => hit(v, 'read: care plans', 'GET', `/profiles/${prof()}/care-plans`) },
    { w: 4, run: (v) => hit(v, 'read: progress goals', 'GET', '/progress/goals', undefined, W) },
    {
      w: 3,
      run: (v) => {
        const slot = p.checkInSlots.pop() ?? { profile: p.profiles[0] as string, date: today() };
        return hit(
          v,
          'write: check-in',
          'POST',
          `/profiles/${slot.profile}/check-ins`,
          {
            check_in_date: slot.date,
            entries: [
              { item_key: 'morning_walk', done_count: 1 },
              { item_key: 'quad_strength_set', done_count: 2 },
            ],
            wellbeing_score: 4,
            note: 'Load test check-in.',
          },
          {},
          ['CHECK_IN_EXISTS'],
        );
      },
    },
    {
      w: 6,
      run: (v) =>
        hit(
          v,
          'write: goal progress (task update)',
          'PUT',
          `/progress/goals/${p.goalId}/progress`,
          { currentValue: rnd(100) },
          W,
        ),
    },
  ];
}

function providerActions(p: ProviderVu): Action[] {
  const prof = () => pick(p.patients);
  return [
    {
      w: 20,
      run: (v) =>
        hit(v, 'read: provider queue (my-patients)', 'GET', '/care-team/my-patients?limit=50'),
    },
    { w: 25, run: (v) => hit(v, 'read: case detail', 'GET', `/profiles/${prof()}/case`) },
    { w: 10, run: (v) => hit(v, 'read: health map', 'GET', `/profiles/${prof()}/health-map`) },
    {
      w: 8,
      run: (v) =>
        hit(v, 'read: clinician notes list', 'GET', `/profiles/${prof()}/clinician-notes`),
    },
    { w: 5, run: (v) => hit(v, 'read: care plans', 'GET', `/profiles/${prof()}/care-plans`) },
    {
      w: 5,
      run: (v) => hit(v, 'read: care plan tasks', 'GET', `/profiles/${prof()}/care-plan/tasks`),
    },
    { w: 5, run: (v) => hit(v, 'read: check-ins list', 'GET', `/profiles/${prof()}/check-ins`) },
    {
      w: 12,
      run: (v) =>
        hit(v, 'write: clinician note', 'POST', `/profiles/${prof()}/clinician-notes`, {
          body: `Load test note ${Date.now()}: review in two weeks, continue phase 1.`,
        }),
    },
  ];
}

/** Probes against the seeded background volume (docs/35 endpoints), one VU each, on top of N. */
function volumeActions(kind: 'provider' | 'admin' | 'patient', v: VolumeProbes): Action[] {
  if (kind === 'provider')
    return [
      {
        w: 35,
        run: (x) =>
          hit(
            x,
            'vol read: provider queue (1.5k-patient caseload)',
            'GET',
            '/care-team/my-patients?limit=50',
          ),
      },
      {
        w: 25,
        run: (x) => hit(x, 'vol read: case detail', 'GET', `/profiles/${v.leadProfile}/case`),
      },
      {
        w: 20,
        run: (x) =>
          hit(x, 'vol read: provider adherence report', 'GET', '/providers/me/reports/adherence'),
      },
      {
        w: 20,
        run: (x) =>
          hit(
            x,
            'vol read: provider transitions report',
            'GET',
            '/providers/me/reports/transitions',
          ),
      },
    ];
  if (kind === 'admin')
    return [
      {
        w: 30,
        run: (x) => hit(x, 'vol read: admin console summary', 'GET', '/admin/console/summary'),
      },
      {
        w: 30,
        run: (x) => hit(x, 'vol read: admin console audit', 'GET', '/admin/console/audit?limit=50'),
      },
      {
        w: 20,
        run: (x) =>
          hit(
            x,
            'vol read: admin console providers',
            'GET',
            '/admin/console/providers?state=pending&limit=50',
          ),
      },
      {
        w: 20,
        run: (x) =>
          hit(x, 'vol read: admin outcomes report (90 d)', 'GET', '/admin/reports/outcomes'),
      },
    ];
  return [
    {
      w: 50,
      run: (x) =>
        hit(x, 'vol read: dashboard (profile)', 'GET', `/profiles/${v.patientProfile}/dashboard`),
    },
    {
      w: 50,
      run: (x) => hit(x, 'vol read: health map', 'GET', `/profiles/${v.patientProfile}/health-map`),
    },
  ];
}

async function vuLoop(vu: Vu, actions: Action[], startDelayMs: number, stopAt: () => number) {
  await sleep(startDelayMs);
  const total = actions.reduce((s, a) => s + a.w, 0);
  while (Date.now() < stopAt()) {
    let r = Math.random() * total;
    let a = actions[0] as Action;
    for (const x of actions) {
      r -= x.w;
      if (r < 0) {
        a = x;
        break;
      }
    }
    await a.run(vu);
    await sleep(THINK_MS * (0.5 + Math.random()));
  }
}

// ── resource sampling ────────────────────────────────────────────────────────────────────────

interface ProcSample {
  t: number;
  rssKb: number;
  cpuTicks: number;
}
function readProc(pid: number): ProcSample | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const utime = Number(rest[11]);
    const stime = Number(rest[12]);
    const statm = readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ');
    return { t: Date.now(), rssKb: Number(statm[1]) * 4, cpuTicks: utime + stime };
  } catch {
    return null;
  }
}

interface Resources {
  procs: Record<string, ProcSample[]>;
  pgConnections: Array<Record<string, number>>;
  pgActiveMax: number;
  containerCpu: Array<{ t: number; pg: number; redis: number }>;
  redis: Array<{ t: number; commands: number; clients: number; opsPerSec: number }>;
  lagMs: number[];
}

function startSampler(): { stop: () => Resources } {
  const res: Resources = {
    procs: {},
    pgConnections: [],
    pgActiveMax: 0,
    containerCpu: [],
    redis: [],
    lagMs: [],
  };
  const pids: Array<[string, number]> = [
    ...started.map((s): [string, number] => [s.name, s.pid]),
    ['loadgen', process.pid],
  ];
  const take = () => {
    for (const [name, pid] of pids) {
      const s = readProc(pid);
      if (!s) continue;
      const list = res.procs[name] ?? [];
      list.push(s);
      res.procs[name] = list;
    }
  };
  take();
  const t1 = setInterval(take, 2000);
  let busy = false;
  const t2 = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const rows = await psql(
        'postgres',
        "SELECT coalesce(datname,'-')||'|'||count(*)||'|'||count(*) FILTER (WHERE state='active') FROM pg_stat_activity WHERE datname LIKE 'lt_%' GROUP BY datname",
      );
      const conn: Record<string, number> = {};
      let active = 0;
      for (const line of rows.split('\n').filter(Boolean)) {
        const [d, c, a] = line.split('|');
        conn[d as string] = Number(c);
        active += Number(a);
      }
      res.pgConnections.push(conn);
      res.pgActiveMax = Math.max(res.pgActiveMax, active);
      const usec = async (c: string) =>
        Number(
          (await run(['docker', 'exec', c, 'cat', '/sys/fs/cgroup/cpu.stat'])).out.match(
            /usage_usec (\d+)/,
          )?.[1] ?? 0,
        );
      res.containerCpu.push({
        t: Date.now(),
        pg: await usec(PG.container),
        redis: await usec(REDIS.container),
      });
      const info = (await redisCli('info')).out;
      const g = (k: string) => Number(info.match(new RegExp(`${k}:(\\d+)`))?.[1] ?? 0);
      res.redis.push({
        t: Date.now(),
        commands: g('total_commands_processed'),
        clients: g('connected_clients'),
        opsPerSec: g('instantaneous_ops_per_sec'),
      });
    } catch {}
    busy = false;
  }, 5000);
  // The load generator must not be the bottleneck: its own timer drift shows when it is.
  let last = performance.now();
  const t3 = setInterval(() => {
    const now = performance.now();
    res.lagMs.push(Math.max(0, now - last - 50));
    last = now;
  }, 50);
  return {
    stop: () => {
      clearInterval(t1);
      clearInterval(t2);
      clearInterval(t3);
      take();
      return res;
    },
  };
}

/** The Redis commands and key patterns a few seconds of live traffic actually used (MONITOR, 4 s). */
async function redisHotKeys(seconds = 4) {
  const r = await run([
    'docker',
    'exec',
    REDIS.container,
    'timeout',
    String(seconds),
    'redis-cli',
    '-a',
    REDIS.password,
    '--no-auth-warning',
    'monitor',
  ]);
  const counts = new Map<string, number>();
  let total = 0;
  for (const line of r.out.split('\n')) {
    const m = line.match(/\[\d+ [^\]]+\] "([A-Za-z]+)"(?: "([^"]*)")?/);
    if (!m) continue;
    const key = (m[2] ?? '')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>')
      .replace(/\d{6,}/g, '<n>');
    const k = `${(m[1] as string).toUpperCase()} ${key}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
    total++;
  }
  return {
    seconds,
    total,
    top: [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([k, n]) => ({ key: k, perSec: round(n / seconds) })),
  };
}

async function topStatements(db: string, n = 8) {
  // pg_stat_statements is cluster-wide: keep only this database's rows.
  const mine =
    "dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) AND query NOT ILIKE '%pg_stat%'";
  try {
    const total = await psql(
      db,
      `SELECT coalesce(sum(calls),0)||'|'||coalesce(round(sum(total_exec_time)::numeric),0)||'|0|0|(all statements of this database)' FROM pg_stat_statements WHERE ${mine}`,
    );
    const out = await psql(
      db,
      `SELECT calls||'|'||round(total_exec_time::numeric)||'|'||round(mean_exec_time::numeric,2)||'|'||round(max_exec_time::numeric)||'|'||left(regexp_replace(query,'\\s+',' ','g'),140)
         FROM pg_stat_statements WHERE ${mine} ORDER BY total_exec_time DESC LIMIT ${n}`,
    );
    return `${total}\n${out}`
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [calls, totalMs, mean, max, ...q] = l.split('|');
        return {
          calls: Number(calls),
          totalMs: Number(totalMs),
          meanMs: Number(mean),
          maxMs: Number(max),
          query: q.join('|'),
        };
      });
  } catch {
    return [];
  }
}

// ── one level ────────────────────────────────────────────────────────────────────────────────

interface ClassStats {
  cls: string;
  kind: 'read' | 'write' | 'auth';
  vol: boolean;
  count: number;
  rps: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  errors: number;
  e429: number;
  e5xx: number;
  e401: number;
  other: number;
  expected4xx: number;
}
interface LevelResult {
  label: string;
  vus: number;
  measuredSeconds: number;
  total: number;
  rps: number;
  classes: ClassStats[];
  readP95Worst: number;
  writeP95Worst: number;
  errorRatePct: number;
  errors: number;
  e5xx: number;
  e429: number;
  checkInCreated: number;
  checkInExists: number;
  resources: ReturnType<typeof summariseResources>;
  redisHot: Awaited<ReturnType<typeof redisHotKeys>> | null;
  statements: Record<string, Awaited<ReturnType<typeof topStatements>>>;
  logErrors: Record<string, number>;
}

function classify(list: Sample[], seconds: number): ClassStats[] {
  const by = new Map<string, Sample[]>();
  for (const s of list) {
    const a = by.get(s.cls) ?? [];
    a.push(s);
    by.set(s.cls, a);
  }
  return [...by.entries()]
    .map(([cls, xs]) => {
      const good = xs
        .filter((s) => (s.status >= 200 && s.status < 300) || s.expected)
        .map((s) => s.ms)
        .sort((a, b) => a - b);
      const bad = xs.filter((s) => !((s.status >= 200 && s.status < 300) || s.expected));
      return {
        cls,
        kind: cls.includes('write:') ? 'write' : cls.startsWith('auth') ? 'auth' : 'read',
        vol: cls.startsWith('vol '),
        count: xs.length,
        rps: round(xs.length / seconds),
        p50: round(pct(good, 50)),
        p95: round(pct(good, 95)),
        p99: round(pct(good, 99)),
        max: round(good.at(-1) ?? 0),
        errors: bad.length,
        e429: bad.filter((s) => s.status === 429).length,
        e5xx: bad.filter((s) => s.status >= 500).length,
        e401: bad.filter((s) => s.status === 401).length,
        other: bad.filter(
          (s) =>
            s.status === 0 ||
            (s.status >= 400 && s.status < 500 && s.status !== 429 && s.status !== 401),
        ).length,
        expected4xx: xs.filter((s) => s.expected).length,
      } satisfies ClassStats;
    })
    .sort((a, b) => b.p95 - a.p95);
}

/** Average CPU % (100 = one core) from cumulative microsecond readings. */
function cpuPct(xs: Array<{ t: number; v: number }>): number {
  const a = xs[0];
  const b = xs.at(-1);
  if (!a || !b || b.t <= a.t) return 0;
  return round(((b.v - a.v) / 1000 / (b.t - a.t)) * 100);
}

function summariseResources(r: Resources) {
  const procs: Record<
    string,
    { rssStartMb: number; rssEndMb: number; rssMaxMb: number; cpuAvgPct: number; cpuMaxPct: number }
  > = {};
  for (const [name, xs] of Object.entries(r.procs)) {
    if (xs.length < 2) continue;
    const first = xs[0] as ProcSample;
    const last = xs.at(-1) as ProcSample;
    let cpuMax = 0;
    for (let i = 1; i < xs.length; i++) {
      const a = xs[i - 1] as ProcSample;
      const b = xs[i] as ProcSample;
      cpuMax = Math.max(cpuMax, ((b.cpuTicks - a.cpuTicks) / 100 / ((b.t - a.t) / 1000)) * 100);
    }
    procs[name] = {
      rssStartMb: round(first.rssKb / 1024),
      rssEndMb: round(last.rssKb / 1024),
      rssMaxMb: round(Math.max(...xs.map((x) => x.rssKb)) / 1024),
      cpuAvgPct: round(
        ((last.cpuTicks - first.cpuTicks) / 100 / ((last.t - first.t) / 1000)) * 100,
      ),
      cpuMaxPct: round(cpuMax),
    };
  }
  const pgMax: Record<string, number> = {};
  for (const row of r.pgConnections)
    for (const [d, c] of Object.entries(row)) pgMax[d] = Math.max(pgMax[d] ?? 0, c);
  const lag = [...r.lagMs].sort((a, b) => a - b);
  const rd = r.redis;
  const opsAvg =
    rd.length >= 2
      ? ((rd.at(-1)?.commands ?? 0) - (rd[0]?.commands ?? 0)) /
        (((rd.at(-1)?.t ?? 0) - (rd[0]?.t ?? 0)) / 1000)
      : 0;
  return {
    procs,
    pgConnectionsMax: pgMax,
    pgActiveMax: r.pgActiveMax,
    postgresCpuAvgPct: cpuPct(r.containerCpu.map((x) => ({ t: x.t, v: x.pg }))),
    redisCpuAvgPct: cpuPct(r.containerCpu.map((x) => ({ t: x.t, v: x.redis }))),
    redisOpsPerSecAvg: round(opsAvg),
    redisOpsPerSecPeak: Math.max(0, ...rd.map((x) => x.opsPerSec)),
    redisClientsMax: Math.max(0, ...rd.map((x) => x.clients)),
    loadgenLagP99Ms: round(pct(lag, 99)),
    loadgenLagMaxMs: round(lag.at(-1) ?? 0),
  };
}

function logErrorCounts(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of readdirSync(LOG_DIR)) {
    if (!f.endsWith('.log')) continue;
    const text = readFileSync(join(LOG_DIR, f), 'utf8');
    out[f.replace('.log', '')] = (text.match(/"level":"(error|fatal)"/g) ?? []).length;
  }
  return out;
}

async function runLevel(
  state: State,
  vus: number,
  seconds: number,
  label: string,
  opts: { redisMonitor?: boolean } = {},
): Promise<LevelResult> {
  // A level must start on fresh tokens; a long earlier level or the setup may have aged them.
  await pool(
    [...state.patients, ...state.providers].map((x) => x.actor),
    16,
    (a) => refreshActor(a),
  );
  if (state.volume)
    await Promise.all(
      [state.volume.provider, state.volume.admin, state.volume.patient].map(refreshActor),
    );
  for (const db of [DB.core, DB.ai, DB.auth]) await psql(db, 'SELECT pg_stat_statements_reset()');

  const nProv = Math.min(state.providers.length, Math.max(1, Math.round(vus * 0.15)));
  const nPat = Math.min(state.patients.length, vus - nProv);
  const effective = nProv + nPat;
  if (effective < vus)
    log(`only ${effective} accounts for ${vus} VUs: reduce --levels or add accounts`);
  const vusList: Array<{ vu: Vu; actions: Action[] }> = [];
  let id = 0;
  const addr = (n: number) => `10.${100 + (n >> 16)}.${(n >> 8) & 255}.${n & 255}`;
  for (let i = 0; i < nPat; i++) {
    const p = state.patients[i] as PatientVu;
    vusList.push({ vu: { id, actor: p.actor, address: addr(id++) }, actions: patientActions(p) });
  }
  for (let i = 0; i < nProv; i++) {
    const p = state.providers[i] as ProviderVu;
    vusList.push({ vu: { id, actor: p.actor, address: addr(id++) }, actions: providerActions(p) });
  }
  if (state.volume) {
    const v = state.volume;
    for (const [kind, actor] of [
      ['provider', v.provider],
      ['admin', v.admin],
      ['patient', v.patient],
    ] as const)
      vusList.push({ vu: { id, actor, address: addr(id++) }, actions: volumeActions(kind, v) });
  }

  log(
    `${label}: ${effective} VUs (${nPat} patients, ${nProv} providers${state.volume ? ', +3 volume probes' : ''}), ${RAMP} s ramp + ${seconds} s measured`,
  );
  samples.length = 0;
  measuring = false;
  const sampler = startSampler();
  const startAt = Date.now();
  const measureFrom = startAt + RAMP * 1000;
  const stopAt = measureFrom + seconds * 1000;
  setTimeout(() => {
    measuring = true;
  }, RAMP * 1000);
  let hot: LevelResult['redisHot'] = null;
  if (opts.redisMonitor)
    setTimeout(
      async () => {
        hot = await redisHotKeys();
      },
      (RAMP + Math.min(20, seconds / 2)) * 1000,
    );
  const loops = vusList.map(({ vu, actions }, i) =>
    vuLoop(vu, actions, (i / vusList.length) * RAMP * 1000, () => stopAt),
  );
  await Promise.all(loops);
  measuring = false;
  await sleep(500);
  const resources = summariseResources(sampler.stop());
  const classes = classify(samples, seconds);
  const total = samples.length;
  const errors = classes.reduce((s, c) => s + c.errors, 0);
  const readsMain = classes.filter((c) => c.kind === 'read' && !c.vol);
  const writes = classes.filter((c) => c.kind === 'write');
  const ci = classes.find((c) => c.cls === 'write: check-in');
  const statements: LevelResult['statements'] = {};
  for (const [name, db] of [
    ['core', DB.core],
    ['ai', DB.ai],
    ['auth', DB.auth],
  ] as const)
    statements[name] = await topStatements(db);
  return {
    label,
    vus: effective,
    measuredSeconds: seconds,
    total,
    rps: round(total / seconds),
    classes,
    readP95Worst: Math.max(0, ...readsMain.map((c) => c.p95)),
    writeP95Worst: Math.max(0, ...writes.map((c) => c.p95)),
    errorRatePct: round((errors / Math.max(1, total)) * 100, 3),
    errors,
    e5xx: classes.reduce((s, c) => s + c.e5xx, 0),
    e429: classes.reduce((s, c) => s + c.e429, 0),
    checkInCreated: (ci?.count ?? 0) - (ci?.expected4xx ?? 0) - (ci?.errors ?? 0),
    checkInExists: ci?.expected4xx ?? 0,
    resources,
    redisHot: hot,
    statements,
    logErrors: logErrorCounts(),
  };
}

// ── report ───────────────────────────────────────────────────────────────────────────────────

function markdown(l: LevelResult): string {
  const rows = l.classes.map(
    (c) =>
      `| ${c.cls} | ${c.count} | ${c.rps} | ${c.p50} | ${c.p95} | ${c.p99} | ${c.max} | ${c.errors}${c.e429 ? ` (429: ${c.e429})` : ''}${c.e5xx ? ` (5xx: ${c.e5xx})` : ''}${c.expected4xx ? ` +${c.expected4xx} expected 409` : ''} |`,
  );
  const procs = Object.entries(l.resources.procs)
    .map(
      ([n, p]) =>
        `| ${n} | ${p.rssStartMb} | ${p.rssEndMb} | ${p.rssMaxMb} | ${p.cpuAvgPct} | ${p.cpuMaxPct} |`,
    )
    .join('\n');
  return [
    `### ${l.label}: ${l.vus} VUs, ${l.measuredSeconds} s measured`,
    '',
    `${l.total} requests, ${l.rps} req/s, error rate ${l.errorRatePct}% (${l.errors}), 5xx ${l.e5xx}, 429 ${l.e429}; worst read p95 ${l.readP95Worst} ms, worst write p95 ${l.writeP95Worst} ms.`,
    `Check-ins created ${l.checkInCreated}, answered 409 (day already recorded) ${l.checkInExists}.`,
    '',
    '| Endpoint class | Requests | req/s | p50 ms | p95 ms | p99 ms | max ms | Errors |',
    '|---|---|---|---|---|---|---|---|',
    ...rows,
    '',
    '| Process | RSS start MB | RSS end MB | RSS max MB | CPU avg % | CPU max % |',
    '|---|---|---|---|---|---|',
    procs,
    '',
    `Postgres connections (max per database): ${JSON.stringify(l.resources.pgConnectionsMax)}; active statements at once (max): ${l.resources.pgActiveMax}; Postgres container CPU ${l.resources.postgresCpuAvgPct}% (100 = one core), Redis ${l.resources.redisCpuAvgPct}%. Redis ${l.resources.redisOpsPerSecAvg} ops/s average, ${l.resources.redisOpsPerSecPeak} peak, ${l.resources.redisClientsMax} clients. Load generator timer lag p99 ${l.resources.loadgenLagP99Ms} ms, max ${l.resources.loadgenLagMaxMs} ms. Error lines in service logs: ${JSON.stringify(l.logErrors)}.`,
    '',
  ].join('\n');
}

// ── main ─────────────────────────────────────────────────────────────────────────────────────

let cleaning = false;
async function teardown() {
  if (cleaning) return;
  cleaning = true;
  if (KEEP) {
    log(
      `--keep: leaving ${started.length} service(s) and the containers running (logs: ${LOG_DIR})`,
    );
    return;
  }
  stopServices();
  await removeContainers();
  log('scratch containers removed, services stopped');
}
process.on('SIGINT', async () => {
  await teardown();
  process.exit(130);
});
process.on('SIGTERM', async () => {
  await teardown();
  process.exit(143);
});

async function main() {
  const dot = loadDotEnv();
  const env = serviceEnv(dot);
  for (const k of [
    'AUTH_DATABASE_URL',
    'CORE_DATABASE_URL',
    'BOOKING_DATABASE_URL',
    'AI_CONTENT_DATABASE_URL',
    'PAYMENT_DATABASE_URL',
  ] as const) {
    if (!env[k]?.includes(`:${PG.port}/lt_`))
      throw new Error(`${k} does not point at the scratch database`);
  }

  let state: State;
  if (REUSE) {
    if (!existsSync(STATE_FILE)) throw new Error(`--reuse: ${STATE_FILE} not found`);
    state = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as State;
    if (state.logDir) LOG_DIR = state.logDir;
    for (const k of ['gateway', 'auth', 'user', 'booking', 'ai', 'payment'] as const)
      await waitHealthy(PORT[k], SERVICES[k].health, 5);
    // The services belong to the earlier run; sample (and, without --keep, stop) them by their pids.
    for (const k of ['gateway', 'auth', 'user', 'booking', 'ai', 'payment'] as const) {
      const ss = await run(['ss', '-lptnH', `sport = :${PORT[k]}`]);
      const pid = Number(ss.out.match(/pid=(\d+)/)?.[1]);
      if (pid) started.push({ pid, name: k });
    }
    log(
      'reusing the stack and accounts from an earlier --keep run; logging every account in again',
    );
    // Refresh tokens rotate on use, so those in the state file are stale after any earlier run.
    const actors = [...state.patients, ...state.providers].map((x) => x.actor);
    if (state.volume) actors.push(state.volume.provider, state.volume.admin, state.volume.patient);
    await pool(actors, 12, async (a) => {
      Object.assign(a, await loginActor(a.email));
    });
  } else {
    await portsFree();
    await startContainers();
    await createDatabases();
    await migrateAndSeed(env);
    await startService('auth', env);
    await startService('booking', env);
    await startService('payment', env);
    await startService('gateway', env);
    let volume: VolumeProbes | null = null;
    if (VOLUME > 0) volume = await seedVolume();
    await startService('user', env);
    await startService('ai', env);
    await installAppendOnly();
    await waitHealthy(PORT.gateway, 'gateway');
    state = await setupAccounts();
    state.volume = volume;
    if (volume) log(`volume probes ready: lead profile ${volume.leadProfile}`);
    state.logDir = LOG_DIR;
    writeFileSync(STATE_FILE, JSON.stringify(state));
  }

  const results: {
    levels: LevelResult[];
    soak: LevelResult | null;
    meta: Record<string, unknown>;
  } = {
    levels: [],
    soak: null,
    meta: {
      startedAt: new Date().toISOString(),
      host: {
        cpus: (await run(['nproc'])).out.trim(),
        mem: (await run(['free', '-m'])).out.split('\n')[1]?.trim(),
      },
      thinkMs: THINK_MS,
      duration: DURATION,
      ramp: RAMP,
      volumeScale: VOLUME,
      accounts: { patients: state.patients.length, providers: state.providers.length },
      limitsMultiplier: 1000,
      logDir: LOG_DIR,
    },
  };
  let monitored = false;
  for (const vus of LEVELS) {
    const redisMonitor = !monitored && vus >= 100;
    if (redisMonitor) monitored = true;
    const r = await runLevel(state, vus, DURATION, `level ${vus}`, { redisMonitor });
    results.levels.push(r);
    console.log(markdown(r));
    writeFileSync(OUT, JSON.stringify(results, null, 2));
  }
  if (SOAK_SECONDS > 0) {
    const r = await runLevel(state, SOAK_VUS, SOAK_SECONDS, `soak ${SOAK_VUS} VUs`);
    results.soak = r;
    console.log(markdown(r));
    writeFileSync(OUT, JSON.stringify(results, null, 2));
  }
  log(`results: ${OUT}`);
}

try {
  await main();
} catch (e) {
  console.error('[load] FAILED:', e instanceof Error ? e.stack : e);
  process.exitCode = 1;
} finally {
  await teardown();
}
process.exit(process.exitCode ?? 0);
