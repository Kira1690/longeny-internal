import crypto from 'node:crypto';
import { resolve } from 'node:path';
/**
 * GDPR export and erasure of a whole account (V-W14-1): CARRY-FORWARD A4, framework section 12
 * step 1, GDPR Art. 15, 17 and 20, DPDP, diagram "Shared infrastructure". Under the testing
 * improvement principle (prep/testing/README.md): zero mock, zero stub, zero seeding.
 *
 * A RICH account is built through the real routes (a parent with a self profile and two dependents,
 * a lead and a member on the care team, a report uploaded and read, readings, a classification, a
 * care plan with tasks, notes, check-ins, a red flag, an outcome review and its narrative, goals,
 * habits, consent verification, notification targets, a booking, an order). Then:
 *
 *   1. EXPORT   the complete cross-service export is asserted complete by an INDEPENDENT sweep of
 *               all five databases (every table's rows are turned into text and searched for the
 *               account's ids and the run's marker; nothing in this file reads the registry to
 *               decide what to expect);
 *   2. ERASE    the account holder asks (`DELETE /users/me/gdpr-erase`), the operator scan executes it
 *               after the grace period (`POST /internal/gdpr/erasure-scan`, the test clock), exactly
 *               as in production;
 *   3. PROOF    the same independent sweep, after: no personal text anywhere; the ids survive only in
 *               the tables listed in EXPECTED_RESIDUE, each with its reason; S3 and Redis are purged;
 *               the certificate holds no personal data; a second run is a no-op; other accounts are
 *               byte-identical (hash of every row that mentions them, before and after);
 *   4. PROVIDER an admin erases a clinician: the seat ends, the authored note stays with an
 *               anonymised author, the marketplace data goes;
 *   5. NEGATIVES 401, 403, 404, 400, revoked token, 429 (production limits, own instance), a missing
 *               or forged HMAC signature on every internal route, the append-only triggers still hold.
 *
 * SQL here is READ-ONLY (the sweep, snapshots, proofs) plus trigger probes that are expected to be
 * refused (each commented). The one object written outside an API is the export-bucket marker: no
 * route writes `gdpr-exports/<userId>/` (the queued export never ran, G-row), so the purge is proven
 * on an object placed there.
 *
 * Run:
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3341 TEST_BASE_URL=http://localhost:3342 BOOKING_URL=http://localhost:3343 \
 *     AI_CONTENT_URL=http://localhost:3344 PAYMENT_URL=http://localhost:3345 \
 *     bun run apps/user-provider-service/test/gdpr-export-erase.e2e.ts
 * (peers wired with AUTH_SERVICE_URL / AI_CONTENT_SERVICE_URL / BOOKING_SERVICE_URL / PAYMENT_SERVICE_URL;
 * auth with LOGIN_RATE_LIMIT_MAX=1000, ai-content with REPORT_OCR_PROVIDER=fake REPORT_READER_POLL_MS=300.)
 * GDPR_DUMP=<path> writes the export of the rich account to a file, for reading.
 */
import { URGENT_LINE_KEY, URGENT_LINE_TEXT, withUrgentLine } from '../../../testing/real-api.js';
import {
  http,
  AI,
  AUTH,
  BOOKING,
  type Json,
  MAILPIT,
  PAYMENT,
  RUN,
  type Res,
  UP,
  addTeamMember,
  attestConsent,
  check,
  createProfile,
  db,
  expectRevoked,
  finish,
  hmac,
  loginSuperAdmin,
  makeAdmin,
  makeProvider,
  malformedJson,
  register,
  requireServices,
  section,
  core as sql,
  withPermissions,
} from '../../../testing/real-api.js';
import { pdf } from '../../ai-content-service/test/support/real-reports.js';
import { PLAN_V1 } from './support/tracking-fixture.js';

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
  ['ai-content', AI],
  ['booking', BOOKING],
  ['payment', PAYMENT],
]);

const ai$ = (
  m: string,
  p: string,
  t?: string | null,
  b?: unknown,
  h: Record<string, string> = {},
) => http(m, p, t, b, AI, h);
const SLUG = RUN.replace(/[^a-z0-9]/gi, '').toLowerCase();
/** In every piece of free text of the erased account: the sweep looks for it after the erase. */
const MARK = `zqmark${SLUG}`;
/** In the controls' text, so the sweep cannot confuse them with the erased account. */
const CMARK = `ctrlmark${SLUG}`;
const DBS = {
  user_provider: sql,
  ai_content: db('AI_CONTENT_DATABASE_URL'),
  booking: db('BOOKING_DATABASE_URL'),
  payment: db('PAYMENT_DATABASE_URL'),
  auth: db('AUTH_DATABASE_URL'),
} as const;
type DbName = keyof typeof DBS;
const DB_NAMES = Object.keys(DBS) as DbName[];
const code = (r: Res) => r.body?.error?.code;
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const DAY = 86_400_000;
const utc = (offsetDays = 0) => new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);
let r: Res;

// ── the independent sweep ──────────────────────────────────────────────────────────────────────
type Sweep = Record<string, Record<string, number>>; // db -> table -> rows mentioning the patterns

/** Tables of one database (public schema, base tables). */
async function tablesOf(name: DbName): Promise<string[]> {
  const rows = await DBS[name]`SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name NOT LIKE '%drizzle%'
    ORDER BY table_name`;
  return rows.map((x: Json) => x.table_name as string);
}

/**
 * Every row of every table, as text (`x::text` is the whole record, jsonb and arrays included),
 * searched for any pattern (SQL LIKE, case-insensitive). No registry, no column list.
 */
async function sweep(patterns: string[]): Promise<Sweep> {
  const out: Sweep = {};
  const likes = patterns.map((p) => `%${p}%`);
  for (const name of DB_NAMES) {
    out[name] = {};
    for (const t of await tablesOf(name)) {
      const rows = await DBS[name].unsafe(
        `SELECT count(*)::int AS n FROM "${t}" x WHERE x::text ILIKE ANY ($1::text[])`,
        [likes],
      );
      const n = rows[0]?.n as number;
      if (n > 0) (out[name] as Record<string, number>)[t] = n;
    }
  }
  return out;
}
const total = (s: Sweep) =>
  Object.values(s).reduce((a, t) => a + Object.values(t).reduce((x, y) => x + y, 0), 0);

/** sha256 of every row that mentions the patterns, per table: the byte-identical proof. */
async function fingerprint(patterns: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const likes = patterns.map((p) => `%${p}%`);
  for (const name of DB_NAMES) {
    for (const t of await tablesOf(name)) {
      const rows = await DBS[name].unsafe(
        `SELECT x::text AS row FROM "${t}" x WHERE x::text ILIKE ANY ($1::text[]) ORDER BY 1`,
        [likes],
      );
      if (rows.length > 0) out[`${name}.${t}`] = sha(rows.map((x: Json) => x.row).join('\n'));
    }
  }
  return out;
}

// ── fixtures ───────────────────────────────────────────────────────────────────────────────────
section('setup through real routes: a rich account');
const sup = await loginSuperAdmin();
const admin = await makeAdmin('admin', 'gdpr');
const lead = await makeProvider('lead', 'gdpr', { superToken: sup });
const member = await makeProvider('member', 'gdpr', { superToken: sup });
const parent = await register('parent', 'gdpr');
const bystander = await register('bystander', 'gdpr'); // untouched control with a small footprint of its own
const bystander2 = await register('bystander2', 'gdpr'); // linked to the erased clinician
const limited = await register('limited', 'gdpr');
const limitedToken = await withPermissions(sup, limited, ['profiles:read'], 'gdpr');
const parentUser = (
  await sql`SELECT * FROM users WHERE auth_id = ${parent.credentialId}::uuid`
)[0] as Json;
const PU = parentUser.id as string;
check(
  'fixture: accounts, admin, two clinicians exist',
  !!parent.token && !!lead.token && !!member.token && !!PU,
);

r = await http('PUT', '/users/me', parent.token, {
  firstName: `Pat${MARK}`,
  lastName: `Parent${MARK}`,
  phone: '+919811122233',
});
check('parent: name and phone saved', r.status === 200, r.body);
r = await http('PUT', '/users/me/health-profile', parent.token, {
  heightCm: 171,
  weightKg: 70,
  allergies: ['peanuts'],
  medications: ['aspirin 75 mg'],
});
check('parent: health profile saved', r.status === 200, r.body);
r = await http('POST', '/users/me/onboarding', parent.token, {
  step: 1,
  data: { note: `intake ${MARK}` },
});
check('parent: onboarding recorded', r.status === 200, r.body);
const SELF = (await http('GET', '/profiles', parent.token)).body.data.find((p: Json) => p.is_self)
  .id as string;

r = await http('POST', '/profiles', parent.token, {
  relation: 'child',
  firstName: `Kid${MARK}`,
  lastName: 'Erasable',
  dateOfBirth: '2017-06-01',
  gender: 'female',
  notes: `notes about the child ${MARK}`,
});
const CHILD = r.body.data.id as string;
check(
  'dependent 1 (a minor) -> 201 and asked for consent at creation',
  r.status === 201 && r.body.data.consent_status === 'pending',
  r.body,
);
r = await attestConsent(parent.token, CHILD);
check('  the guardian attests (real endpoint)', r.status === 201, r.body);
const DAD = (
  await createProfile(parent.token, {
    relation: 'father',
    firstName: `Dad${MARK}`,
    lastName: 'Erasable',
    dateOfBirth: '1950-03-04',
    phone: '+919800099911',
  })
).id;
check('dependent 2 (an adult, no address) created', !!DAD);

// Care team: lead (proposed by admin, confirmed by the parent) and a doctor proposed by the lead.
const leadSeat = await addTeamMember(DAD, lead, 'lead', admin.token, parent.token);
const doctorSeat = await addTeamMember(DAD, member, 'doctor', lead.token, parent.token);
check('care team: a lead and a doctor are active on dependent 2', !!leadSeat && !!doctorSeat);
await addTeamMember(CHILD, lead, 'lead', admin.token, parent.token);

// Notifications and consent of the owner's own word.
r = await http('POST', `/profiles/${DAD}/notification-targets`, parent.token, {
  channel: 'email',
  destination: `target-${MARK}@gdpr.test`,
});
check('notification target (email) saved', r.status === 201, r.body);
r = await http('POST', `/profiles/${DAD}/consent`, parent.token, {
  consentType: 'notifications',
  status: 'granted',
});
check('caregiver consent (notifications) recorded', r.status === 201, r.body);

// Progress data for the dependent.
const asDad = { 'X-Active-Profile-Id': DAD };
r = await http(
  'POST',
  '/progress/entries',
  parent.token,
  { metricType: 'weight', value: 81.5, unit: 'kg', notes: `weight ${MARK}` },
  UP,
  asDad,
);
check('progress entry', r.status === 201, r.body);
r = await http(
  'POST',
  '/progress/habits',
  parent.token,
  { name: `Walk ${MARK}`, frequency: 'DAILY', targetCount: 1 },
  UP,
  asDad,
);
check('habit', r.status === 201, r.body);
const habitId = r.body.data?.id;
r = await http('POST', `/progress/habits/${habitId}/checkin`, parent.token, {}, UP, asDad);
check('habit check-in', r.status === 200 || r.status === 201, r.body);
r = await http(
  'POST',
  '/progress/goals',
  parent.token,
  { title: `Goal ${MARK}`, startDate: utc(), targetValue: 75, unit: 'kg' },
  UP,
  asDad,
);
check('goal', r.status === 201, r.body);

// Reports, readings, classification (ai-content).
r = await ai$(
  'POST',
  '/intake',
  parent.token,
  {
    symptoms: ['bloating', `zq-private-symptom-${MARK}`],
    conditions: ['type 2 diabetes'],
    medications: ['metformin 500 mg'],
    goals: ['reverse diabetes'],
  },
  asDad,
);
check('intake submitted', r.status === 201, r.body);
// The lines are the ones the report parser reads without a model (no Bedrock in the test stack).
const bytes = await pdf([
  'City Diagnostics Laboratory',
  'Patient: Test Father    Sample date: 01/09/2026',
  'Test Name                          Result   Unit     Reference Range',
  'HbA1c (Glycosylated Haemoglobin)   6.2      %        4.0 - 5.6',
  'Fasting Blood Sugar                104      mg/dL    70 - 100',
]);
const decl = await ai$('POST', `/profiles/${DAD}/reports`, parent.token, {
  title: `Report ${MARK}`,
  fileName: 'panel.pdf',
  fileSize: bytes.byteLength,
  mimeType: 'application/pdf',
  documentType: 'lab_report',
  reportedAt: '2026-09-01',
});
check('report declared', decl.status === 201 || decl.status === 200, decl.body);
const REPORT = decl.body.data.report.id as string;
const put = await fetch(decl.body.data.upload.url, {
  method: 'PUT',
  headers: decl.body.data.upload.headers,
  body: bytes,
});
check('report bytes uploaded to S3 (presigned)', put.ok, put.status);
await ai$('POST', `/reports/${REPORT}/complete`, parent.token);
for (let i = 0; i < 80; i++) {
  const s = (await ai$('GET', `/reports/${REPORT}`, parent.token)).body?.data?.processing_status;
  if (s === 'read' || s === 'failed') break;
  await Bun.sleep(250);
}
r = await ai$('POST', `/reports/${REPORT}/extract`, parent.token);
check('extract -> 202', r.status === 202, r.body);
r = await ai$('GET', `/reports/${REPORT}/readings`, parent.token);
const hba1c = (r.body?.data as Json[] | undefined)?.find((x) => x.marker_code === 'hba1c');
check('HbA1c reading proposed', hba1c?.status === 'proposed', r.body);
r = await ai$('POST', `/readings/${hba1c?.id}/confirm`, lead.token);
check('the lead confirms the reading', r.status === 200, r.body);
r = await ai$('POST', `/reports/${REPORT}/sections/generate`, parent.token);
check('report sections written', r.status === 200, r.body);
r = await ai$('POST', `/profiles/${DAD}/rro/domain-classification`, parent.token);
check('domain classification stored', r.status === 200 && !!r.body?.data?.id, r.body);

// Care plan, tasks, notes, check-ins, red flag, review, narrative.
r = await http(
  'POST',
  `/profiles/${DAD}/care-plans`,
  lead.token,
  withUrgentLine({
    ...PLAN_V1,
    title: `Plan ${MARK}`,
  }),
);
check('care plan drafted by the lead', r.status === 201, r.body);
const PLAN = r.body.data.id as string;
r = await http('POST', `/profiles/${DAD}/care-plans/${PLAN}/approve`, lead.token);
check('care plan approved (tasks generated)', r.status === 200, r.body);
r = await http('POST', `/profiles/${DAD}/clinician-notes`, lead.token, {
  body: `Swelling reduced ${MARK}`,
});
check('clinician note by the lead', r.status === 201, r.body);
r = await http('POST', `/profiles/${DAD}/clinician-notes`, member.token, {
  body: `Doctor note ${MARK}`,
});
check('clinician note by the doctor', r.status === 201, r.body);
r = await http('POST', `/profiles/${DAD}/check-ins`, parent.token, {
  check_in_date: utc(),
  entries: [{ item_key: 'morning_walk', done_count: 1 }],
  wellbeing_score: 4,
  note: `felt fine ${MARK}`,
});
check('check-in by the owner', r.status === 201, r.body);
r = await http('POST', `/profiles/${DAD}/red-flags`, lead.token, {
  flag: 'severe_hypertension',
  note: `BP 190/120 ${MARK}`,
});
check('red flag raised', r.status === 201, r.body);
r = await http('POST', `/profiles/${DAD}/outcome-review`, lead.token, {
  decision: 'continue',
  note: `Review ${MARK}`,
});
check('outcome review recorded', r.status === 201, r.body);
r = await ai$('POST', `/profiles/${DAD}/outcome-review/narrative`, lead.token);
check('outcome narrative generated', r.status === 201 || r.status === 200, r.body);
r = await ai$('POST', `/profiles/${DAD}/care-plan/draft`, lead.token);
check('care plan draft logged', r.status === 201 || r.status === 422, r.body?.error ?? r.status);

// Booking and order.
const slotStart = new Date(Date.now() + 200 * 3_600_000);
slotStart.setUTCMinutes(0, 0, 0);
r = await http(
  'POST',
  '/bookings',
  parent.token,
  {
    providerId: lead.credentialId,
    sessionType: 'consultation',
    startTime: slotStart.toISOString(),
    endTime: new Date(slotStart.getTime() + 3_600_000).toISOString(),
    timezone: 'UTC',
    notes: `booking notes ${MARK}`,
  },
  BOOKING,
);
check('booking created', r.status === 201, r.body);
r = await http(
  'POST',
  '/payments/orders',
  parent.token,
  {
    providerId: lead.providerId,
    orderType: 'session',
    items: [
      {
        entityType: 'session',
        entityId: crypto.randomUUID(),
        description: `Consultation ${MARK}`,
        quantity: 1,
        unitPrice: 50,
      },
    ],
    notes: `order note ${MARK}`,
  },
  PAYMENT,
);
check('order created', r.status === 201, r.body);

// A footprint for the controls.
const BP = (
  await createProfile(bystander.token, {
    relation: 'father',
    firstName: `Control${CMARK}x`,
    dateOfBirth: '1948-01-02',
  })
).id;
const bSeat = await addTeamMember(BP, lead, 'lead', admin.token, bystander.token);
await http('POST', `/profiles/${BP}/clinician-notes`, lead.token, {
  body: `Control note x${CMARK}`,
});
await http(
  'POST',
  '/progress/entries',
  bystander.token,
  { metricType: 'weight', value: 60, unit: 'kg' },
  UP,
  { 'X-Active-Profile-Id': BP },
);
const B2P = (
  await createProfile(bystander2.token, {
    relation: 'father',
    firstName: `Control2${CMARK}y`,
    dateOfBirth: '1949-01-02',
  })
).id;
await addTeamMember(B2P, member, 'lead', admin.token, bystander2.token);
r = await http('POST', `/profiles/${B2P}/clinician-notes`, member.token, {
  body: `Authored by the member y${CMARK}`,
});
const B2NOTE = r.body?.data?.id as string;
check(
  'controls: two other accounts, each with a profile, seat and data',
  !!BP && !!B2P && !!bSeat && !!B2NOTE,
);

// A marker in the exports bucket: no route writes this prefix (see the header).
const { S3Client, PutObjectCommand, ListObjectsV2Command, CreateBucketCommand } = await import(
  '@aws-sdk/client-s3'
);
const s3 = new S3Client({
  region: process.env.AWS_REGION ?? 'us-east-1',
  endpoint: process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566',
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
  },
});
const EXPORTS_BUCKET = process.env.S3_EXPORTS_BUCKET ?? 'longeny-exports';
const DOCS_BUCKET = process.env.S3_DOCUMENTS_BUCKET ?? 'longeny-documents';
await s3.send(new CreateBucketCommand({ Bucket: EXPORTS_BUCKET })).catch(() => {});
await s3.send(
  new PutObjectCommand({
    Bucket: EXPORTS_BUCKET,
    Key: `gdpr-exports/${PU}/export-1.json`,
    Body: '{"marker":true}',
  }),
);
const listKeys = async (bucket: string, prefix: string) =>
  (
    (await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }))).Contents ?? []
  ).map((o) => o.Key as string);

// Redis: the account's counters are real (the requests above created them).
const redisKeys = async (id: string): Promise<string[]> => {
  const { default: Redis } = await import('ioredis');
  const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6380');
  const keys: string[] = [];
  for (const pattern of [`ratelimit:*:account:${id}`, `recommendations:${id}:*`]) {
    let cursor = '0';
    do {
      const [next, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
      cursor = next;
      keys.push(...batch);
    } while (cursor !== '0');
  }
  redis.disconnect();
  return keys;
};

// ── 1. the subject ─────────────────────────────────────────────────────────────────────────────
section('1. the subject of the sweeps');
const profileIds = (await sql`SELECT id FROM profiles WHERE account_user_id = ${PU}::uuid`).map(
  (x: Json) => x.id as string,
);
const SUBJECT_IDS = [...profileIds, PU, parent.credentialId];
const SUBJECT_PATTERNS = [...SUBJECT_IDS, parent.email, MARK];
check(
  'the account has 3 profiles (self and two dependents), all statuses',
  profileIds.length === 3 && profileIds.includes(SELF),
  profileIds,
);
// The clinical records that must be RETAINED (G210): what they hold before the erasure.
const clinicalBefore = {
  notes: (await sql`
    SELECT id::text AS id, profile_id::text AS profile_id, author_user_id::text AS author, body, created_at
      FROM clinician_note WHERE profile_id = ANY(${profileIds}::uuid[]) ORDER BY created_at, id`) as Json[],
  reviews: (await sql`
    SELECT id::text AS id, profile_id::text AS profile_id, reviewed_by_user_id::text AS author, note, decision, review_point
      FROM care_outcome_review WHERE profile_id = ANY(${profileIds}::uuid[]) ORDER BY created_at, id`) as Json[],
};
check(
  'fixture: the patient has clinician notes and an outcome review to retain',
  clinicalBefore.notes.length === 2 && clinicalBefore.reviews.length >= 1,
  { notes: clinicalBefore.notes.length, reviews: clinicalBefore.reviews.length },
);
const pre = await sweep(SUBJECT_PATTERNS);
const touchedDbs = DB_NAMES.filter((n) => Object.keys(pre[n] ?? {}).length > 0);
const preTables = DB_NAMES.flatMap((n) => Object.keys(pre[n] ?? {}).map((t) => `${n}.${t}`));
check('the account leaves rows in all five databases', touchedDbs.length === 5, touchedDbs);
console.log(
  `  before: ${preTables.length} tables hold ${total(pre)} rows that mention the account`,
);
const MUST_HAVE = [
  'user_provider.users',
  'user_provider.profiles',
  'user_provider.health_profiles',
  'user_provider.onboarding_state',
  'user_provider.progress_entries',
  'user_provider.habits',
  'user_provider.goals',
  'user_provider.care_team_member',
  'user_provider.care_plans',
  'user_provider.care_plan_task',
  'user_provider.clinician_note',
  'user_provider.care_plan_check_in',
  'user_provider.profile_red_flags',
  'user_provider.care_outcome_review',
  'user_provider.consent_verification',
  'user_provider.consent_verification_audit',
  'user_provider.caregiver_consent',
  'user_provider.notification_targets',
  'user_provider.rro_state',
  'user_provider.phi_access_log',
  'ai_content.documents',
  'ai_content.report_pages',
  'ai_content.biomarker_readings',
  'ai_content.rro_classifications',
  'ai_content.intake_submissions',
  'ai_content.phi_access_log',
  'booking.bookings',
  'payment.orders',
  'auth.credentials',
];
const missingPre = MUST_HAVE.filter((t) => !preTables.includes(t));
check(
  'the rich account reaches every table the proof relies on',
  missingPre.length === 0,
  missingPre,
);

// ── 2. the export ──────────────────────────────────────────────────────────────────────────────
section('2. the complete export (POST /users/me/data-export/complete)');
r = await http('POST', '/users/me/data-export/complete', null);
check('no token -> 401', r.status === 401, r.body);
r = await http('POST', '/users/me/data-export/complete', limitedToken);
check(
  'another account’s export is never this account’s data',
  r.status !== 200 || r.body?.data?.user_id !== PU,
  r.status,
);
r = await http('POST', '/users/me/data-export/complete', parent.token);
check('-> 200', r.status === 200, r.body);
const EXP = r.body.data as Json;
if (process.env.GDPR_DUMP) await Bun.write(process.env.GDPR_DUMP, JSON.stringify(EXP, null, 1));
check(
  'names the account and its profiles',
  EXP.user_id === PU && Bun.deepEquals([...EXP.profile_ids].sort(), [...profileIds].sort()),
  { u: EXP.user_id },
);
check(
  'covers all five services',
  Object.keys(EXP.services).sort().join() === 'ai_content,auth,booking,payment,user_provider',
  Object.keys(EXP.services),
);

section('2b. completeness against the independent sweep');
const gaps: string[] = [];
for (const name of DB_NAMES) {
  for (const [table, n] of Object.entries(pre[name] ?? {})) {
    const entry = EXP.services[name]?.tables?.[table];
    if (!entry) {
      gaps.push(
        `${name}.${table}: ${n} rows mention the account and the export does not list the table`,
      );
      continue;
    }
    if (entry.count === 0 && !entry.note) {
      gaps.push(`${name}.${table}: ${n} rows mention the account, export count 0 with no reason`);
    }
  }
}
check(
  'every table that mentions the account is in the export (or says why not)',
  gaps.length === 0,
  gaps,
);
const notListed: string[] = [];
for (const name of DB_NAMES) {
  for (const [table, entry] of Object.entries<Json>(EXP.services[name]?.tables ?? {})) {
    if (entry.count > 0 && !entry.rows && !entry.note) notListed.push(`${name}.${table}`);
  }
}
check(
  'a table counted but not listed always carries its reason',
  notListed.length === 0,
  notListed,
);
// Row-level anchors, one per area, read from the export itself.
const rowsOf = (svc: string, table: string): Json[] =>
  EXP.services[svc]?.tables?.[table]?.rows ?? [];
const has = (svc: string, table: string, f: (x: Json) => boolean) => rowsOf(svc, table).some(f);
check(
  'export: the profiles, decrypted for their owner (first name and date of birth)',
  has(
    'user_provider',
    'profiles',
    (x) => String(x.first_name).includes(`Kid${MARK}`) && JSON.stringify(x).includes('2017-06-01'),
  ),
  rowsOf('user_provider', 'profiles').map((x) => Object.keys(x)),
);
check(
  'export: the health profile decrypted (allergies and medications in clear)',
  has(
    'user_provider',
    'health_profiles',
    (x) => JSON.stringify(x).includes('peanuts') && JSON.stringify(x).includes('aspirin'),
  ),
);
check(
  'export: progress, habit and goal rows',
  has('user_provider', 'progress_entries', (x) => String(x.notes).includes(MARK)) &&
    has('user_provider', 'habits', (x) => String(x.title).includes(MARK)) &&
    has('user_provider', 'goals', (x) => String(x.title).includes(MARK)),
);
check(
  'export: both clinician notes are in (the patient’s right of access), author identity redacted, role kept',
  rowsOf('user_provider', 'clinician_note').filter((x) => String(x.body).includes(MARK)).length ===
    2 &&
    rowsOf('user_provider', 'clinician_note').every(
      (x) => !('author_user_id' in x) && x.author_role,
    ),
  rowsOf('user_provider', 'clinician_note').map((x) => Object.keys(x)),
);
check(
  'export: the clinician-written urgent-care line is in the exported plan version, and made no task',
  has('user_provider', 'care_plan_versions', (v) =>
    (v.items ?? []).some(
      (i: Json) => i.item_key === URGENT_LINE_KEY && i.instructions === URGENT_LINE_TEXT,
    ),
  ) && !rowsOf('user_provider', 'care_plan_task').some((t) => t.item_key === URGENT_LINE_KEY),
);
check(
  'export: care plan, tasks, check-in, red flag, outcome review',
  has('user_provider', 'care_plans', () => true) &&
    rowsOf('user_provider', 'care_plan_task').length >= 3 &&
    has('user_provider', 'care_plan_check_in', () => true) &&
    has('user_provider', 'profile_red_flags', () => true) &&
    has('user_provider', 'care_outcome_review', () => true),
);
check(
  'export: the consent attestation with its reason',
  has(
    'user_provider',
    'consent_verification',
    (x) =>
      x.verification_method === 'guardian_attestation' && String(x.attestation_reason).length > 20,
  ),
);
check(
  'export: care team seats and notification target',
  rowsOf('user_provider', 'care_team_member').length >= 3 &&
    has('user_provider', 'notification_targets', (x) => JSON.stringify(x).includes(MARK)),
);
check(
  'export: ai-content documents, pages, the HbA1c reading, classification, intake',
  has('ai_content', 'documents', () => true) &&
    has('ai_content', 'report_pages', () => true) &&
    has('ai_content', 'biomarker_readings', (x) => x.marker_code === 'hba1c') &&
    has('ai_content', 'rro_classifications', () => true) &&
    has('ai_content', 'intake_submissions', () => true),
);
check(
  'export: booking and order',
  has('booking', 'bookings', (x) => String(x.notes).includes(MARK)) &&
    has('payment', 'orders', (x) => JSON.stringify(x).includes(MARK)),
);
check(
  'export: the auth credential is listed without its password hash, MFA secret or tokens',
  rowsOf('auth', 'credentials').length === 1 &&
    ['password_hash', 'mfa_secret', 'email_verification_token', 'password_reset_token'].every(
      (k) => !(k in (rowsOf('auth', 'credentials')[0] as Json)),
    ),
  Object.keys(rowsOf('auth', 'credentials')[0] ?? {}),
);
const SECRET_KEY =
  /(_encrypted$|^password$|password_hash|secret|token_hash|^file_key$|thumbnail_key|encryption_key|^checksum$|_token$)/;
const secretKeys: string[] = [];
for (const [svc, v] of Object.entries<Json>(EXP.services)) {
  for (const [t, entry] of Object.entries<Json>(v.tables ?? {})) {
    for (const row of entry.rows ?? []) {
      for (const k of Object.keys(row)) if (SECRET_KEY.test(k)) secretKeys.push(`${svc}.${t}.${k}`);
    }
  }
}
check(
  'export: no ciphertext, token hash, storage key or secret column in any exported row',
  secretKeys.length === 0,
  [...new Set(secretKeys)],
);
check(
  'export: omitted columns are named per table, so the reader knows what was left out',
  Object.values<Json>(EXP.services).some((v) =>
    Object.values<Json>(v.tables ?? {}).some((t) => (t.omitted_columns ?? []).length > 0),
  ),
);
const exportText = JSON.stringify(EXP);
check(
  'export: nothing of the other accounts',
  !exportText.includes(CMARK) && !exportText.includes(bystander.email),
  null,
);
check(
  'export: the completeness block counts what it lists',
  EXP.completeness.rows_total > 50 && EXP.completeness.tables_with_rows >= 25,
  EXP.completeness,
);
const dsar = await sql`SELECT * FROM data_export_requests WHERE user_id = ${PU}::uuid`;
check(
  'DB: the access request is recorded',
  dsar.length >= 1 && dsar[0]?.export_type === 'dsar',
  dsar,
);
r = await http('POST', '/users/me/data-export/complete', parent.token);
const AUDITISH = new Set(['phi_access_log', 'data_export_requests']);
const countsOf = (e: Json) =>
  Object.fromEntries(
    Object.entries<Json>(e.services).flatMap(([svc, v]) =>
      Object.entries<Json>(v.tables ?? {})
        .filter(([t]) => !AUDITISH.has(t))
        .map(([t, x]) => [`${svc}.${t}`, x.count]),
    ),
  );
check(
  'a second export lists the same rows (only the access log, which records the reads, grew)',
  r.status === 200 && Bun.deepEquals(countsOf(r.body.data), countsOf(EXP)),
  r.body?.data?.completeness,
);

// ── 3. snapshots before the erase ──────────────────────────────────────────────────────────────
section('3. before the erase: controls, storage, cache, mail');
const CONTROL_PATTERNS = [BP, bystander.credentialId, bystander.email, CMARK];
const CONTROL2_PATTERNS = [B2P, bystander2.credentialId, bystander2.email];
const control1Before = await fingerprint(CONTROL_PATTERNS);
const control2Before = await fingerprint(CONTROL2_PATTERNS);
check(
  'control 1 has rows in several tables',
  Object.keys(control1Before).length >= 8,
  Object.keys(control1Before).length,
);
const reportKeysBefore = await listKeys(DOCS_BUCKET, `reports/${DAD}/`);
const exportKeysBefore = await listKeys(EXPORTS_BUCKET, `gdpr-exports/${PU}/`);
check(
  'S3: the report object and the export marker exist',
  reportKeysBefore.length >= 1 && exportKeysBefore.length === 1,
  { reportKeysBefore, exportKeysBefore },
);
const redisBefore = [...(await redisKeys(parent.credentialId)), ...(await redisKeys(PU))];
check('Redis: the account has request counters', redisBefore.length >= 1, redisBefore);
const mailCount = async () =>
  (
    (await (
      await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${parent.email}"`)}`)
    ).json()) as Json
  ).messages?.length ?? 0;
const mailBefore = await mailCount();
const certsBefore = (await sql`SELECT count(*)::int AS n FROM gdpr_erasure_certificate`)[0]
  ?.n as number;

// ── 4. negatives before the erase ──────────────────────────────────────────────────────────────
section('4. erasure negatives (nothing changes)');
// A fresh login (and its logout) is the only way to hold a real revoked token; it writes a session and
// a login stamp, so it runs BEFORE the snapshot.
const revoked = await expectRevoked(parent, 'POST', '/users/me/data-export/complete');
check('export with a revoked token -> 401 TOKEN_REVOKED', revoked.status === 401, revoked.body);
const nBefore = await fingerprint(SUBJECT_PATTERNS);
r = await http('DELETE', '/users/me/gdpr-erase', null);
check('no token -> 401', r.status === 401, r.body);
r = await http('POST', `/users/${PU}/gdpr-erase`, parent.token, {
  immediate: true,
  reason: 'I want it gone now, please',
});
check('a normal account cannot use the admin erase -> 403', r.status === 403, r.body);
r = await http('POST', `/users/${PU}/gdpr-erase`, null, {
  immediate: true,
  reason: 'No token at all here',
});
check('admin erase, no token -> 401', r.status === 401, r.body);
r = await http('POST', `/users/${crypto.randomUUID()}/gdpr-erase`, admin.token, {
  immediate: true,
  reason: 'Unknown account to erase',
});
check('admin erase, unknown account -> 404', r.status === 404, r.body);
r = await http('POST', '/users/not-a-uuid/gdpr-erase', admin.token, {
  immediate: true,
  reason: 'Malformed account id',
});
check('admin erase, malformed id -> 400', r.status === 400, r.body);
r = await http('POST', `/users/${PU}/gdpr-erase`, admin.token, { immediate: true });
check('admin erase, no reason -> 400', r.status === 400, r.body);
r = await http('POST', `/users/${PU}/gdpr-erase`, admin.token, {
  immediate: true,
  reason: 'short',
});
check('admin erase, reason too short -> 400', r.status === 400, r.body);
r = await http('POST', `/users/${PU}/gdpr-erase`, admin.token, {
  immediate: true,
  reason: 'A fine reason',
  extra: 1,
});
check('admin erase, unknown field -> 400 (strict)', r.status === 400, r.body);
r = await malformedJson('POST', `/users/${PU}/gdpr-erase`, admin.token);
check('admin erase, malformed JSON -> 400', r.status === 400, r.body);
for (const [m, p, b] of [
  ['GET', `/internal/gdpr/subject/${PU}`, undefined],
  ['GET', `/internal/gdpr/accounts/${PU}/export`, undefined],
  ['POST', `/internal/gdpr/accounts/${PU}/erase`, {}],
  ['POST', '/internal/gdpr/erasure-scan', {}],
  ['POST', '/internal/gdpr/retention-purge', {}],
] as const) {
  r = await hmac(m, p, b, { omitHeaders: true });
  check(`${m} ${p.replace(PU, ':userId')} without a signature -> 401`, r.status === 401, r.body);
  r = await hmac(m, p, b, { signature: 'f'.repeat(64) });
  check('  with a forged signature -> 401', r.status === 401, r.body);
  r = await http(m, p, parent.token, b);
  check('  with a user token instead of a signature -> 401', r.status === 401, r.status);
}
r = await hmac('POST', '/internal/gdpr/erasure-scan', { asOf: 'tomorrow' });
check('scan with a bad asOf -> 400', r.status === 400, r.body);
r = await hmac('GET', `/internal/gdpr/subject/${crypto.randomUUID()}`);
check('subject of an unknown account -> 404', r.status === 404, r.body);
r = await hmac('POST', '/internal/gdpr/erasure-scan', {
  asOf: new Date(Date.now() + 40 * DAY).toISOString(),
  userId: crypto.randomUUID(),
});
check(
  'a scan for an unknown account erases nothing -> 200, evaluated 0',
  r.status === 200 && r.body.data.evaluated === 0,
  r.body,
);
const nAfter = await fingerprint(SUBJECT_PATTERNS);
const changedTables = [...new Set([...Object.keys(nBefore), ...Object.keys(nAfter)])].filter(
  (k) => nBefore[k] !== nAfter[k],
);
// Refused requests are audited by design (the access log records 401/403/404 against the profile).
check(
  'none of the negatives changed a row about the account, except the audit of the refusals themselves',
  changedTables.every((t) => /phi_access_log|audit_logs/.test(t)),
  changedTables,
);

// ── 5. the request, the grace period, the scan ─────────────────────────────────────────────────
section('5. the account holder asks; the grace period holds; the operator scan executes');
r = await http('DELETE', '/users/me/gdpr-erase', parent.token);
check(
  'DELETE /users/me/gdpr-erase -> 201 (request recorded)',
  r.status === 201 || r.status === 200,
  r.body,
);
const reqRow = (
  await sql`SELECT * FROM gdpr_erasure_requests WHERE user_id = ${PU}::uuid`
)[0] as Json;
check(
  'DB: pending, 30 day grace period',
  reqRow?.status === 'pending' &&
    new Date(reqRow.grace_period_ends).getTime() > Date.now() + 29 * DAY,
  reqRow,
);
r = await hmac('POST', '/internal/gdpr/erasure-scan', { userId: PU });
check(
  'a scan inside the grace period erases nothing',
  r.status === 200 && r.body.data.erased === 0 && r.body.data.evaluated === 0,
  r.body,
);
check(
  '  the account still has all its rows',
  total(await sweep([PU])) > 0 &&
    (await sql`SELECT status FROM users WHERE id = ${PU}::uuid`)[0]?.status === 'active',
);
r = await http('GET', '/users/me/gdpr-erase', parent.token);
check('status route shows the request while it waits', r.status === 200, r.body);

const certsMid = (await sql`SELECT count(*)::int AS n FROM gdpr_erasure_certificate`)[0]
  ?.n as number;
const asOf = new Date(Date.now() + 31 * DAY).toISOString();
r = await hmac('POST', '/internal/gdpr/erasure-scan', { asOf, userId: PU });
check(
  'the scan after the grace period -> 200, one erased, none failed',
  r.status === 200 && r.body.data.erased === 1 && r.body.data.failed === 0,
  r.body,
);

// ── 6. the proof ───────────────────────────────────────────────────────────────────────────────
section('6. proof by independent sweep');
const reqAfter = (
  await sql`SELECT * FROM gdpr_erasure_requests WHERE id = ${reqRow.id}::uuid`
)[0] as Json;
check(
  'DB: the request is completed, linked to a certificate, user_id replaced by the nil uuid',
  reqAfter.status === 'completed' &&
    !!reqAfter.certificate_id &&
    reqAfter.user_id === '00000000-0000-0000-0000-000000000000' &&
    reqAfter.executed_by === 'system',
  reqAfter,
);
const certRow = (
  await sql`SELECT * FROM gdpr_erasure_certificate WHERE id = ${reqAfter.certificate_id}::uuid`
)[0] as Json;
check(
  'DB: one certificate more',
  (await sql`SELECT count(*)::int AS n FROM gdpr_erasure_certificate`)[0]?.n === certsMid + 1 &&
    certsMid === certsBefore,
);
check(
  'certificate: subject_hash is sha256 of the user id, not the id',
  certRow.subject_hash === sha(PU),
);
const certText = JSON.stringify(certRow);
const personal = [PU, parent.credentialId, ...profileIds, parent.email, MARK, 'Pat', 'Parent'];
check(
  'certificate: no id, address, name or marker of the account in it',
  personal.every((p) => !certText.includes(p)),
  personal.filter((p) => certText.includes(p)),
);
check(
  'certificate: lists the five services with table names and counts only',
  Object.keys(certRow.report.services).sort().join() ===
    'ai_content,auth,booking,payment,user_provider' && certRow.report.totals.deleted > 50,
  certRow.report.totals,
);
const keptByLaw = certRow.report.services.user_provider.retention ?? {};
check(
  'certificate: records the clinical retention (clock, years from CLINICAL_RECORD_RETENTION_YEARS, rows kept) and no text',
  keptByLaw.clinician_note?.clock === 'clinical' &&
    keptByLaw.clinician_note?.years === 10 &&
    keptByLaw.clinician_note?.rows === clinicalBefore.notes.length &&
    keptByLaw.care_outcome_review?.rows === clinicalBefore.reviews.length &&
    certRow.report.services.user_provider.tables.clinician_note?.action === 'retained',
  keptByLaw,
);
check(
  'certificate: records the financial retention of payment (7 years) with row counts',
  certRow.report.services.payment.retention?.orders?.clock === 'financial' &&
    certRow.report.services.payment.retention?.orders?.years === 7 &&
    certRow.report.services.payment.retention?.orders?.rows >= 1,
  certRow.report.services.payment.retention,
);
check(
  'certificate: records the registry digest and who executed it',
  /^[0-9a-f]{64}$/.test(certRow.registry_digest) && certRow.executed_by === 'system',
);

const post = await sweep(SUBJECT_PATTERNS);
const postFlat = DB_NAMES.flatMap((n) =>
  Object.entries(post[n] ?? {}).map(([t, c]) => [`${n}.${t}`, c] as const),
);
console.log(`  after: ${postFlat.length} tables still mention the account (${total(post)} rows)`);
for (const [t, c] of postFlat) console.log(`    ${t}: ${c}`);

// Personal TEXT must be gone everywhere: the marker (names, notes, titles, reasons) and the address.
// Except the clinical records RETAINED BY LAW (G210): the clinicians' own text stays, so the marker
// that the test typed into it stays. The patient link in them is proven gone below.
const CLINICAL_KEPT = ['clinician_note', 'care_outcome_review'];
const textLeft = await sweep([MARK, parent.email]);
const clinicalText = { ...(textLeft.user_provider ?? {}) } as Record<string, number>;
for (const t of CLINICAL_KEPT) delete (textLeft.user_provider as Record<string, number>)[t];
check(
  'no row in any of the five databases still holds the account’s address or any marker text (except the retained clinical text)',
  total(textLeft) === 0,
  textLeft,
);
check(
  'the retained clinical text is exactly the notes and the review, nothing else',
  clinicalText.clinician_note === clinicalBefore.notes.length &&
    (clinicalText.care_outcome_review ?? 0) >= 1,
  clinicalText,
);
const ids = [PU, parent.credentialId, ...profileIds, parent.email];
const idsInClinical = await sweep(ids);
check(
  'the retained clinical records hold NO identifier of the account (profile ids, user ids, address)',
  CLINICAL_KEPT.every((t) => !(t in (idsInClinical.user_provider ?? {}))),
  idsInClinical.user_provider,
);

/**
 * Where the opaque ids may remain, and why (each is decided in the registry; this list is the
 * reviewer's, written down independently). Anything else holding an id is a miss.
 */
const EXPECTED_RESIDUE: Record<string, string> = {
  'user_provider.users':
    'the anonymised account row (bookings, authored records and audit rows point at it)',
  'user_provider.phi_access_log':
    'HIPAA 164.312(b): who accessed which record; IP address and user agent blanked',
  'user_provider.clinician_note':
    'retained by law (G210): the text stays, the patient link is a random token (the marker text is in the body)',
  'user_provider.care_outcome_review':
    'retained by law (G210): the lead’s decision stays, the patient link is a random token',
  'user_provider.caregiver_consent_audit': 'append-only evidence of every consent change',
  'user_provider.consent_verification_audit':
    'append-only evidence of the consent trail; holds no address, token or reason',
  'user_provider.care_team_audit':
    'append-only evidence of who sat on the team and when; metadata cleared',
  'user_provider.admin_actions': 'the administrators’ audit (target ids only)',
  'user_provider.gdpr_erasure_requests': 'the bookkeeping of this erasure (user id replaced)',
  'ai_content.phi_access_log': 'HIPAA audit of reads; IP and user agent blanked',
  'ai_content.ai_usage': 'cost metering kept without the person: profile and caller cut loose',
  'ai_content.ai_usage_log': 'cost metering kept without the person',
  'booking.bookings': 'anonymised: user and profile replaced, free text cleared',
  'payment.orders': 'retained by law (7 years), anonymised',
  'payment.order_items': 'retained with the order; description cleared',
  'payment.payments': 'retained by law, anonymised',
  'payment.invoices': 'retained by law, anonymised',
  'payment.refunds': 'retained by law, free text cleared',
  'payment.subscriptions': 'retained by law, anonymised',
  'auth.audit_logs': 'security audit with address, IP and user agent scrubbed',
  'auth.processed_events': 'event ids',
};
const unexpected = postFlat.filter(([t]) => !(t in EXPECTED_RESIDUE));
check(
  'ids survive only in the tables that are retained on purpose',
  unexpected.length === 0,
  unexpected,
);

const count = async (q: PromiseLike<Json[]>) => (await q)[0]?.n as number;
const gone: Array<[string, number]> = [
  [
    'profiles',
    await count(sql`SELECT count(*)::int AS n FROM profiles WHERE account_user_id = ${PU}::uuid`),
  ],
  [
    'health_profiles',
    await count(sql`SELECT count(*)::int AS n FROM health_profiles WHERE user_id = ${PU}::uuid`),
  ],
  [
    'clinician_note',
    await count(
      sql`SELECT count(*)::int AS n FROM clinician_note WHERE profile_id = ANY(${profileIds}::uuid[])`,
    ),
  ],
  [
    'care_plan_check_in',
    await count(
      sql`SELECT count(*)::int AS n FROM care_plan_check_in WHERE profile_id = ANY(${profileIds}::uuid[])`,
    ),
  ],
  [
    'profile_red_flags',
    await count(
      sql`SELECT count(*)::int AS n FROM profile_red_flags WHERE profile_id = ANY(${profileIds}::uuid[])`,
    ),
  ],
  [
    'care_outcome_review',
    await count(
      sql`SELECT count(*)::int AS n FROM care_outcome_review WHERE profile_id = ANY(${profileIds}::uuid[])`,
    ),
  ],
  [
    'care_team_member',
    await count(
      sql`SELECT count(*)::int AS n FROM care_team_member WHERE profile_id = ANY(${profileIds}::uuid[])`,
    ),
  ],
  [
    'consent_verification',
    await count(
      sql`SELECT count(*)::int AS n FROM consent_verification WHERE profile_id = ANY(${profileIds}::uuid[])`,
    ),
  ],
  [
    'caregiver_consent',
    await count(
      sql`SELECT count(*)::int AS n FROM caregiver_consent WHERE profile_id = ANY(${profileIds}::uuid[])`,
    ),
  ],
];
check(
  'core: no row of the append-only clinical tables (notes, check-ins, red flags, reviews) or the profile data is reachable by the account’s ids',
  gone.every(([, n]) => n === 0),
  gone,
);
// G210: the retained clinical records, row by row.
const notesAfter = (await sql`
  SELECT id::text AS id, profile_id::text AS profile_id, author_user_id::text AS author, body, created_at, anonymised_at
    FROM clinician_note WHERE id = ANY(${clinicalBefore.notes.map((n) => n.id as string)}::uuid[]) ORDER BY created_at, id`) as Json[];
check(
  'G210: every clinician note of the patient is still there, text and author byte for byte',
  notesAfter.length === clinicalBefore.notes.length &&
    notesAfter.every(
      (n, i) =>
        n.body === clinicalBefore.notes[i]?.body && n.author === clinicalBefore.notes[i]?.author,
    ),
  notesAfter.length,
);
check(
  '  the patient link is gone: a new token that is none of the account’s ids, marked anonymised',
  notesAfter.every(
    (n) => !profileIds.includes(n.profile_id) && n.profile_id !== PU && n.anonymised_at !== null,
  ),
);
check(
  '  one token per patient profile: the two notes stay grouped (one profile), the token is not derivable (not a hash of the id)',
  new Set(notesAfter.map((n) => n.profile_id)).size === 1 &&
    notesAfter[0]?.profile_id !== sha(profileIds[0] as string).slice(0, 32),
);
const reviewsAfter = (await sql`
  SELECT id::text AS id, profile_id::text AS profile_id, note, decision, review_point, anonymised_at
    FROM care_outcome_review WHERE id = ANY(${clinicalBefore.reviews.map((n) => n.id as string)}::uuid[]) ORDER BY created_at, id`) as Json[];
check(
  'G210: the outcome review is kept (decision, note, review point), patient link replaced',
  reviewsAfter.length === clinicalBefore.reviews.length &&
    reviewsAfter.every(
      (v, i) =>
        v.note === clinicalBefore.reviews[i]?.note &&
        v.decision === clinicalBefore.reviews[i]?.decision &&
        JSON.stringify(v.review_point) ===
          JSON.stringify(clinicalBefore.reviews[i]?.review_point) &&
        !profileIds.includes(v.profile_id) &&
        v.anonymised_at !== null,
    ),
);
const userAfter = (await sql`SELECT * FROM users WHERE id = ${PU}::uuid`)[0] as Json;
check(
  'core: the users row is anonymised (address erased, name replaced, phone gone, deactivated, login link replaced)',
  /erased/.test(userAfter.email) &&
    !userAfter.email.includes(parent.email) &&
    userAfter.phone_hash === null &&
    userAfter.status === 'deactivated' &&
    userAfter.auth_id !== parent.credentialId &&
    !JSON.stringify(userAfter).includes(MARK),
  userAfter,
);
check(
  'auth: the credential and its sessions are gone',
  (
    await DBS.auth`SELECT count(*)::int AS n FROM credentials WHERE id = ${parent.credentialId}::uuid`
  )[0]?.n === 0,
);
check(
  'ai-content: documents, pages, readings, classifications, intake are empty for the account',
  (
    await DBS.ai_content`SELECT (SELECT count(*) FROM documents WHERE profile_id = ANY(${profileIds}::uuid[]))::int + (SELECT count(*) FROM report_pages WHERE profile_id = ANY(${profileIds}::uuid[]))::int + (SELECT count(*) FROM biomarker_readings WHERE profile_id = ANY(${profileIds}::uuid[]))::int + (SELECT count(*) FROM rro_classifications WHERE profile_id = ANY(${profileIds}::uuid[]))::int + (SELECT count(*) FROM intake_submissions WHERE profile_id = ANY(${profileIds}::uuid[]))::int AS n`
  )[0]?.n === 0,
);
const bk = (
  await DBS.booking`SELECT count(*)::int AS n FROM bookings WHERE user_id = ${parent.credentialId}::uuid OR user_id = ${PU}::uuid OR profile_id = ANY(${profileIds}::uuid[])`
)[0]?.n;
check('booking: no booking is attributable to the account any more', bk === 0, bk);
const ord = (
  await DBS.payment`SELECT count(*)::int AS n FROM orders WHERE user_id = ${parent.credentialId}::uuid OR user_id = ${PU}::uuid`
)[0]?.n;
check('payment: no order is attributable to the account any more', ord === 0, ord);

section('6b. storage, cache, mail, tokens');
check(
  'S3: the report objects are deleted',
  (await listKeys(DOCS_BUCKET, `reports/${DAD}/`)).length === 0 &&
    (await listKeys(DOCS_BUCKET, `reports/${CHILD}/`)).length === 0,
);
check(
  'S3: the export marker is deleted',
  (await listKeys(EXPORTS_BUCKET, `gdpr-exports/${PU}/`)).length === 0,
);
const redisAfter = [...(await redisKeys(parent.credentialId)), ...(await redisKeys(PU))];
check('Redis: the account’s counters and caches are purged', redisAfter.length === 0, redisAfter);
const mailAfter = await mailCount();
check(
  'Mailpit: untouched (a mail server is not ours to erase; the deployment’s retention applies)',
  mailAfter === mailBefore,
  { mailBefore, mailAfter },
);
r = await http('GET', '/users/me', parent.token);
check('the old access token is dead -> 401', r.status === 401, r.body);
const lg = await fetch(`${AUTH}/auth/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: parent.email, password: 'Test1234!@#' }),
});
check(
  'login with the old credentials is refused (no account)',
  lg.status === 401 || lg.status === 400 || lg.status === 404,
  lg.status,
);

section('6c. other accounts are byte-identical');
check(
  'control 1 (an account with its own profile, seat, note and data): every row identical',
  Bun.deepEquals(control1Before, await fingerprint(CONTROL_PATTERNS)),
);
check(
  'control 2: every row identical',
  Bun.deepEquals(control2Before, await fingerprint(CONTROL2_PATTERNS)),
);
check(
  'the shared lead (a clinician on the erased account’s team) was not touched',
  (await sql`SELECT status FROM users WHERE auth_id = ${lead.credentialId}::uuid`)[0]?.status ===
    'active',
);

section('6d. idempotent, and the triggers still hold');
const nowRows = JSON.stringify(await fingerprint([PU, ...profileIds]));
r = await hmac('POST', '/internal/gdpr/erasure-scan', { asOf, userId: PU });
check(
  'a second scan finds nothing to do',
  r.status === 200 && r.body.data.evaluated === 0 && r.body.data.erased === 0,
  r.body,
);
r = await hmac('POST', `/internal/gdpr/accounts/${PU}/erase`, {});
check(
  'a second erase of the same account -> 200 already_erased with the same certificate',
  r.status === 200 &&
    r.body.data.already_erased === true &&
    r.body.data.certificate.id === certRow.id,
  r.body,
);
check(
  '  and not one more row changed',
  nowRows === JSON.stringify(await fingerprint([PU, ...profileIds])),
);
check(
  '  nor one more certificate',
  (await sql`SELECT count(*)::int AS n FROM gdpr_erasure_certificate`)[0]?.n === certsMid + 1,
);
const refused = async (fn: () => PromiseLike<unknown>) => {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
};
// Probes: the append-only triggers are intact after the erase; the privileged function accepts only its allow-list.
const anyNote = (await sql`SELECT id FROM clinician_note LIMIT 1`)[0]?.id as string;
check(
  'trigger: a direct DELETE on clinician_note is still refused',
  await refused(() => sql`DELETE FROM clinician_note WHERE id = ${anyNote}::uuid`),
);
check(
  'trigger: a direct UPDATE on the access log is still refused',
  await refused(
    () =>
      sql`UPDATE phi_access_log SET ip = NULL WHERE id = (SELECT id FROM phi_access_log LIMIT 1)`,
  ),
);
check(
  'trigger: the certificate cannot be edited',
  await refused(
    () =>
      sql`UPDATE gdpr_erasure_certificate SET executed_by = 'admin' WHERE id = ${certRow.id}::uuid`,
  ),
);
check(
  'function: a table outside the allow-list is refused',
  await refused(
    () => sql`SELECT gdpr_privileged_apply('delete', 'users', 'id', ARRAY[${PU}], NULL::jsonb)`,
  ),
);
check(
  'function: a column outside the allow-list is refused',
  await refused(
    () =>
      sql`SELECT gdpr_privileged_apply('delete', 'clinician_note', 'body', ARRAY['x'], NULL::jsonb)`,
  ),
);
check(
  'function: an update value outside the vocabulary is refused',
  await refused(
    () =>
      sql`SELECT gdpr_privileged_apply('update', 'phi_access_log', 'profile_id', ARRAY[${profileIds[0] as string}], '{"ip":"literal:evil"}'::jsonb)`,
  ),
);
check(
  'function: a pseudonym may only replace the key column itself (not the text)',
  await refused(
    () =>
      sql`SELECT gdpr_privileged_apply('update', 'clinician_note', 'profile_id', ARRAY[${profileIds[0] as string}], '{"body":"pseudonym"}'::jsonb)`,
  ),
);
check(
  'function: the note text cannot be blanked through the function (not in the allow-list)',
  await refused(
    () =>
      sql`SELECT gdpr_privileged_apply('update', 'clinician_note', 'profile_id', ARRAY[${profileIds[0] as string}], '{"body":"erased_text"}'::jsonb)`,
  ),
);
check(
  'function: an operation that is not delete or update is refused',
  await refused(
    () =>
      sql`SELECT gdpr_privileged_apply('truncate', 'clinician_note', 'profile_id', ARRAY['x'], NULL::jsonb)`,
  ),
);

// ── 6e. retention: the retained clinical records are deleted when the period ends ──────────────
section('6e. clinical retention: kept for CLINICAL_RECORD_RETENTION_YEARS, then deleted');
const keptIds = [...clinicalBefore.notes, ...clinicalBefore.reviews].map((x) => x.id as string);
const stillThere = async () =>
  ((await sql`SELECT count(*)::int AS n FROM clinician_note WHERE id = ANY(${keptIds}::uuid[])`)[0]
    ?.n as number) +
  ((
    await sql`SELECT count(*)::int AS n FROM care_outcome_review WHERE id = ANY(${keptIds}::uuid[])`
  )[0]?.n as number);
r = await hmac('POST', '/internal/gdpr/retention-purge', {});
check(
  'a purge today deletes none of them (they are days old, the period is 10 years)',
  r.status === 200 && r.body.data.retention_years === 10 && (await stillThere()) === keptIds.length,
  r.body,
);
const controlNotes = (
  await sql`SELECT count(*)::int AS n FROM clinician_note WHERE anonymised_at IS NULL`
)[0]?.n as number;
r = await hmac('POST', '/internal/gdpr/retention-purge', {
  asOf: new Date(Date.now() + 9 * 365 * DAY).toISOString(),
});
check(
  'a purge 9 years on still deletes none of them',
  r.status === 200 && (await stillThere()) === keptIds.length,
  r.body,
);
r = await hmac('POST', '/internal/gdpr/retention-purge', {
  asOf: new Date(Date.now() + 11 * 365 * DAY).toISOString(),
});
check(
  'a purge 11 years on deletes them (through the privileged function)',
  r.status === 200 && r.body.data.deleted >= keptIds.length && (await stillThere()) === 0,
  r.body,
);
check(
  '  and only records of ERASED patients: every other patient’s notes are untouched',
  ((await sql`SELECT count(*)::int AS n FROM clinician_note WHERE anonymised_at IS NULL`)[0]
    ?.n as number) === controlNotes && controlNotes >= 2,
  controlNotes,
);
r = await hmac('POST', '/internal/gdpr/retention-purge', {
  asOf: new Date(Date.now() + 11 * 365 * DAY).toISOString(),
});
check('a second purge deletes nothing', r.status === 200 && r.body.data.deleted === 0, r.body);
r = await hmac('POST', '/internal/gdpr/retention-purge', { asOf: 'tomorrow' });
check('purge with a bad asOf -> 400', r.status === 400, r.body);

// ── 7. a clinician is erased by an admin ───────────────────────────────────────────────────────
section(
  '7. provider erasure by an admin: seats end, authored records stay under an anonymised author',
);
const MEMBER_EMAIL = member.account.email;
const memberUser = (
  await sql`SELECT * FROM users WHERE auth_id = ${member.credentialId}::uuid`
)[0] as Json;
const MU = memberUser.id as string;
const noteBefore = (await sql`SELECT * FROM clinician_note WHERE id = ${B2NOTE}::uuid`)[0] as Json;
const seatsBefore = (
  await sql`SELECT count(*)::int AS n FROM care_team_member WHERE provider_user_id = ${MU}::uuid AND status = 'active'`
)[0]?.n as number;
check(
  'fixture: the doctor has an active seat on control 2 and authored its note',
  seatsBefore >= 1 && noteBefore?.author_user_id === MU,
  { seatsBefore, author: noteBefore?.author_user_id },
);
const provRowBefore = (
  await sql`SELECT * FROM providers WHERE id = ${member.providerId}::uuid`
)[0] as Json;
check('fixture: the doctor’s provider row exists', !!provRowBefore);
r = await http('POST', `/users/${MU}/gdpr-erase`, admin.token, {
  immediate: true,
  reason: 'Clinician asked to be erased',
});
check(
  'admin immediate erase -> 200 with a certificate',
  r.status === 200 && r.body.data.certificate?.id && r.body.data.already_erased === false,
  r.body,
);
const provCert = (
  await sql`SELECT * FROM gdpr_erasure_certificate WHERE subject_hash = ${sha(MU)}`
)[0] as Json;
check('certificate: executed by admin, hash of the user id', provCert?.executed_by === 'admin');
const act = (
  await sql`SELECT * FROM admin_actions WHERE target_id = ${MU}::uuid AND action_type = 'delete_user'`
)[0] as Json;
check(
  'DB: the admin action is recorded with the certificate id and the reason',
  !!act && JSON.stringify(act.details).includes(provCert.id) && String(act.reason).length > 5,
  act,
);
const providerRow = (
  await sql`SELECT * FROM providers WHERE id = ${member.providerId}::uuid`
)[0] as Json;
check(
  'DB: the providers row is anonymised and deactivated, not dropped (orders and bookings point at it)',
  !!providerRow &&
    !JSON.stringify(providerRow).includes(MEMBER_EMAIL) &&
    providerRow.status !== 'active',
  providerRow,
);
const seatsAfter =
  (await sql`SELECT * FROM care_team_member WHERE provider_user_id = ${MU}::uuid`) as Json[];
check(
  'DB: every seat of the clinician is ended (removed), none active',
  seatsAfter.length >= 1 &&
    seatsAfter.every((s) => s.status === 'removed' && s.removed_reason === 'admin_removed'),
  seatsAfter.map((s) => [s.status, s.removed_reason]),
);
const noteAfter = (await sql`SELECT * FROM clinician_note WHERE id = ${B2NOTE}::uuid`)[0] as Json;
check(
  'DB: the note the doctor wrote on another patient is KEPT, byte for byte (the patient’s record is theirs)',
  noteAfter?.body === noteBefore.body && noteAfter.author_user_id === MU,
);
check(
  '  and its author now points to an anonymised account row',
  /erased/.test((await sql`SELECT email FROM users WHERE id = ${MU}::uuid`)[0]?.email),
);
const provText = await sweep([MEMBER_EMAIL]);
check(
  'no personal text of the clinician remains anywhere (address)',
  total(provText) === 0,
  provText,
);
const c2 = await fingerprint(CONTROL2_PATTERNS);
check(
  'control 2 differs only by the ended seat (its note, profile and data are identical)',
  c2['user_provider.clinician_note'] === control2Before['user_provider.clinician_note'] &&
    c2['user_provider.profiles'] === control2Before['user_provider.profiles'],
);
r = await http('GET', '/providers/me', member.token);
check('the clinician’s old token is dead -> 401', r.status === 401, r.body);

// ── 8. 429 on production limits (own instance) ─────────────────────────────────────────────────
section('8. rate limit: export has a small budget (production limits, own instance)');
const REPO = resolve(import.meta.dir, '../../..');
const PORT = Number(process.env.GDPR_PORT ?? 3348);
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) {
  if (v === undefined || k.startsWith('LIMITS_') || k === 'LOGIN_RATE_LIMIT_MAX') continue;
  env[k] = v;
}
if (await fetch(`http://localhost:${PORT}/health`).catch(() => null)) {
  throw new Error(`port ${PORT} is in use; set GDPR_PORT`);
}
const proc = Bun.spawn(['bun', 'src/index.ts'], {
  cwd: resolve(REPO, 'apps/user-provider-service'),
  env: { ...env, USER_PROVIDER_SERVICE_PORT: String(PORT) },
  stdout: 'ignore',
  stderr: 'ignore',
});
process.on('exit', () => proc.kill());
let up = false;
for (let i = 0; i < 40 && !up; i++) {
  await Bun.sleep(500);
  const h = await fetch(`http://localhost:${PORT}/health`).catch(() => null);
  up = !!h?.ok && (await h.text()).includes('user-provider-service');
}
check('own instance is healthy', up);
const PROD = `http://localhost:${PORT}`;
const rl = await register('rl', 'gdpr');
const statuses: number[] = [];
let lastRes: Res = r;
for (let i = 0; i < 7; i++) {
  lastRes = await http('POST', '/users/me/data-export/complete', rl.token, undefined, PROD);
  statuses.push(lastRes.status);
}
check(
  'export: 5 per minute per account, then 429',
  statuses.slice(0, 5).every((s) => s === 200) && statuses[5] === 429 && statuses[6] === 429,
  statuses,
);
check(
  '  the 429 carries RATE_LIMITED and Retry-After, and no data of the account',
  code(lastRes) === 'RATE_LIMITED' &&
    !!lastRes.headers.get('retry-after') &&
    !JSON.stringify(lastRes.body).includes(rl.email),
  lastRes.body,
);
proc.kill();

console.log('\ngdpr export and erase: done');
await finish();
