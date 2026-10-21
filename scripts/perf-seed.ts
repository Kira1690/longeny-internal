/**
 * Reproducible performance run on SYNTHETIC volume (M-W13-1, G122, docs/35-performance.md).
 *
 * It never touches the dev database. It starts its own Postgres (container `longeny-perf-pg`, port
 * 5546) and its own Redis (`longeny-perf-redis`, port 6391), creates the scratch databases `perf_core`
 * (user-provider) and `perf_ai` (ai-content) from the REAL migrations, fills them with fictitious
 * data by SQL (scripts/perf-seed/core.sql and ai.sql: generate_series, no random(), same result
 * every run), starts a REAL user-provider and a REAL ai-content pointed at them (on :3326 / :3327),
 * and times the heavy endpoints over HTTP with REAL logins (three accounts through auth-service: a
 * provider, an admin and a patient; their auth ids are the ones the synthetic users rows carry).
 * Postgres runs with pg_stat_statements and auto_explain, so the statements each endpoint ran and
 * the plans of the slow ones come from the server, not from a guess.
 *
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3001 bun run scripts/perf-seed.ts [options]
 *
 *   --scale <n>     volume factor, 1 = 20,000 profiles / 200 providers / 60,000 seats /
 *                   ~490,000 check-ins / ~210,000 transitions / 500,000 access-log rows. Default 1.
 *   --phase <p>     before | jit | after | both | all (default both). `before` is the state without the
 *                   performance migration (0019): its indexes dropped and JIT on. `jit` is JIT off, still
 *                   no indexes. `after` is the migration as shipped (indexes and JIT off). `both` runs
 *                   before and after, `all` runs the three, so each effect can be told apart. The
 *                   services are restarted for every phase (a database setting reaches new connections only).
 *   --samples <n>   timed requests per endpoint (default 25; warm-up of 2 extra, not counted).
 *   --reuse         keep the scratch databases and the data from an earlier --keep run (skips seeding).
 *   --keep          leave the containers and databases running afterwards (default: drop everything).
 *   --out <file>    write the full results (JSON: timings, statements, plans) to this file.
 *
 * Needs: docker, the auth-service of the dev stack (AUTH_URL), the image pgvector/pgvector:pg16 and
 * redis:7-alpine locally, free ports 5546, 6391, 3326, 3327. It stops only the processes it started.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ── options ──────────────────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const opt = (name: string, dflt: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? dflt) : dflt;
};
const flag = (name: string) => args.includes(`--${name}`);
const SCALE = Number(opt('scale', '1'));
const PHASE = opt('phase', 'both') as 'before' | 'jit' | 'after' | 'both' | 'all';
const SAMPLES = Number(opt('samples', '25'));
const REUSE = flag('reuse');
const KEEP = flag('keep') || REUSE;
const OUT = opt('out', '');

const ROOT = join(import.meta.dir, '..');
const PG = {
  container: 'longeny-perf-pg',
  port: 5546,
  user: 'longeny',
  password: 'perf_scratch_pw',
};
const REDIS = { container: 'longeny-perf-redis', port: 6391 };
const DB_CORE = 'perf_core';
const DB_AI = 'perf_ai';
const UP_PORT = 3326;
const AI_PORT = 3327;
const UP = `http://localhost:${UP_PORT}`;
const AUTH = process.env.AUTH_URL ?? 'http://localhost:3001';
const PASSWORD = 'PerfScratch123!@#x';
const MIGRATION_0019_GLOB = /^0019_.*\.sql$/;

// A scratch database is the only thing this script writes to. These assertions make a typo or a
// copied environment fatal instead of destructive.
const CORE_URL = `postgresql://${PG.user}:${PG.password}@127.0.0.1:${PG.port}/${DB_CORE}`;
const AI_URL = `postgresql://${PG.user}:${PG.password}@127.0.0.1:${PG.port}/${DB_AI}`;
for (const devVar of ['CORE_DATABASE_URL', 'AI_CONTENT_DATABASE_URL', 'AUTH_DATABASE_URL']) {
  const v = process.env[devVar];
  if (v && (v === CORE_URL || v === AI_URL))
    throw new Error(`${devVar} already points at the scratch DB`);
}
if (!(SCALE > 0 && SCALE <= 5)) throw new Error('--scale must be in (0, 5]');

// ── helpers ──────────────────────────────────────────────────────────────────────────────────

const log = (m: string) => console.error(`[perf] ${m}`);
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
  const code = await p.exited;
  return { code, out, err };
}

/** psql inside the scratch container, one database, tuples only. */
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
async function psqlFile(db: string, file: string, vars: Record<string, string | number>) {
  const v = Object.entries(vars).flatMap(([k, x]) => ['-v', `${k}=${x}`]);
  const r = await run(
    ['docker', 'exec', '-i', PG.container, 'psql', '-U', PG.user, '-d', db, '-q', ...v],
    { stdin: file },
  );
  if (r.code !== 0 || /ERROR/.test(r.err))
    throw new Error(`psql -f ${file}: ${r.err.trim().slice(0, 600)}`);
}

const perfId = (kind: number, n: number) =>
  `00000000-0000-4${String(kind).padStart(3, '0')}-8000-${n.toString(16).padStart(12, '0')}`;

const pct = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;

async function waitHealthy(url: string, what: string) {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${url}/health`)).ok) return;
    } catch {}
    await Bun.sleep(1000);
  }
  throw new Error(`${what} did not become healthy at ${url}`);
}

// ── real logins ──────────────────────────────────────────────────────────────────────────────

async function authCall(method: string, path: string, token: string | null, body?: unknown) {
  const res = await fetch(`${AUTH}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': '10.201.0.1',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { data?: unknown } };
}
async function loginToken(email: string): Promise<string> {
  const r = await authCall('POST', '/auth/login', null, { email, password: PASSWORD });
  if (r.status !== 200) throw new Error(`login ${email}: ${r.status} ${JSON.stringify(r.body)}`);
  return (r.body.data as { accessToken: string }).accessToken;
}
const subOf = (jwt: string) =>
  JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString()).sub as string;

interface Actor {
  email: string;
  role?: 'provider' | 'admin';
  authId: string;
  token: string;
}
async function actor(label: string, role?: 'provider' | 'admin'): Promise<Actor> {
  const email = `perf-${label}@longeny.test`;
  const reg = await authCall('POST', '/auth/register', null, {
    email,
    password: PASSWORD,
    firstName: 'Perf',
    lastName: label,
  });
  if (reg.status !== 201 && reg.status !== 409)
    throw new Error(`register ${label}: ${reg.status} ${JSON.stringify(reg.body)}`);
  let token = await loginToken(email);
  const authId = subOf(token);
  if (role) {
    const sup = await superToken();
    const roles = await authCall('GET', '/auth/roles', sup);
    const rid = (roles.body.data as Array<{ id: string; name: string }>).find(
      (r) => r.name === role,
    )?.id;
    if (!rid) throw new Error(`role ${role} not found`);
    const put = await authCall('PUT', `/auth/users/${authId}/roles`, sup, { roleIds: [rid] });
    if (put.status !== 200)
      throw new Error(`assign ${role}: ${put.status} ${JSON.stringify(put.body)}`);
    token = await loginToken(email);
  }
  return { email, role, authId, token };
}
// superadmin login uses the committed local super admin (testing/real-api.ts), the one credential tests may use.
async function superToken() {
  const r = await authCall('POST', '/auth/login', null, {
    email: 'superadmin@longeny.com',
    password: 'SuperAdmin123!@#',
  });
  if (r.status !== 200) throw new Error(`super admin login: ${r.status}`);
  return (r.body.data as { accessToken: string }).accessToken;
}
const refresh = async (a: Actor) => {
  a.token = await loginToken(a.email);
};

// ── infrastructure ───────────────────────────────────────────────────────────────────────────

async function ensureContainers() {
  const have = (await run(['docker', 'ps', '-a', '--format', '{{.Names}}'])).out.split('\n');
  if (!have.includes(PG.container)) {
    log('starting scratch Postgres (pg_stat_statements + auto_explain)');
    const r = await run([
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
      'shared_preload_libraries=pg_stat_statements,auto_explain',
      '-c',
      'pg_stat_statements.track=all',
      '-c',
      'auto_explain.log_min_duration=100',
      '-c',
      'auto_explain.log_analyze=on',
      '-c',
      'auto_explain.log_buffers=on',
      '-c',
      'auto_explain.log_nested_statements=on',
      '-c',
      'log_line_prefix=%m [%p] %d ',
      '-c',
      'track_io_timing=on',
      '-c',
      'max_wal_size=4GB',
      '-c',
      'shared_buffers=128MB',
    ]);
    if (r.code !== 0) throw new Error(`docker run postgres: ${r.err}`);
  } else if (
    !(await run(['docker', 'ps', '--format', '{{.Names}}'])).out.split('\n').includes(PG.container)
  ) {
    await run(['docker', 'start', PG.container]);
  }
  if (!have.includes(REDIS.container)) {
    const r = await run([
      'docker',
      'run',
      '-d',
      '--name',
      REDIS.container,
      '-p',
      `127.0.0.1:${REDIS.port}:6379`,
      'redis:7-alpine',
    ]);
    if (r.code !== 0) throw new Error(`docker run redis: ${r.err}`);
  } else {
    await run(['docker', 'start', REDIS.container]);
  }
  for (let i = 0; i < 40; i++) {
    const r = await run(['docker', 'exec', PG.container, 'pg_isready', '-U', PG.user]);
    if (r.code === 0) return;
    await Bun.sleep(500);
  }
  throw new Error('scratch Postgres did not start');
}

async function createDatabases() {
  for (const db of [DB_CORE, DB_AI]) {
    await psql('postgres', `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    await psql('postgres', `CREATE DATABASE ${db}`);
    await psql(db, 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
  }
  await psql(DB_AI, 'CREATE EXTENSION IF NOT EXISTS vector');
  // Plans of anything slower than 50 ms go to the server log, for every connection the services open.
  for (const db of [DB_CORE, DB_AI])
    await psql('postgres', `ALTER DATABASE ${db} SET auto_explain.log_min_duration = 50`);
}

async function migrate() {
  for (const [dir, env] of [
    ['user-provider-service', { CORE_DATABASE_URL: CORE_URL }],
    ['ai-content-service', { AI_CONTENT_DATABASE_URL: AI_URL }],
  ] as const) {
    const r = await run(['bunx', 'drizzle-kit', 'migrate'], { cwd: join(ROOT, 'apps', dir), env });
    if (r.code !== 0 || /ERROR|PostgresError/.test(r.out + r.err)) {
      throw new Error(`migrate ${dir}: ${(r.out + r.err).slice(-800)}`);
    }
    log(`${dir}: migrations applied`);
  }
  // Reference data the product never creates through an API: the active domain config and the
  // marker dictionary (the same seed commands a fresh deployment runs).
  for (const script of ['db:seed-rro-domain', 'db:seed-reference']) {
    const r = await run(['bun', 'run', script], {
      cwd: join(ROOT, 'apps/ai-content-service'),
      env: { AI_CONTENT_DATABASE_URL: AI_URL },
    });
    if (r.code !== 0) throw new Error(`ai-content ${script}: ${(r.out + r.err).slice(-500)}`);
  }
  const n = await psql(DB_CORE, 'SELECT count(*) FROM drizzle.__drizzle_migrations');
  log(`core migrations recorded: ${n}`);
}

/** The indexes the performance migration creates (parsed from the file), or [] when there is none. */
function perfMigration(): { file: string; sql: string; indexes: string[] } | null {
  const dir = join(ROOT, 'apps/user-provider-service/src/db/migrations');
  const file = readdirSync(dir).find((f) => MIGRATION_0019_GLOB.test(f));
  if (!file) return null;
  const sql = readFileSync(join(dir, file), 'utf8');
  const indexes = [
    ...sql.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF NOT EXISTS\s+)?"?([a-z0-9_]+)"?/gi),
  ].map((m) => m[1] as string);
  return { file, sql, indexes };
}

// ── seeding ──────────────────────────────────────────────────────────────────────────────────

const sizes = {
  nA: Math.round(14000 * SCALE),
  nP: Math.round(20000 * SCALE),
  nProv: 200,
  nLog: Math.round(500000 * SCALE),
  nAdminActions: Math.round(20000 * SCALE),
  nNotif: Math.round(100000 * SCALE),
  // generated rows; 30% fall on profiles still at intake and are skipped, leaving about 50,000 at scale 1
  nClass: Math.round((50000 / 0.7) * SCALE),
};

async function seed(actors: { provider: Actor; admin: Actor; patient: Actor }) {
  const today = new Date().toISOString().slice(0, 10);
  log(`seeding core (${sizes.nP} profiles, ${sizes.nProv} providers)`);
  let t = Date.now();
  await psqlFile(DB_CORE, join(ROOT, 'scripts/perf-seed/core.sql'), {
    ...sizes,
    today,
    perfProviderAuth: actors.provider.authId,
    perfAdminAuth: actors.admin.authId,
    perfPatientAuth: actors.patient.authId,
  });
  log(`core seeded in ${((Date.now() - t) / 1000).toFixed(0)} s`);
  t = Date.now();
  await psqlFile(DB_AI, join(ROOT, 'scripts/perf-seed/ai.sql'), {
    nP: sizes.nP,
    nClass: sizes.nClass,
    today,
  });
  log(`ai-content seeded in ${((Date.now() - t) / 1000).toFixed(0)} s`);
}

async function volumes() {
  const q = (db: string, t: string) => psql(db, `SELECT count(*) FROM ${t}`);
  const tables: Array<[string, string]> = [
    [DB_CORE, 'users'],
    [DB_CORE, 'profiles'],
    [DB_CORE, 'providers'],
    [DB_CORE, 'care_team_member'],
    [DB_CORE, 'care_plan_task'],
    [DB_CORE, 'care_plan_check_in'],
    [DB_CORE, 'rro_transition'],
    [DB_CORE, 'rro_domain_state'],
    [DB_CORE, 'profile_outcome'],
    [DB_CORE, 'profile_red_flags'],
    [DB_CORE, 'reassessment_trigger'],
    [DB_CORE, 'phi_access_log'],
    [DB_CORE, 'admin_actions'],
    [DB_CORE, 'notification_log'],
    [DB_AI, 'rro_classifications'],
  ];
  const out: Record<string, number> = {};
  for (const [db, t] of tables) out[t] = Number(await q(db, t));
  out['caseload(provider 1, active)'] = Number(
    await psql(
      DB_CORE,
      `SELECT count(*) FROM care_team_member WHERE provider_user_id = '${perfId(1, sizes.nA + 1)}' AND status = 'active'`,
    ),
  );
  return out;
}

// ── services ─────────────────────────────────────────────────────────────────────────────────

function spawnService(name: string, dir: string, env: Record<string, string>) {
  const p = Bun.spawn(['bun', 'run', 'src/index.ts'], {
    cwd: join(ROOT, 'apps', dir),
    env: { ...process.env, ...env },
    stdout: Bun.file(`/tmp/perf-${name}.log`),
    stderr: Bun.file(`/tmp/perf-${name}.log`),
  });
  started.push({ pid: p.pid, name });
  return p;
}

async function startServices() {
  const common = {
    NODE_ENV: 'development',
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: String(REDIS.port),
    // The three budgets this run would otherwise trip by timing one endpoint 25 times a minute.
    LIMITS_REPORTS_MAX: '100000',
    LIMITS_ADMIN_REPORTS_MAX: '100000',
    LIMITS_ADMIN_CONSOLE_MAX: '100000',
    LIMITS_CASE_DETAIL_MAX: '100000',
    LIMITS_HEALTH_MAP_MAX: '100000',
    LIMITS_DASHBOARD_MAX: '100000',
    LIMITS_CARE_TEAM_MINE_MAX: '100000',
    LIMITS_PROFILES_MAX: '100000',
  };
  spawnService('perf-ai-content', 'ai-content-service', {
    ...common,
    AI_CONTENT_SERVICE_PORT: String(AI_PORT),
    AI_CONTENT_DATABASE_URL: AI_URL,
    USER_PROVIDER_SERVICE_URL: UP,
    REPORT_READER_ENABLED: 'false',
  });
  spawnService('perf-user-provider', 'user-provider-service', {
    ...common,
    USER_PROVIDER_SERVICE_PORT: String(UP_PORT),
    CORE_DATABASE_URL: CORE_URL,
    AI_CONTENT_SERVICE_URL: `http://localhost:${AI_PORT}`,
    // No in-process reminder job on a database full of synthetic recipients.
    CHECKIN_REMINDER_POLL_MS: '0',
  });
  await waitHealthy(`http://localhost:${AI_PORT}`, 'scratch ai-content');
  await waitHealthy(UP, 'scratch user-provider');
}

function stopServices() {
  for (const s of started.splice(0)) {
    try {
      process.kill(s.pid);
    } catch {}
  }
}

// ── the workload ─────────────────────────────────────────────────────────────────────────────

interface Probe {
  name: string;
  actor: 'provider' | 'admin' | 'patient';
  method?: string;
  path: string;
}
const PATIENT_PROFILE = perfId(2, 1);
const LEAD_PROFILE = perfId(2, 13); // provider 1 is the lead here
const probes: Probe[] = [
  {
    name: 'provider queue (my-patients)',
    actor: 'provider',
    path: '/care-team/my-patients?limit=50',
  },
  {
    name: 'provider transitions report',
    actor: 'provider',
    path: '/providers/me/reports/transitions',
  },
  { name: 'provider adherence report', actor: 'provider', path: '/providers/me/reports/adherence' },
  { name: 'admin outcomes report', actor: 'admin', path: '/admin/reports/outcomes' },
  {
    name: 'admin outcomes report (366 days)',
    actor: 'admin',
    path: `/admin/reports/outcomes?from=${new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10)}&to=${new Date().toISOString().slice(0, 10)}`,
  },
  { name: 'admin console summary', actor: 'admin', path: '/admin/console/summary' },
  {
    name: 'admin console providers (pending)',
    actor: 'admin',
    path: '/admin/console/providers?state=pending&limit=50',
  },
  {
    name: 'admin console audit (all types)',
    actor: 'admin',
    path: '/admin/console/audit?limit=50',
  },
  {
    name: 'admin console audit (access_denied)',
    actor: 'admin',
    path: '/admin/console/audit?type=access_denied&limit=50',
  },
  { name: 'dashboard account list', actor: 'patient', path: '/dashboard' },
  {
    name: 'dashboard (one profile)',
    actor: 'patient',
    path: `/profiles/${PATIENT_PROFILE}/dashboard`,
  },
  {
    name: 'health map (one profile)',
    actor: 'patient',
    path: `/profiles/${PATIENT_PROFILE}/health-map`,
  },
  {
    name: 'case detail (provider, one profile)',
    actor: 'provider',
    path: `/profiles/${LEAD_PROFILE}/case`,
  },
];

interface Stat {
  calls: number;
  mean: number;
  max: number;
  rows: number;
  hit: number;
  read: number;
  query: string;
  db: string;
}
interface Timing {
  name: string;
  status: number;
  samples: number;
  p50: number;
  p95: number;
  max: number;
  first: number;
  bytes: number;
  statements: Stat[];
  plans: string[];
}

/** Server log entries (auto_explain) written since `sinceIso`, one string per slow statement. */
async function slowPlans(sinceIso: string): Promise<string[]> {
  const r = await run(['docker', 'logs', '--since', sinceIso, PG.container]);
  const text = r.out + r.err;
  const entries: string[] = [];
  let cur: string[] = [];
  for (const line of text.split('\n')) {
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ \w+ \[\d+\] /.test(line)) {
      if (cur.length) entries.push(cur.join('\n'));
      cur = [line];
    } else cur.push(line);
  }
  if (cur.length) entries.push(cur.join('\n'));
  return entries.filter((e) => /duration: [\d.]+ ms\s+plan:/.test(e) && /perf_(core|ai)/.test(e));
}

async function topStatements(): Promise<Stat[]> {
  const out: Stat[] = [];
  for (const db of [DB_CORE, DB_AI]) {
    const rows = await psql(
      db,
      `SELECT calls, round(mean_exec_time::numeric, 1), round(max_exec_time::numeric, 1), rows, shared_blks_hit, shared_blks_read,
              replace(left(query, 220), E'\\n', ' ')
         FROM pg_stat_statements
        WHERE dbid = (SELECT oid FROM pg_database WHERE datname = '${db}')
          AND query NOT ILIKE '%pg_stat_statements%' AND query NOT ILIKE 'SET %' AND query NOT ILIKE 'BEGIN%' AND query NOT ILIKE 'COMMIT%'
        ORDER BY total_exec_time DESC LIMIT 4`,
    );
    for (const line of rows.split('\n').filter(Boolean)) {
      const [calls, mean, max, r, hit, read, ...q] = line.split('|');
      out.push({
        calls: Number(calls),
        mean: Number(mean),
        max: Number(max),
        rows: Number(r),
        hit: Number(hit),
        read: Number(read),
        query: q.join('|'),
        db,
      });
    }
  }
  return out.sort((a, b) => b.mean * b.calls - a.mean * a.calls).slice(0, 5);
}

async function measure(actors: Record<Probe['actor'], Actor>): Promise<Timing[]> {
  const results: Timing[] = [];
  for (const p of probes) {
    const who = actors[p.actor];
    await refresh(who);
    for (const db of [DB_CORE, DB_AI]) await psql(db, 'SELECT pg_stat_statements_reset()');
    const since = new Date().toISOString();
    const times: number[] = [];
    let status = 0;
    let bytes = 0;
    let first = 0;
    for (let i = 0; i < SAMPLES + 2; i++) {
      const t0 = performance.now();
      const res = await fetch(`${UP}${p.path}`, {
        method: p.method ?? 'GET',
        headers: { Authorization: `Bearer ${who.token}`, 'X-Forwarded-For': '10.202.0.1' },
      });
      const body = await res.text();
      const ms = performance.now() - t0;
      status = res.status;
      bytes = body.length;
      if (i === 0) first = ms;
      if (i >= 2) times.push(ms);
      if (status !== 200) break;
    }
    const sorted = [...times].sort((a, b) => a - b);
    results.push({
      name: p.name,
      status,
      samples: times.length,
      p50: pct(sorted, 50),
      p95: pct(sorted, 95),
      max: sorted[sorted.length - 1] ?? 0,
      first,
      bytes,
      statements: await topStatements(),
      plans: await slowPlans(since),
    });
    const r = results[results.length - 1] as Timing;
    log(
      `${r.name}: HTTP ${r.status}, p50 ${r.p50.toFixed(0)} ms, p95 ${r.p95.toFixed(0)} ms (first ${r.first.toFixed(0)} ms)`,
    );
  }
  return results;
}

/** The internal jobs at volume, through the real client script (HMAC signed, as the timers send them). */
async function jobTimings() {
  const out: Array<{ job: string; run: number; seconds: number; code: number; line: string }> = [];
  for (const job of ['outcomes-compute', 'outcomes-compute', 'reassessment-scan', 'consent-scan']) {
    const t0 = performance.now();
    const r = await run([join(ROOT, 'infrastructure/ops/internal-job.sh'), job], {
      env: { USER_PROVIDER_SERVICE_URL: UP, SCAN_TIMEOUT_SEC: '1500' },
    });
    const seconds = (performance.now() - t0) / 1000;
    const runNo = out.filter((o) => o.job === job).length + 1;
    out.push({
      job,
      run: runNo,
      seconds,
      code: r.code,
      line: (r.out + r.err).trim().split('\n').pop()?.slice(0, 260) ?? '',
    });
    log(`${job} run ${runNo}: ${seconds.toFixed(1)} s, exit ${r.code}`);
  }
  return out;
}

// ── report ───────────────────────────────────────────────────────────────────────────────────

function seqScans(plan: string) {
  return [
    ...plan.matchAll(
      /Seq Scan on (\w+)[^\n]*\n(?:[^\n]*\n){0,3}?[^\n]*Rows Removed by Filter: (\d+)/g,
    ),
  ].map((m) => `${m[1]} (${m[2]} rows removed)`);
}

function print(label: string, t: Timing[]) {
  console.log(`\n### ${label}\n`);
  console.log(
    '| Endpoint | HTTP | p50 ms | p95 ms | max ms | first ms | bytes | < 300 ms p95 |\n|---|---|---|---|---|---|---|---|',
  );
  for (const r of t) {
    console.log(
      `| ${r.name} | ${r.status} | ${r.p50.toFixed(0)} | ${r.p95.toFixed(0)} | ${r.max.toFixed(0)} | ${r.first.toFixed(0)} | ${r.bytes} | ${r.p95 < 300 ? 'yes' : '**NO**'} |`,
    );
  }
  console.log('\nSlowest statements per endpoint (pg_stat_statements: calls, mean ms, max ms):\n');
  for (const r of t) {
    console.log(`- ${r.name}`);
    for (const s of r.statements.slice(0, 3)) {
      console.log(
        `    - ${s.calls} x, mean ${s.mean} ms, max ${s.max} ms, ${s.rows} rows, ${s.db}: ${s.query.slice(0, 150)}`,
      );
    }
    const scans = new Set(r.plans.flatMap(seqScans));
    if (scans.size)
      console.log(`    - sequential scans in plans over 50 ms: ${[...scans].join('; ')}`);
  }
}

function compare(result: Record<string, Timing[]>, sets: string[]) {
  console.log('\n### Before / after (p95 ms)\n');
  console.log(
    `| Endpoint | ${sets.join(' | ')} | target < 300 ms |\n|---|${sets.map(() => '---|').join('')}---|`,
  );
  const first = result[sets[0] as string] as Timing[];
  first.forEach((t0, i) => {
    const cells = sets.map((k) => ((result[k] as Timing[])[i] as Timing).p95.toFixed(0));
    const last = (result[sets[sets.length - 1] as string] as Timing[])[i] as Timing;
    console.log(
      `| ${t0.name} | ${cells.join(' | ')} | ${last.p95 < 300 ? 'met' : '**not met**'} |`,
    );
  });
}

// ── main ─────────────────────────────────────────────────────────────────────────────────────

async function main() {
  const mig = perfMigration();
  if (PHASE !== 'before' && !mig)
    log('no 0019 performance migration yet: --phase after has nothing to apply');

  await ensureContainers();
  const actors = {
    provider: await actor('provider', 'provider'),
    admin: await actor('admin', 'admin'),
    patient: await actor('patient'),
  };
  log('three real logins ready (provider, admin, patient)');

  if (!REUSE) {
    await createDatabases();
    await migrate();
    await seed(actors);
  }
  const vol = await volumes();
  console.log('\n### Volume\n');
  console.log('| Table | Rows |\n|---|---|');
  for (const [k, v] of Object.entries(vol)) console.log(`| ${k} | ${v.toLocaleString('en-US')} |`);

  const result: Record<string, unknown> = { scale: SCALE, volume: vol };
  const sets: Array<'before' | 'jit' | 'after'> =
    PHASE === 'both' ? ['before', 'after'] : PHASE === 'all' ? ['before', 'jit', 'after'] : [PHASE];
  try {
    for (const phase of sets) {
      if (phase === 'after') {
        // The migration as shipped: its indexes (IF NOT EXISTS) and its database setting.
        if (mig) await psql(DB_CORE, mig.sql.replace(/-->\s*statement-breakpoint/g, ''));
      } else {
        if (mig) for (const ix of mig.indexes) await psql(DB_CORE, `DROP INDEX IF EXISTS ${ix}`);
        await psql(
          'postgres',
          `ALTER DATABASE ${DB_CORE} ${phase === 'jit' ? 'SET jit = off' : 'RESET jit'}`,
        );
      }
      await psql(DB_CORE, 'ANALYZE');
      const jit = await psql(
        'postgres',
        `SELECT COALESCE((SELECT 'jit=' || split_part(s, '=', 2) FROM pg_db_role_setting r, unnest(r.setconfig) s WHERE r.setdatabase = (SELECT oid FROM pg_database WHERE datname = '${DB_CORE}') AND s LIKE 'jit=%'), 'jit=on (default)')`,
      );
      const ix = mig
        ? await psql(
            DB_CORE,
            `SELECT count(*) FROM pg_indexes WHERE indexname IN (${mig.indexes.map((i) => `'${i}'`).join(',')})`,
          )
        : '0';
      log(`phase ${phase}: ${ix} of ${mig?.indexes.length ?? 0} migration indexes present, ${jit}`);
      await startServices();
      let t: Timing[];
      try {
        t = await measure({
          provider: actors.provider,
          admin: actors.admin,
          patient: actors.patient,
        });
      } finally {
        stopServices();
        await Bun.sleep(2000);
      }
      print(
        `${phase.toUpperCase()}: ${SAMPLES} requests per endpoint, ${sizes.nP} profiles (${ix} indexes, ${jit})`,
        t,
      );
      result[phase] = t;
    }
    if (sets.length > 1) compare(result as Record<string, Timing[]>, sets);
    await startServices();
    const jobs = await jobTimings();
    console.log('\n### Internal jobs at this volume (through internal-job.sh)\n');
    console.log('| Job | Run | Seconds | Exit | Last line |\n|---|---|---|---|---|');
    for (const j of jobs)
      console.log(
        `| ${j.job} | ${j.run} | ${j.seconds.toFixed(1)} | ${j.code} | ${j.line.replace(/\|/g, '/')} |`,
      );
    result.jobs = jobs;
  } finally {
    stopServices();
  }
  if (OUT) writeFileSync(OUT, JSON.stringify(result, null, 2));
}

try {
  await main();
} finally {
  stopServices();
  if (!KEEP) {
    log('dropping the scratch databases and containers');
    for (const db of [DB_CORE, DB_AI])
      await psql('postgres', `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`).catch(() => {});
    await run(['docker', 'rm', '-f', PG.container, REDIS.container]);
  }
}
