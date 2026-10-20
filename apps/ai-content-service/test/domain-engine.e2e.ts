/**
 * Domain classification through the real route (V-W11-6), test plan week-11 sections 2 and 3.
 *
 * Zero mock, zero stub, zero seeding (prep/testing/README.md): accounts come from
 * auth-service register + login, profiles from user-provider, intake and reports from their
 * real routes, the provider from /providers/register + admin verify + super_admin role
 * assignment + care-team routes + owner consent, confirmed readings from the provider's
 * real /readings/:id/confirm. Every token is a real login/register token.
 *
 * Direct SQL is used for exactly two things, both reference data the product never creates
 * through an API: seedRroDomain() (marker -> domain map and domain config) and one temporary
 * marker_domain row (hba1c -> liver, needs_review) that proves a pending mapping feeds no score.
 * Everything else SQL does here is READ-ONLY verification, plus cleanup of this run's rows.
 *
 * Needs auth :3011, user-provider :3012, ai-content :3014 (3011 started with
 * LOGIN_RATE_LIMIT_MAX=1000), LocalStack S3.
 *
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3011 USER_PROVIDER_URL=http://localhost:3012 \
 *   TEST_BASE_URL=http://localhost:3014 bun run apps/ai-content-service/test/domain-engine.e2e.ts
 */
import crypto from 'node:crypto';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import postgres from 'postgres';
import { seedRroDomain } from '../src/db/seed-rro-domain.js';

const AUTH = process.env.AUTH_URL ?? 'http://localhost:3001';
const UP = process.env.USER_PROVIDER_URL ?? 'http://localhost:3002';
const AI = process.env.TEST_BASE_URL ?? 'http://localhost:3004';
const S3 = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566';
const BUCKET = process.env.S3_DOCUMENTS_BUCKET ?? 'longeny-documents';
if (!process.env.AI_CONTENT_DATABASE_URL || !process.env.CORE_DATABASE_URL) {
  console.error('database URLs missing — did you `source .env`?');
  process.exit(1);
}
const ai = postgres(process.env.AI_CONTENT_DATABASE_URL);
const core = postgres(process.env.CORE_DATABASE_URL);

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(
      `  ✗ ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)?.slice(0, 700)}`}`,
    );
  }
}

// biome-ignore lint/suspicious/noExplicitAny: parsed JSON of unknown shape in a test helper
type Json = any;
const cls0 = (d: Json): Json => d.classification;
async function http(
  base: string,
  method: string,
  path: string,
  token?: string | null,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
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
  return { status: res.status, body: parsed as Json };
}

const RUN = Date.now().toString(36);
const PASSWORD = 'Domain123!@#x';
const claims = (t: string): Json =>
  JSON.parse(Buffer.from(t.split('.')[1] as string, 'base64').toString());

interface Account {
  label: string;
  email: string;
  credentialId: string;
  token: string;
  tokenVia: 'login' | 'register';
}

async function register(label: string): Promise<Account> {
  const email = `w11dom-${label}-${RUN}@longeny.test`;
  const r = await http(AUTH, 'POST', '/auth/register', null, {
    email,
    password: PASSWORD,
    firstName: label,
    lastName: 'Domain',
  });
  if (r.status !== 201)
    throw new Error(`register ${label} failed: ${r.status} ${JSON.stringify(r.body)}`);
  const login = await http(AUTH, 'POST', '/auth/login', null, { email, password: PASSWORD });
  const viaLogin = login.status === 200;
  return {
    label,
    email,
    credentialId: r.body.data.user.id,
    token: viaLogin ? login.body.data.accessToken : r.body.data.accessToken,
    tokenVia: viaLogin ? 'login' : 'register',
  };
}
async function login(email: string, password: string): Promise<string> {
  const r = await http(AUTH, 'POST', '/auth/login', null, { email, password });
  if (r.status !== 200)
    throw new Error(`login ${email} failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data.accessToken;
}

const url = (profileId: string) => `/profiles/${profileId}/rro/domain-classification`;
const classify = (token: string | null, profileId: string) =>
  http(AI, 'POST', url(profileId), token);

// ── Preflight ────────────────────────────────────────────────────────────────
for (const [n, u] of [
  ['auth', `${AUTH}/health`],
  ['user-provider', `${UP}/health`],
  ['ai-content', `${AI}/health`],
  ['S3', `${S3}/_localstack/health`],
] as const) {
  try {
    if (!(await fetch(u)).ok) throw new Error('not ok');
  } catch (e) {
    console.error(`${n} not reachable at ${u}: ${e}`);
    process.exit(1);
  }
}
await fetch(`${S3}/${BUCKET}`, { method: 'PUT' });

const TEMP_MAPPING_VERSION = 'zz-e2e-domain-route';
const profileIds: string[] = [];
const reportIds: string[] = [];
let createdRoleId = '';

async function pdf(lines: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Courier);
  const page = doc.addPage();
  lines.forEach((l, i) => page.drawText(l, { x: 30, y: 780 - i * 18, size: 10, font }));
  return doc.save();
}

try {
  await seedRroDomain(); // reference data: marker -> domain map and domain config
  // Reference data: a pending (needs_review) secondary mapping the product cannot create via API.
  await ai`INSERT INTO marker_domain (marker_code, domain, is_primary, rationale, needs_review, mapping_version)
           VALUES ('hba1c', 'liver', false, 'e2e temporary pending mapping', true, ${TEMP_MAPPING_VERSION})`;

  // ── Setup: every actor through the real API ──────────────────────────────────
  console.log('\n[ setup through real routes ]');
  const A = await register('owner');
  const B = await register('stranger');
  const P1 = await register('provider-team');
  const P2 = await register('provider-none');
  check(
    'accounts registered and tokens obtained',
    [A, B, P1, P2].every((a) => a.token.split('.').length === 3),
    [A, B].map((a) => a.tokenVia),
  );
  console.log(
    `  token source: ${[A, B, P1, P2].map((a) => `${a.label}=${a.tokenVia}`).join(', ')}`,
  );

  const superToken = await login('superadmin@longeny.com', 'SuperAdmin123!@#');
  const adminToken = await login('admin@longeny.com', 'Admin123!@#');
  const roles = await http(AUTH, 'GET', '/auth/roles', superToken);
  const providerRole = roles.body?.data?.find((r: Json) => r.name === 'provider');
  check('provider role exists in auth-service', Boolean(providerRole?.id), roles.body);

  const providerOf: Record<string, { providerId: string; token: string }> = {};
  for (const p of [P1, P2]) {
    const reg = await http(UP, 'POST', '/providers/register', p.token, {
      businessName: `Domain Clinic ${p.label} ${RUN}`,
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
    });
    check(`${p.label}: POST /providers/register -> 201`, reg.status === 201, reg);
    const providerId = reg.body?.data?.id as string;
    const ver = await http(UP, 'POST', `/admin/providers/${providerId}/verify`, adminToken, {});
    check(`${p.label}: admin verifies the provider`, ver.status === 200, ver);
    const assign = await http(AUTH, 'PUT', `/auth/users/${p.credentialId}/roles`, superToken, {
      roleIds: [providerRole.id],
    });
    check(`${p.label}: super_admin assigns the provider role`, assign.status === 200, assign);
    providerOf[p.label] = { providerId, token: await login(p.email, PASSWORD) };
    const c = claims(providerOf[p.label]?.token as string);
    check(
      `${p.label}: re-login token carries role provider`,
      c.role === 'provider' && c.roles.includes('provider'),
      c,
    );
  }
  // An admin that exists in user-provider too: the seeded admin has no `users` row there (those
  // are created by the registration event), so care-team writes go through a registered account
  // promoted by super_admin. A role with no permissions at all gives the 403 case.
  const promote = async (a: Account, roleId: string) => {
    const res = await http(AUTH, 'PUT', `/auth/users/${a.credentialId}/roles`, superToken, {
      roleIds: [roleId],
    });
    check(`${a.label}: role assigned`, res.status === 200, res);
    return login(a.email, PASSWORD);
  };
  const adminRole = roles.body?.data?.find((r: Json) => r.name === 'admin');
  const A2 = await register('admin2');
  const admin2Token = await promote(A2, adminRole.id);
  check('admin2 token carries role admin', claims(admin2Token).role === 'admin');
  const noPermRole = await http(AUTH, 'POST', '/auth/roles', superToken, {
    name: `w11dom-noperm-${RUN}`,
    description: 'e2e role with no permissions',
  });
  check('custom role without permissions created', noPermRole.status === 201, noPermRole);
  createdRoleId = noPermRole.body?.data?.id;
  const C = await register('noperm');
  const noPermToken = await promote(C, createdRoleId);
  check(
    'noperm token has no rro:read',
    !claims(noPermToken).permissions.includes('rro:read'),
    claims(noPermToken),
  );
  const p1Token = providerOf['provider-team']?.token as string;
  const p2Token = providerOf['provider-none']?.token as string;
  console.log(`  provider token permissions: ${claims(p1Token).permissions.join(',')}`);

  const mine = await http(UP, 'GET', '/profiles', A.token);
  const selfA: string = mine.body.data.find((p: Json) => p.is_self).id;
  const dad = await http(UP, 'POST', '/profiles', A.token, {
    relation: 'father',
    firstName: `Dad-${RUN}`,
  });
  const dadId: string = dad.body?.data?.id;
  check('owner creates a dependent profile', dad.status === 201 && Boolean(dadId), dad);
  const gone = await http(UP, 'POST', '/profiles', A.token, {
    relation: 'mother',
    firstName: `Mum-${RUN}`,
  });
  const goneId: string = gone.body?.data?.id;
  const del = await http(UP, 'DELETE', `/profiles/${goneId}`, A.token);
  check('owner deactivates one profile (inactive-profile case)', del.status === 200, del);
  const selfB: string = (await http(UP, 'GET', '/profiles', B.token)).body.data.find(
    (p: Json) => p.is_self,
  ).id;
  profileIds.push(selfA, dadId, goneId, selfB);

  // Care team: admin proposes P1 as lead of Dad, the owner confirms (both real routes).
  const add = await http(UP, 'POST', `/profiles/${dadId}/care-team`, admin2Token, {
    providerId: providerOf['provider-team']?.providerId,
    role: 'lead',
  });
  check('admin proposes P1 as lead (201 pending_consent)', add.status === 201, add);
  const consent = await http(
    UP,
    'POST',
    `/profiles/${dadId}/care-team/${add.body?.data?.id}/consent`,
    A.token,
  );
  check(
    'owner confirms P1 (membership active)',
    consent.status === 200 && consent.body?.data?.status === 'active',
    consent,
  );

  // Snapshot of everything this route must NOT change.
  const stateSnapshot = async () => ({
    // The route now hands the suggestion to the lead (V-W11-7): suggested_* and updated_at move
    // by design, the stage and everything else must not. Suggestions are asserted in rro-confirm.e2e.
    // Since V-W12-5 a detected red flag also puts the profile in review (review_required / review_reason,
    // owned by user-provider's red-flag gate); that is asserted below and in red-flags.e2e.ts.
    rro_state:
      await core`SELECT id, profile_id, current_state, goal, entered_at, created_at FROM rro_state WHERE profile_id = ANY(${profileIds}::uuid[]) ORDER BY profile_id`,
    rro_domain_state:
      await core`SELECT * FROM rro_domain_state WHERE profile_id = ANY(${profileIds}::uuid[]) ORDER BY profile_id, domain`,
    transitions:
      await core`SELECT count(*)::int AS n FROM rro_transition WHERE profile_id = ANY(${profileIds}::uuid[])`,
  });
  const stateBefore = await stateSnapshot();
  const classCount = async (pid: string) =>
    (
      (
        await ai`SELECT count(*)::int AS n FROM rro_classifications WHERE profile_id = ${pid}::uuid`
      )[0] as Json
    ).n as number;
  const phiRows = async (pid: string) => {
    await Bun.sleep(400); // the audit row is written after the response
    return ai`SELECT * FROM phi_access_log WHERE profile_id = ${pid}::uuid AND action = 'rro.domain_classification' ORDER BY occurred_at`;
  };

  // ── 1. Nothing to score: a stored refusal ─────────────────────────────────────
  console.log('\n[ 1. empty profile -> stored refusal ]');
  let r = await classify(A.token, selfA);
  check('200', r.status === 200, r);
  let d = r.body.data;
  check(
    'refused_reason insufficient_data, suggested_state null',
    d.refused_reason === 'insufficient_data' &&
      d.suggested_state === null &&
      d.classification.overall.state === null,
    d,
  );
  check(
    'all eight domains insufficient_data',
    Object.keys(d.classification.domains).length === 8 &&
      Object.values<Json>(d.classification.domains).every((x) => x.status === 'insufficient_data'),
  );
  let [row] = await ai`SELECT * FROM rro_classifications WHERE id = ${d.id}::uuid`;
  check('row exists in rro_classifications', Boolean(row), d.id);
  check(
    'refusal stored: refused_reason, refused_detail, state null, suggested_state null',
    row?.refused_reason === 'insufficient_data' &&
      Boolean(row?.refused_detail) &&
      row?.state === null &&
      row?.suggested_state === null &&
      row?.not_transitioned_reason === 'refused',
    row,
  );
  check('one row only', (await classCount(selfA)) === 1);

  // ── 2. Intake through the real route ──────────────────────────────────────────
  console.log('\n[ 2. intake-driven scoring on the dependent profile ]');
  const intakeBody = {
    symptoms: ['bloating', 'poor sleep', 'no gi bleeding'],
    conditions: ['type 2 diabetes'],
    medications: ['metformin 500 mg'],
    goals: ['reverse diabetes'],
    functional: { gripStrengthKg: 14, method: 'clinician_measured' },
  };
  const intakeRes = await http(AI, 'POST', '/intake', A.token, intakeBody, {
    'X-Active-Profile-Id': dadId,
  });
  check('POST /intake -> 201', intakeRes.status === 201, intakeRes);
  const [intakeRow] =
    await ai`SELECT id, version FROM intake_submissions WHERE profile_id = ${dadId}::uuid ORDER BY version DESC LIMIT 1`;

  const readingsBefore =
    await ai`SELECT id, status, marker_code, value FROM biomarker_readings WHERE profile_id = ${dadId}::uuid ORDER BY id`;
  const intakeBefore =
    await ai`SELECT * FROM intake_submissions WHERE profile_id = ${dadId}::uuid ORDER BY version`;

  r = await classify(A.token, dadId);
  check('owner -> 200', r.status === 200, r);
  d = r.body.data;
  [row] = await ai`SELECT * FROM rro_classifications WHERE id = ${d.id}::uuid`;
  // P-W11-3: RRO_AI_PROVIDER=rules (the instance under test): the engine answered, as itself.
  check(
    'response names the engine: provider rules, modelId null, promptVersion = rules version, no fallback',
    d.provider === 'rules' &&
      d.modelId === null &&
      d.promptVersion === cls0(d).rulesVersion &&
      d.fallbackFrom === undefined &&
      d.fallbackReason === undefined,
    { provider: d.provider, modelId: d.modelId, promptVersion: d.promptVersion },
  );
  check(
    'stored row: provider rules, model_id null, prompt_version = rules version, config+rules version set, no fallback columns',
    row?.provider === 'rules' &&
      row?.model_id === null &&
      row?.prompt_version === d.classification.rulesVersion &&
      row?.config_version === d.classification.configVersion &&
      row?.rules_version === d.classification.rulesVersion &&
      row?.fallback_from === null &&
      row?.fallback_reason === null &&
      typeof row?.latency_ms === 'number',
    row,
  );
  const modelUsage =
    await ai`SELECT count(*)::int AS n FROM ai_usage WHERE profile_id = ${dadId}::uuid AND purpose = 'rro_domain_assessment'`;
  check('the engine run meters no model usage', (modelUsage[0] as Json).n === 0, modelUsage);
  const cls = d.classification;
  check(
    'metabolic 3 (condition + drug, input A)',
    cls.domains.metabolic.score === 3 &&
      cls.domains.metabolic.status === 'reverse' &&
      cls.domains.metabolic.basis.some(
        (b: Json) => b.input === 'A' && b.ruleId === 'kw.metabolic.3.a',
      ),
    cls.domains.metabolic,
  );
  check(
    'gut 2 and sleep 2 (input B)',
    cls.domains.gut.score === 2 && cls.domains.sleep_recovery.score === 2,
  );
  check(
    'muscle 2 from grip 14 kg, sex unknown stated (input C)',
    cls.domains.muscle_function.score === 2 &&
      cls.domains.muscle_function.basis[0].text.includes('sex unknown'),
    cls.domains.muscle_function,
  );
  check(
    '"no gi bleeding" is not a red flag',
    cls.redFlags.length === 0 && cls.reviewRequired === false,
    cls.redFlags,
  );
  check(
    'overall reverse',
    cls.overall.state === 'reverse' && d.suggested_state === 'reverse',
    cls.overall,
  );
  console.log('  cross-check response against the row, field by field');
  check('id', row?.id === d.id);
  check('profile_id', row?.profile_id === d.profile_id && d.profile_id === dadId);
  check(
    'intake_id / intake_version match the intake row',
    row?.intake_id === d.intake_id &&
      d.intake_id === intakeRow?.id &&
      row?.intake_version === d.intake_version &&
      d.intake_version === intakeRow?.version,
    [d.intake_id, intakeRow],
  );
  check(
    'provider rules, contract domain-1, model null',
    row?.provider === d.provider &&
      d.provider === 'rules' &&
      row?.contract_version === d.contract_version &&
      d.contract_version === 'domain-1' &&
      row?.model_id === null,
  );
  check(
    'config_version and rules_version (also in classification)',
    row?.config_version === d.config_version &&
      d.config_version === 'v1' &&
      d.classification.configVersion === 'v1' &&
      row?.rules_version === d.rules_version &&
      d.rules_version === 'rules-1' &&
      d.classification.rulesVersion === 'rules-1',
  );
  check('prompt_version carries the rules version', row?.prompt_version === 'rules-1');
  check('suggested_state', row?.suggested_state === d.suggested_state);
  check(
    'refused_* null',
    row?.refused_reason === null &&
      d.refused_reason === null &&
      row?.refused_detail === null &&
      d.refused_detail === null,
  );
  check(
    'state (legacy) null, transitioned false, reason suggestion_only',
    row?.state === null &&
      row?.transitioned === false &&
      d.transitioned === false &&
      row?.not_transitioned_reason === 'suggestion_only',
  );
  check('created_at', new Date(row?.created_at).toISOString() === d.created_at);
  check(
    'domain_scores equals the response classification',
    Bun.deepEquals(row?.domain_scores, cls),
  );
  check(
    'missing_data lists the insufficient domains',
    Bun.deepEquals(
      [...(row?.missing_data as string[])].sort(),
      Object.entries<Json>(cls.domains)
        .filter(([, v]) => v.status === 'insufficient_data')
        .map(([k]) => k)
        .sort(),
    ),
    row?.missing_data,
  );
  check('rationale = overall reasons', row?.rationale === cls.overall.reasons.join('\n'));

  console.log('  side effects');
  const stateAfter1 = await stateSnapshot();
  check(
    'rro_state stage, rro_domain_state, rro_transition unchanged (suggestion aside)',
    Bun.deepEquals(stateAfter1, stateBefore),
    { before: stateBefore.transitions, after: stateAfter1.transitions },
  );
  check(
    'intake_submissions unchanged',
    Bun.deepEquals(
      await ai`SELECT * FROM intake_submissions WHERE profile_id = ${dadId}::uuid ORDER BY version`,
      intakeBefore,
    ),
  );
  check(
    'biomarker_readings unchanged',
    Bun.deepEquals(
      await ai`SELECT id, status, marker_code, value FROM biomarker_readings WHERE profile_id = ${dadId}::uuid ORDER BY id`,
      readingsBefore,
    ),
  );
  const phi = await phiRows(dadId);
  check(
    'one PHI audit row for the call: actor, status 200, success',
    phi.length === 1 &&
      phi[0]?.actor_id === A.credentialId &&
      phi[0]?.status_code === 200 &&
      phi[0]?.success === true &&
      phi[0]?.method === 'POST' &&
      phi[0]?.path === url(dadId),
    phi,
  );

  console.log('  determinism: a second call stores a second row with the same scores');
  const r2 = await classify(A.token, dadId);
  check('second call 200 with a new id', r2.status === 200 && r2.body.data.id !== d.id);
  check('same classification', Bun.deepEquals(r2.body.data.classification, cls));
  check('two rows now', (await classCount(dadId)) === 2);

  // ── 3. Reports and readings ───────────────────────────────────────────────────
  console.log('\n[ 3. proposed readings never count; a provider-confirmed one does ]');
  const lines = [
    'City Diagnostics Laboratory',
    'Patient: Test Father    Sample date: 01/09/2026',
    'Test Name                          Result   Unit     Reference Range',
    'HbA1c (Glycosylated Haemoglobin)   6.2      %        4.0 - 5.6',
    'Fasting Blood Sugar                104      mg/dL    70 - 100',
  ];
  const bytes = await pdf(lines);
  const decl = await http(AI, 'POST', `/profiles/${dadId}/reports`, A.token, {
    title: `Domain report ${RUN}`,
    fileName: 'panel.pdf',
    fileSize: bytes.byteLength,
    mimeType: 'application/pdf',
    documentType: 'lab_report',
    reportedAt: '2026-09-01',
  });
  const rep = { id: decl.body?.data?.report?.id as string, up: decl.body?.data?.upload };
  reportIds.push(rep.id);
  check('report declared', decl.status === 201 || decl.status === 200, decl);
  const putRes = await fetch(rep.up.url, { method: 'PUT', headers: rep.up.headers, body: bytes });
  check('uploaded to S3', putRes.ok, putRes.status);
  await http(AI, 'POST', `/reports/${rep.id}/complete`, A.token);
  for (let i = 0; i < 80; i++) {
    const s = (await http(AI, 'GET', `/reports/${rep.id}`, A.token)).body?.data?.processing_status;
    if (s === 'read' || s === 'failed') break;
    await Bun.sleep(250);
  }
  const ext = await http(AI, 'POST', `/reports/${rep.id}/extract`, A.token);
  check('extract -> 202', ext.status === 202, ext);
  const list = await http(AI, 'GET', `/reports/${rep.id}/readings`, A.token);
  const hba1c = (list.body?.data as Json[] | undefined)?.find((x) => x.marker_code === 'hba1c');
  check('HbA1c reading proposed', hba1c?.status === 'proposed', list.body);

  r = await classify(A.token, dadId);
  check(
    'proposed reading adds no biomarker evidence',
    !r.body.data.classification.domains.metabolic.basis.some(
      (b: Json) => b.kind === 'biomarker' || b.kind === 'excluded_marker',
    ) && r.body.data.classification.excludedReadings.length === 0,
    r.body.data.classification.domains.metabolic.basis,
  );

  const conf = await http(AI, 'POST', `/readings/${hba1c?.id}/confirm`, p1Token);
  check(
    'team provider confirms the reading -> 200',
    conf.status === 200 && conf.body?.data?.status === 'confirmed',
    conf,
  );
  const ownerConf = await http(AI, 'POST', `/readings/${hba1c?.id}/confirm`, A.token);
  check(
    '(owner cannot decide on a reading -> 403/409, already confirmed)',
    [403, 409].includes(ownerConf.status),
    ownerConf.status,
  );

  r = await classify(A.token, dadId);
  d = r.body.data;
  const m = d.classification.domains.metabolic;
  const bm = m.basis.find((b: Json) => b.kind === 'biomarker');
  const [rdRow] =
    await ai`SELECT id, status, marker_code FROM biomarker_readings WHERE id = ${hba1c?.id}::uuid`;
  check(
    'confirmed HbA1c now scores: biomarker evidence with the reading id, input A',
    rdRow?.status === 'confirmed' &&
      bm?.input === 'A' &&
      bm?.markerCode === 'hba1c' &&
      bm?.sourceIds?.[0] === rdRow?.id &&
      bm?.score === 3,
    m.basis,
  );
  check(
    'hba1c tier in basis is the benchmark tier (lab range 4.0-5.6 -> high)',
    bm?.ruleId === 'bm.tier.high.primary',
    bm,
  );
  check(
    'temporary needs_review mapping: liver records excluded_marker, score null',
    d.classification.domains.liver.score === null &&
      d.classification.domains.liver.basis.some(
        (b: Json) =>
          b.kind === 'excluded_marker' &&
          b.markerCode === 'hba1c' &&
          b.reason === 'marker mapping awaiting clinical review',
      ),
    d.classification.domains.liver,
  );
  check(
    'fasting glucose (proposed) still not counted',
    d.classification.excludedReadings.every((e: Json) => e.markerCode !== 'fasting_blood_sugar'),
  );
  [row] = await ai`SELECT domain_scores FROM rro_classifications WHERE id = ${d.id}::uuid`;
  check(
    'stored domain_scores equals response',
    Bun.deepEquals(row?.domain_scores, d.classification),
  );

  // ── 4. Red flag in a newer intake ─────────────────────────────────────────────
  console.log('\n[ 4. red flag ]');
  await http(
    AI,
    'POST',
    '/intake',
    A.token,
    { symptoms: ['black tarry stool', 'denies suicidal thoughts'], conditions: [] },
    { 'X-Active-Profile-Id': dadId },
  );
  r = await classify(A.token, dadId);
  d = r.body.data;
  check('latest intake version used (2)', d.intake_version === 2, d.intake_version);
  check(
    'only the un-negated flag: gi_bleeding',
    d.classification.redFlags.length === 1 &&
      d.classification.redFlags[0].code === 'gi_bleeding' &&
      d.classification.redFlags[0].source === 'detected',
    d.classification.redFlags,
  );
  {
    const flags =
      await core`SELECT flag_key, source, classification_id, status FROM profile_red_flags WHERE profile_id = ${dadId}::uuid AND status = 'open'`;
    const [st] =
      await core`SELECT review_required FROM rro_state WHERE profile_id = ${dadId}::uuid`;
    check(
      'the detected flag reached user-provider as an open classifier flag tied to this classification, and the profile is in review',
      flags.length === 1 &&
        flags[0]?.flag_key === 'gi_bleeding' &&
        flags[0]?.source === 'classifier' &&
        flags[0]?.classification_id === d.id &&
        st?.review_required === true,
      { flags, st },
    );
  }
  check(
    'reviewRequired with a reason naming the flag; overall reverse',
    d.classification.reviewRequired &&
      d.classification.reviewReason.includes('GI bleeding') &&
      d.suggested_state === 'reverse',
    d.classification,
  );

  // ── 5. Access matrix ──────────────────────────────────────────────────────────
  console.log('\n[ 5. access and negative matrix ]');
  const before = {
    dad: await classCount(dadId),
    selfA: await classCount(selfA),
    selfB: await classCount(selfB),
    gone: await classCount(goneId),
  };

  r = await classify(p1Token, dadId);
  check(
    'provider with active team membership -> 200',
    r.status === 200 && r.body.data.profile_id === dadId,
    r,
  );
  check(
    '  stored, and audit actor is the provider',
    (await classCount(dadId)) === before.dad + 1 &&
      (await phiRows(dadId)).some((p) => p.actor_id === P1.credentialId && p.success === true),
  );
  r = await classify(p1Token, selfA);
  check('same provider on a profile with no membership -> 404', r.status === 404, r);

  r = await classify(p2Token, dadId);
  check('provider WITHOUT membership -> 404', r.status === 404, r);
  check(
    '  nothing stored; refusal audited (success=false, 404, actor P2)',
    (await classCount(dadId)) === before.dad + 1 &&
      (await phiRows(dadId)).some(
        (p) => p.actor_id === P2.credentialId && p.success === false && p.status_code === 404,
      ),
  );

  r = await classify(B.token, dadId);
  check(
    "stranger (other account) on A's dependent -> 404, same shape as unknown",
    r.status === 404 && r.body?.error?.code === 'NOT_FOUND',
    r,
  );
  r = await classify(B.token, selfA);
  check("cross-tenant: stranger on A's self profile -> 404", r.status === 404, r);
  check(
    '  nothing stored for the victim profiles',
    (await classCount(selfA)) === before.selfA && (await classCount(dadId)) === before.dad + 1,
  );
  check(
    '  refusals audited against the victim profile, actor = stranger',
    (await phiRows(dadId)).some((p) => p.actor_id === B.credentialId && p.success === false) &&
      (await phiRows(selfA)).some((p) => p.actor_id === B.credentialId && p.success === false),
  );

  r = await classify(adminToken, dadId);
  check('seeded admin (not owner, no membership) -> 404', r.status === 404, r);
  r = await classify(admin2Token, dadId);
  check('admin with a user record, not owner and not on the team -> 404', r.status === 404, r);
  r = await classify(noPermToken, dadId);
  check(
    'token without rro:read -> 403',
    r.status === 403 && r.body?.error?.code === 'FORBIDDEN',
    r,
  );
  r = await classify(noPermToken, selfA);
  check(
    '  (and 403 even on a profile it could not see: permission before ownership)',
    r.status === 403,
    r,
  );

  r = await classify(B.token, selfB);
  check(
    'stranger on THEIR OWN profile -> 200 (scoped to own data)',
    r.status === 200 &&
      r.body.data.profile_id === selfB &&
      r.body.data.refused_reason === 'insufficient_data',
    r,
  );
  check(
    "  and sees none of A's evidence",
    Object.values<Json>(r.body.data.classification.domains).every((x) => x.basis.length === 0),
  );

  r = await classify(null, dadId);
  check('no token -> 401', r.status === 401, r);
  r = await classify('not.a.token', dadId);
  check('garbage token -> 401', r.status === 401, r);
  check('  401s write no row', (await classCount(dadId)) === before.dad + 1);

  r = await classify(A.token, 'not-a-uuid');
  check('malformed profile id -> 400/422', r.status === 400 || r.status === 422, r);
  r = await classify(A.token, crypto.randomUUID());
  check('unknown profile id -> 404', r.status === 404, r);
  r = await classify(A.token, goneId);
  check('inactive (deactivated) profile -> 404', r.status === 404, r);
  check('  inactive profile stored nothing', (await classCount(goneId)) === before.gone);

  const getRes = await http(AI, 'GET', url(dadId), A.token);
  check(
    'wrong method (GET) -> 404, no row',
    getRes.status === 404 && (await classCount(dadId)) === before.dad + 1,
    getRes.status,
  );

  // ── 6. Final invariants ──────────────────────────────────────────────────────
  console.log('\n[ 6. invariants after every call ]');
  const stateFinal = await stateSnapshot();
  check(
    'rro_state, rro_domain_state, rro_transition unchanged after all calls',
    Bun.deepEquals(stateFinal, stateBefore),
  );
  const calls =
    await ai`SELECT count(*)::int AS n FROM rro_classifications WHERE profile_id = ANY(${profileIds}::uuid[])`;
  check('rro_classifications rows only from successful calls', (calls[0] as Json).n >= 8, calls);
  const nonDomain =
    await ai`SELECT count(*)::int AS n FROM rro_classifications WHERE profile_id = ANY(${profileIds}::uuid[]) AND (provider <> 'rules' OR contract_version <> 'domain-1' OR config_version IS NULL OR rules_version IS NULL OR transitioned)`;
  check(
    'every stored row has config+rules version, provider rules, transitioned false',
    (nonDomain[0] as Json).n === 0,
  );
  const aud =
    await ai`SELECT count(*)::int AS n FROM phi_access_log WHERE action = 'rro.domain_classification' AND profile_id = ANY(${profileIds}::uuid[])`;
  check(
    'every route call that reached the handler or was refused after auth has an audit row',
    (aud[0] as Json).n >= 14,
    aud,
  );
} finally {
  const pids = profileIds.filter(Boolean);
  if (pids.length) {
    await ai`DELETE FROM rro_classifications WHERE profile_id = ANY(${pids}::uuid[])`;
    await ai`DELETE FROM intake_submissions WHERE profile_id = ANY(${pids}::uuid[])`;
    await ai`DELETE FROM biomarker_readings WHERE profile_id = ANY(${pids}::uuid[]) AND supersedes_id IS NOT NULL`;
    await ai`DELETE FROM biomarker_readings WHERE profile_id = ANY(${pids}::uuid[])`;
  }
  if (reportIds.length)
    await ai`DELETE FROM documents WHERE id = ANY(${reportIds}::uuid[])`.catch(() => {});
  await ai`DELETE FROM marker_domain WHERE mapping_version = ${TEMP_MAPPING_VERSION}`;
  if (createdRoleId) {
    // cleanup of this run's custom role (no delete route exists)
    const authDb = postgres(process.env.AUTH_DATABASE_URL as string);
    await authDb`DELETE FROM user_roles WHERE role_id = ${createdRoleId}::uuid`.catch(() => {});
    await authDb`DELETE FROM role_permissions WHERE role_id = ${createdRoleId}::uuid`.catch(
      () => {},
    );
    await authDb`DELETE FROM roles WHERE id = ${createdRoleId}::uuid`.catch(() => {});
    await authDb.end();
  }
  await ai.end();
  await core.end();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
