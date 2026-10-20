/**
 * Domain model (test plan week-11 section 1) against real PostgreSQL: the marker map, the
 * versioned config row, idempotent seeding and the database's own refusals.
 *
 *   set -a; source .env; set +a
 *   bun run apps/ai-content-service/test/marker-domain.e2e.ts
 */
import { RRO_DOMAINS } from '@longeny/types';
import postgres from 'postgres';
import { seedRroDomain } from '../src/db/seed-rro-domain.js';
import { getActiveDomainConfig } from '../src/services/rro-domain-config.service.js';

const URL = process.env.AI_CONTENT_DATABASE_URL;
if (!URL) {
  console.error('AI_CONTENT_DATABASE_URL missing — did you `source .env`?');
  process.exit(1);
}
const sql = postgres(URL);

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(
      `  ✗ ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)?.slice(0, 600)}`}`,
    );
  }
}

async function refused(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

const TEST_CODE = 'zz_e2e_marker';
const TEST_VERSION = 'zz-e2e-active';

try {
  console.log('\n[ seed ready ]');
  await seedRroDomain();
  const counts = async () => {
    const [m] = await sql`SELECT count(*)::int AS n FROM marker_domain`;
    const [c] = await sql`SELECT count(*)::int AS n FROM rro_domain_config`;
    const [a] = await sql`SELECT count(*)::int AS n FROM rro_domain_config WHERE status = 'active'`;
    return { marker_domain: m?.n, config: c?.n, active: a?.n };
  };

  console.log('\n[ 1.3 every dictionary marker maps to a domain ]');
  const unmapped = await sql`
    SELECT DISTINCT r.marker_code FROM biomarker_reference r
    WHERE NOT EXISTS (SELECT 1 FROM marker_domain d WHERE d.marker_code = r.marker_code)`;
  const [dict] = await sql`SELECT count(DISTINCT marker_code)::int AS n FROM biomarker_reference`;
  check('dictionary is loaded', (dict?.n ?? 0) >= 150, dict);
  check(
    'no dictionary marker is unmapped',
    unmapped.length === 0,
    unmapped.map((r) => r.marker_code),
  );
  const orphans = await sql`
    SELECT DISTINCT d.marker_code FROM marker_domain d
    WHERE NOT EXISTS (SELECT 1 FROM biomarker_reference r WHERE r.marker_code = d.marker_code)`;
  check('no mapping points at a marker outside the dictionary', orphans.length === 0, orphans);
  const noPrimary = await sql`
    SELECT marker_code FROM marker_domain GROUP BY marker_code
    HAVING count(*) FILTER (WHERE is_primary) <> 1`;
  check('every marker has exactly one primary domain', noPrimary.length === 0, noPrimary);
  const domains = await sql`SELECT DISTINCT domain::text FROM marker_domain`;
  check(
    'every mapped domain is one of the eight',
    domains.every((r) => (RRO_DOMAINS as readonly string[]).includes(r.domain)),
    domains,
  );
  const apob = await sql`
    SELECT domain::text, is_primary FROM marker_domain WHERE marker_code = 'apolipoprotein_b' ORDER BY domain`;
  check(
    'ApoB maps to cardiovascular (primary) and metabolic',
    apob.length === 2 &&
      apob.some((r) => r.domain === 'cardiovascular' && r.is_primary) &&
      apob.some((r) => r.domain === 'metabolic' && !r.is_primary),
    apob,
  );
  const hba1c = await sql`SELECT domain::text FROM marker_domain WHERE marker_code = 'hba1c'`;
  check('HbA1c maps to metabolic', hba1c.length === 1 && hba1c[0]?.domain === 'metabolic', hba1c);

  console.log('\n[ 1.1 the database refuses a ninth domain ]');
  const ninth = await refused(
    () => sql`INSERT INTO marker_domain (marker_code, domain, rationale, mapping_version)
              VALUES (${TEST_CODE}, 'medication', 'x', 'zz')`,
  );
  check(
    'domain outside the eight is rejected by the enum',
    !!ninth && /rro_domain/.test(ninth),
    ninth,
  );
  const badCode = await refused(
    () => sql`INSERT INTO marker_domain (marker_code, domain, rationale, mapping_version)
              VALUES ('Bad Code', 'liver', 'x', 'zz')`,
  );
  check('marker code format is enforced', !!badCode && /code_format/.test(badCode), badCode);
  const dupe = await refused(
    () => sql`INSERT INTO marker_domain (marker_code, domain, rationale, mapping_version)
              VALUES ('apolipoprotein_b', 'metabolic', 'x', 'zz')`,
  );
  check('duplicate (marker, domain) is rejected', !!dupe && /unique/.test(dupe), dupe);
  const twoPrimary = await refused(
    () => sql`INSERT INTO marker_domain (marker_code, domain, is_primary, rationale, mapping_version)
              VALUES ('apolipoprotein_b', 'liver', true, 'x', 'zz')`,
  );
  check(
    'a second primary domain is rejected',
    !!twoPrimary && /one_primary/.test(twoPrimary),
    twoPrimary,
  );

  console.log('\n[ config row loads and validates ]');
  const active = await getActiveDomainConfig();
  check('active config loads', active.version === 'v1', active.version);
  check('config validates with eight domains', Object.keys(active.config.domains).length === 8);
  check(
    'all eight domains are critical',
    RRO_DOMAINS.every((d) => active.config.domains[d].critical),
  );
  check('nine red flags', active.config.red_flags.length === 9);
  check('version is recorded in the body and the row', active.config.version === active.version);
  check('observation period is 90 days', active.config.observation_period_days === 90);
  check(
    'medication layer is a proposed layer, not a domain',
    active.config.medication_layer.status === 'proposed' &&
      active.config.medication_layer.creates_domain === false,
  );
  check(
    'indicator text matches section 5',
    active.config.domains.metabolic.indicators.reverse.join(', ') ===
      'Diabetes, prediabetes, insulin resistance, obesity' &&
      active.config.domains.liver.indicators.optimise[0] === 'Stable markers; prevention focus' &&
      active.config.domains.sleep_recovery.indicators.restore[0] ===
        'Sleep improving but inconsistent' &&
      active.config.domains.cardiovascular.indicators.reverse.includes('high ApoB'),
  );
  const [stored] =
    await sql`SELECT source, activated_at FROM rro_domain_config WHERE version = 'v1'`;
  check('source and activation time recorded', !!stored?.source && !!stored?.activated_at, stored);

  console.log('\n[ seed is idempotent ]');
  const before = await counts();
  await seedRroDomain();
  await seedRroDomain();
  const after = await counts();
  check(
    're-running the seed changes no row counts',
    JSON.stringify(before) === JSON.stringify(after),
    {
      before,
      after,
    },
  );
  check('still exactly one active config', after.active === 1, after);

  console.log('\n[ one active config at a time ]');
  const second = await refused(
    () => sql`INSERT INTO rro_domain_config (version, status, config, source, activated_at)
              VALUES (${TEST_VERSION}, 'active', '{}'::jsonb, 'e2e', now())`,
  );
  check(
    'a second active row is refused by the database',
    !!second && /one_active/.test(second),
    second,
  );
  const badStatus = await refused(
    () => sql`INSERT INTO rro_domain_config (version, status, config, source)
              VALUES (${TEST_VERSION}, 'live', '{}'::jsonb, 'e2e')`,
  );
  check('an unknown status is refused', !!badStatus && /status_valid/.test(badStatus), badStatus);
  const unstamped = await refused(async () => {
    await sql`UPDATE rro_domain_config SET status = 'retired' WHERE version = 'v1'`;
    try {
      await sql`INSERT INTO rro_domain_config (version, status, config, source)
                VALUES (${TEST_VERSION}, 'active', '{}'::jsonb, 'e2e')`;
    } finally {
      await sql`UPDATE rro_domain_config SET status = 'active' WHERE version = 'v1'`;
    }
  });
  check(
    'an active row needs an activation time',
    !!unstamped && /active_stamped/.test(unstamped),
    unstamped,
  );
  const dupVersion = await refused(
    () => sql`INSERT INTO rro_domain_config (version, status, config, source)
              VALUES ('v1', 'draft', '{}'::jsonb, 'e2e')`,
  );
  check(
    'a duplicate version is refused',
    !!dupVersion && /version_unique/.test(dupVersion),
    dupVersion,
  );

  const final = await counts();
  check(
    'nothing the tests tried was left behind',
    final.config === after.config && final.active === 1,
    final,
  );
} finally {
  await sql`DELETE FROM marker_domain WHERE marker_code = ${TEST_CODE}`;
  await sql`DELETE FROM rro_domain_config WHERE version = ${TEST_VERSION}`;
  await sql`UPDATE rro_domain_config SET status = 'active' WHERE version = 'v1' AND status = 'retired'`;
  await sql.end();
}

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed === 0 ? 0 : 1);
