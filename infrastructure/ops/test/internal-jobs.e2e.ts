/**
 * End-to-end test of the three daily internal jobs (M-W13-1; G73, G127, G145) under the testing
 * improvement principle (prep/testing/README.md): ZERO MOCK, ZERO STUB, ZERO SEEDING.
 *
 * The client under test is the real `infrastructure/ops/internal-job.sh`, the very script the systemd
 * services run, sending REAL signed requests to the REAL user-provider (which calls the real
 * ai-content for the reassessment scan). Nothing is inserted: the database is only read, before and
 * after, to prove what each job did and, for the idempotency checks, that a second run changed
 * nothing. The units are checked with the real `systemd-analyze` (verify and calendar) on temporary
 * copies; nothing is installed.
 *
 *   set -a; source .env; set +a
 *   TEST_BASE_URL=http://localhost:3002 bun run infrastructure/ops/test/internal-jobs.e2e.ts
 *
 * Needs user-provider (TEST_BASE_URL) and ai-content (AI_CONTENT_URL, default :3004) running, and
 * HMAC_SECRET in the environment.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AI,
  HMAC_SECRET,
  UP,
  check,
  core,
  finish,
  requireServices,
  section,
} from '../../../testing/real-api.js';

const OPS = join(import.meta.dir, '..');
const JOB = join(OPS, 'internal-job.sh');

await requireServices([
  ['user-provider', UP],
  ['ai-content', AI],
]);

interface Ran {
  code: number;
  line: string;
  data: Record<string, number | string>;
  http: number | null;
}
/** Run the real client and parse its last log line. */
async function job(
  name: string,
  env: Record<string, string> = {},
  baseUrl = UP,
  secret = HMAC_SECRET,
): Promise<Ran> {
  const r = await Bun.$`${JOB} ${name}`
    .env({
      ...process.env,
      HMAC_SECRET: secret,
      USER_PROVIDER_SERVICE_URL: baseUrl,
      ...env,
    })
    .nothrow()
    .quiet();
  const out = `${r.stdout.toString()}${r.stderr.toString()}`.trim();
  const line =
    out
      .split('\n')
      .filter((l) => l.startsWith(`${name}:`))
      .pop() ?? out;
  const http = Number(/http=(\d+)/.exec(line)?.[1] ?? Number.NaN);
  const json = /(\{.*\})\s*$/.exec(line)?.[1];
  let data: Ran['data'] = {};
  try {
    data = json ? (JSON.parse(json).data ?? {}) : {};
  } catch {}
  return { code: r.exitCode, line, data, http: Number.isNaN(http) ? null : http };
}

const n = async (q: Promise<Array<{ n: number }>>) => Number((await q)[0]?.n ?? 0);
const WRONG = 'not-the-shared-secret-0000000000000000';

// ── 0. The client is one script, and it never sends the test clock ─────────────────────────────

section('0. One client for three jobs; no asOf on the wire');
const script = readFileSync(JOB, 'utf8');
const code = script.split('\n').filter((l) => !l.trim().startsWith('#'));
check(
  'internal-job.sh never builds an "asOf" body (the word appears only in comments)',
  !code.join('\n').includes('asOf'),
);
check(
  'a bad job name is refused (exit 2) and calls nothing',
  (await job('definitely-not-a-job')).code === 2,
);
check(
  'the old entry point still works as a wrapper',
  readFileSync(join(OPS, 'reassessment-scan.sh'), 'utf8').includes(
    'internal-job.sh" reassessment-scan',
  ),
);

// ── 1. reassessment-scan ───────────────────────────────────────────────────────────────────────

section('1. reassessment-scan: 200 with counts, idempotent, wrong secret refused');
const obs = () =>
  n(core`SELECT count(*)::int AS n FROM reassessment_trigger WHERE reason = 'observation_period'`);
const obsBefore = await obs();
const a1 = await job('reassessment-scan');
check('run 1: exit 0 and http=200', a1.code === 0 && a1.http === 200, a1.line);
check(
  'run 1: the counts add up (evaluated = due + not_due + no_reference; due = queued + already_queued)',
  Number(a1.data.evaluated) ===
    Number(a1.data.due) + Number(a1.data.not_due) + Number(a1.data.no_reference) &&
    Number(a1.data.due) === Number(a1.data.queued) + Number(a1.data.already_queued),
  a1.data,
);
const obsAfter1 = await obs();
check(
  'DB: the observation_period triggers grew by exactly the reported "queued"',
  obsAfter1 - obsBefore === Number(a1.data.queued),
  { before: obsBefore, after: obsAfter1, queued: a1.data.queued },
);
const a2 = await job('reassessment-scan');
check(
  'run 2: 200, queued 0 (idempotent), and the database did not change',
  a2.code === 0 && a2.http === 200 && Number(a2.data.queued) === 0 && (await obs()) === obsAfter1,
  a2.line,
);
const aBad = await job('reassessment-scan', {}, UP, WRONG);
check(
  'a wrong secret: exit 1, http=401, nothing queued',
  aBad.code === 1 && aBad.http === 401 && (await obs()) === obsAfter1,
  aBad.line,
);
const aDead = await job('reassessment-scan', {}, 'http://127.0.0.1:9');
check(
  'an unreachable service: exit 1 (the unit would fail)',
  aDead.code === 1 && aDead.http === null,
  aDead.line,
);

// ── 2. outcomes-compute ────────────────────────────────────────────────────────────────────────

section('2. outcomes-compute: the period is the last complete Monday-Sunday UTC week');
const dry = async (today: string, weeks = 1) =>
  (
    await Bun.$`${JOB} outcomes-compute`
      .env({
        ...process.env,
        OUTCOMES_DRY_RUN: '1',
        OUTCOMES_TODAY_UTC: today,
        OUTCOMES_WEEKS: String(weeks),
      })
      .nothrow()
      .quiet()
  ).stdout
    .toString()
    .trim()
    .split('\n');
const expectPeriod: Array<[string, string, string]> = [
  ['2026-10-26', '2026-10-19', '2026-10-25'], // Monday: the week that ended yesterday
  ['2026-10-25', '2026-10-12', '2026-10-18'], // Sunday: that week is not over yet, take the one before
  ['2026-10-21', '2026-10-12', '2026-10-18'], // Wednesday
  ['2026-10-24', '2026-10-12', '2026-10-18'], // Saturday
  ['2027-01-01', '2026-12-21', '2026-12-27'], // across the year end
  ['2028-03-01', '2028-02-21', '2028-02-27'], // across a leap day
];
for (const [today, from, to] of expectPeriod) {
  const got = await dry(today);
  check(
    `on ${today} the period is ${from}..${to}`,
    got.length === 1 && got[0] === `period=${from}..${to}`,
    got,
  );
}
const multi = await dry('2026-10-21', 3);
check(
  'OUTCOMES_WEEKS=3 sends three consecutive weeks, oldest first',
  Bun.deepEquals(multi, [
    'period=2026-09-28..2026-10-04',
    'period=2026-10-05..2026-10-11',
    'period=2026-10-12..2026-10-18',
  ]),
  multi,
);
check(
  'OUTCOMES_WEEKS=0 is refused (exit 1)',
  (
    await Bun.$`${JOB} outcomes-compute`
      .env({ ...process.env, OUTCOMES_WEEKS: '0', HMAC_SECRET, USER_PROVIDER_SERVICE_URL: UP })
      .nothrow()
      .quiet()
  ).exitCode === 1,
);

section('2b. outcomes-compute against the real service');
const o1 = await job('outcomes-compute');
const period = /period=(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})/.exec(o1.line);
const [pStart, pEnd] = [period?.[1] ?? '', period?.[2] ?? ''];
check(
  'run 1: exit 0, http=200 and a period in the line',
  o1.code === 0 && o1.http === 200 && !!pStart,
  o1.line,
);
const today = new Date().toISOString().slice(0, 10);
const dayOf = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay(); // 0 = Sunday
check(
  'the period is Monday..Sunday, seven days, and ended before today UTC',
  dayOf(pStart) === 1 &&
    dayOf(pEnd) === 0 &&
    Date.parse(pEnd) - Date.parse(pStart) === 6 * 86_400_000 &&
    pEnd < today,
  { pStart, pEnd, today },
);
const eligible = await n(core`
  SELECT count(*)::int AS n FROM profiles p
   WHERE p.status = 'active'
     AND (EXISTS (SELECT 1 FROM care_plan_task t WHERE t.profile_id = p.id AND t.status = 'active')
       OR EXISTS (SELECT 1 FROM care_plan_check_in c WHERE c.profile_id = p.id AND c.check_in_date BETWEEN ${pStart}::date AND ${pEnd}::date))`);
const stored = () =>
  core`SELECT id, profile_id, computed_at, adherence_pct, check_in_count FROM profile_outcome
        WHERE period_start = ${pStart}::date AND period_end = ${pEnd}::date ORDER BY id`;
const rows1 = await stored();
check(
  'DB: considered = the independent count of eligible profiles; created + existing = considered',
  Number(o1.data.profiles_considered) === eligible &&
    Number(o1.data.created) + Number(o1.data.existing) === eligible,
  { considered: o1.data.profiles_considered, eligible },
);
check(
  'DB: after run 1 every eligible profile has exactly one row for that period',
  rows1.length === eligible && new Set(rows1.map((r) => r.profile_id)).size === eligible,
  { rows: rows1.length, eligible },
);
const o2 = await job('outcomes-compute');
const rows2 = await stored();
check(
  'run 2: created 0, existing = considered (idempotent)',
  o2.code === 0 && Number(o2.data.created) === 0 && Number(o2.data.existing) === eligible,
  o2.data,
);
check(
  'DB: the stored rows are exactly as before (same ids, same computed_at, nothing recomputed)',
  JSON.stringify(
    rows1.map((r) => [
      r.id,
      new Date(r.computed_at).toISOString(),
      r.adherence_pct,
      r.check_in_count,
    ]),
  ) ===
    JSON.stringify(
      rows2.map((r) => [
        r.id,
        new Date(r.computed_at).toISOString(),
        r.adherence_pct,
        r.check_in_count,
      ]),
    ),
);
const oBad = await job('outcomes-compute', {}, UP, WRONG);
check(
  'a wrong secret: exit 1, http=401, no row written',
  oBad.code === 1 && oBad.http === 401 && (await stored()).length === rows2.length,
  oBad.line,
);

// ── 3. consent-scan ────────────────────────────────────────────────────────────────────────────

section('3. consent-scan: 200 with counts, idempotent, wrong secret refused');
const snap = () =>
  core`SELECT id, status, reminders_sent, expired_at FROM consent_verification ORDER BY id`;
const pending = await n(
  core`SELECT count(*)::int AS n FROM consent_verification WHERE status = 'pending'`,
);
const c1 = await job('consent-scan');
check('run 1: exit 0 and http=200', c1.code === 0 && c1.http === 200, c1.line);
check(
  'run 1: evaluated = the pending requests before the run; the buckets add up',
  Number(c1.data.evaluated) === pending &&
    Number(c1.data.evaluated) ===
      Number(c1.data.reminded) +
        Number(c1.data.expired) +
        Number(c1.data.failed) +
        Number(c1.data.skipped_inactive) +
        Number(c1.data.not_due),
  { pending, data: c1.data },
);
const s1 = JSON.stringify(await snap());
const c2 = await job('consent-scan');
check(
  'run 2: 200, nothing reminded or expired again, and the requests are exactly as after run 1',
  c2.code === 0 &&
    Number(c2.data.reminded) === 0 &&
    Number(c2.data.expired) === 0 &&
    JSON.stringify(await snap()) === s1,
  c2.line,
);
const cBad = await job('consent-scan', {}, UP, WRONG);
check(
  'a wrong secret: exit 1, http=401',
  cBad.code === 1 && cBad.http === 401 && JSON.stringify(await snap()) === s1,
  cBad.line,
);

// ── 4. The units ───────────────────────────────────────────────────────────────────────────────

section('4. systemd units: verify and calendar (temporary copies, nothing installed)');
const tmp = mkdtempSync(join(tmpdir(), 'longeny-units-'));
const units = ['reassessment-scan', 'outcomes-compute', 'consent-scan'];
try {
  for (const u of units) {
    for (const ext of ['service', 'timer']) {
      const text = readFileSync(join(OPS, `longeny-${u}.${ext}`), 'utf8')
        .replaceAll('/home/ubuntu/longeny/infrastructure/ops', OPS)
        .replace(/^User=.*$/m, `User=${process.env.USER ?? 'root'}`);
      writeFileSync(join(tmp, `longeny-${u}.${ext}`), text);
    }
  }
  const have = await Bun.$`which systemd-analyze`.nothrow().quiet();
  if (have.exitCode !== 0) {
    check('systemd-analyze is available (skipped here: not a systemd host)', true);
  } else {
    const files = readdirSync(tmp).map((f) => join(tmp, f));
    const v = await Bun.$`systemd-analyze verify ${files}`.nothrow().quiet();
    const ours = `${v.stdout}${v.stderr}`.split('\n').filter((l) => l.includes('longeny-'));
    check(
      'systemd-analyze verify reports nothing about the six longeny units',
      ours.length === 0,
      ours,
    );
    const utc: Record<string, string> = {
      'reassessment-scan': '20:30:00',
      'outcomes-compute': '21:00:00',
      'consent-scan': '21:30:00',
    };
    for (const u of units) {
      const timer = readFileSync(join(tmp, `longeny-${u}.timer`), 'utf8');
      const cal = /^OnCalendar=(.*)$/m.exec(timer)?.[1] ?? '';
      const out = (await Bun.$`systemd-analyze calendar ${cal}`.quiet()).stdout.toString();
      check(
        `${u}: ${cal} elapses at ${utc[u]} UTC (the IST time of the plan)`,
        out.includes(`${utc[u]} UTC`),
        out,
      );
      check(
        `${u}: Persistent=true (a box that was off still runs it once)`,
        /^Persistent=true$/m.test(timer),
      );
      const svc = readFileSync(join(tmp, `longeny-${u}.service`), 'utf8');
      check(
        `${u}: the service is a oneshot that runs internal-job.sh ${u}`,
        /^Type=oneshot$/m.test(svc) && svc.includes(`internal-job.sh ${u}`),
      );
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

await finish();
