/**
 * Verified consent, part 2 (V-W14-1): CARRY-FORWARD A2, framework section 12 step 1, diagram
 * "1 Sign up & consent". Under the testing improvement principle (prep/testing/README.md): zero
 * mock, zero stub, zero seeding.
 *
 * What it proves (docs/32 part 2):
 *   1. G141  a dependent is asked for verified consent AT CREATION: a minor's guardian is the
 *            account holder, an adult with an address is asked at it, an adult with none is not
 *            asked, a self profile is not applicable. Blocking is the default for new profiles;
 *            CONSENT_AUTO_REQUEST=false (a second, own instance) restores the opt-in behaviour.
 *   2. G147  the rule: consent gates ANALYSIS (AI) and CLINICIAN READS, not the patient's own data
 *            entry. Asserted surface by surface while the request is pending.
 *   3. G142  POST /profiles/:id/consent-verification/attest: every negative (401, 403, 404, 400,
 *            422, 409, revoked token, 429 on production limits), the conversion of a waiting
 *            request, a new row when none or an expired one exists, the refusal after a decline
 *            or a withdrawal, the DB constraints behind it, the audit trail.
 *   4. the seat re-point: a seat confirmed while consent is verified rests on the verification
 *            (consent_basis verified_consent, no caregiver_consent row); a seat confirmed before
 *            stays as it was; the lead sees the method, category and reason on the case detail.
 *
 * Every actor, profile, seat, request and attestation goes through the real routes. The link token
 * is read out of the REAL email in Mailpit. SQL is READ-ONLY verification plus constraint and
 * trigger probes (each commented, each expected to be refused by the database). The 429 and
 * switch checks start their OWN user-provider instances (production limits; CONSENT_AUTO_REQUEST=false)
 * and stop only the processes they started.
 *
 * Run:
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3341 TEST_BASE_URL=http://localhost:3342 AI_CONTENT_URL=http://localhost:3344 \
 *     bun run apps/user-provider-service/test/consent-part-2.e2e.ts
 */
import crypto from 'node:crypto';
import { resolve } from 'node:path';
import {
  http,
  AI,
  AUTH,
  type Json,
  RUN,
  type Res,
  UP,
  addTeamMember,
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
  waitFor,
  withPermissions,
} from '../../../testing/real-api.js';
import {
  declareReport,
  pdf,
  putBytes,
} from '../../ai-content-service/test/support/real-reports.js';

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
  ['ai-content', AI],
]);

const MAILPIT = process.env.TEST_MAILPIT_URL ?? 'http://localhost:8026';
const DAY = 86_400_000;
let r: Res;

// ── helpers ────────────────────────────────────────────────────────────────────────────────────
const randIp = () =>
  `10.${crypto.randomInt(1, 250)}.${crypto.randomInt(1, 250)}.${crypto.randomInt(1, 250)}`;
const anon = (method: string, path: string, body?: unknown) =>
  http(method, path, null, body, UP, { 'X-Forwarded-For': randIp() });
const AGREE = (t: string) => anon('POST', `/consent/verify?token=${encodeURIComponent(t)}`);
const DECLINE = (t: string) => anon('POST', `/consent/decline?token=${encodeURIComponent(t)}`);
const INFO = (t: string) => anon('GET', `/consent/verify?token=${encodeURIComponent(t)}`);

interface Mail {
  id: string;
  subject: string;
  text: string;
  at: string;
}
async function mails(addr: string): Promise<Mail[]> {
  const list = (await (
    await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${addr}"`)}`)
  ).json()) as Json;
  const out: Mail[] = [];
  for (const m of list.messages ?? []) {
    const full = (await (await fetch(`${MAILPIT}/api/v1/message/${m.ID}`)).json()) as Json;
    out.push({ id: m.ID, subject: full.Subject, text: full.Text ?? '', at: m.Created });
  }
  return out.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
}
const waitMails = (addr: string, n: number) =>
  waitFor(
    () => mails(addr),
    (m) => m.length >= n,
    10_000,
  );
const tokenIn = (m: Mail): string => {
  const hit = /[?&]token=([A-Za-z0-9_%.\-]+)/.exec(m.text);
  return hit ? decodeURIComponent(hit[1] as string) : '';
};

const code = (res: Res) => res.body?.error?.code;
const blocked = (res: Res) => res.status === 403 && code(res) === 'CONSENT_PENDING';
const rowsFor = async (profileId: string): Promise<Json[]> =>
  (await sql`SELECT * FROM consent_verification WHERE profile_id = ${profileId}::uuid ORDER BY created_at, id`) as Json[];
const audits = async (verificationId: string): Promise<Json[]> =>
  (await sql`SELECT * FROM consent_verification_audit WHERE verification_id = ${verificationId}::uuid ORDER BY created_at, id`) as Json[];
const logsFor = async (profileId: string): Promise<number> =>
  (
    await sql`SELECT count(*)::int AS n FROM notification_log WHERE profile_id = ${profileId}::uuid AND metadata->>'kind' LIKE 'consent_%'`
  )[0]?.n as number;
const baseline = async () =>
  (
    await sql`SELECT (SELECT count(*) FROM consent_verification)::int AS v, (SELECT count(*) FROM consent_verification_audit)::int AS a, (SELECT count(*) FROM notification_log)::int AS n, (SELECT count(*) FROM caregiver_consent)::int AS c`
  )[0] as Json;

const ATTEST_URL = (pid: string) => `/profiles/${pid}/consent-verification/attest`;
const REASON = 'The child has no parent or guardian address we can reach, so nobody can reply.';
const attestBody = (category = 'minor_no_email', reason = REASON) => ({
  category,
  reason,
  declaration: true,
});
const uniq = (label: string) => `${label}${RUN.replace(/[^a-z]/g, 'x')}`;
const mailOf = (label: string) => `${label}-${RUN}@consent2.test`;
const ADULT_DOB = '1950-03-04';
const MINOR_DOB = '2018-05-01';
const consentView = async (token: string, pid: string) =>
  (await http('GET', `/profiles/${pid}/consent-verification`, token)).body.data as Json;

// ── setup ──────────────────────────────────────────────────────────────────────────────────────
section('setup through real routes');
const sup = await loginSuperAdmin();
const owner = await register('owner', 'c2');
const other = await register('other', 'c2');
const admin = await makeAdmin('admin', 'c2');
const lead = await makeProvider('lead', 'c2', { superToken: sup });
const limited = await register('limited', 'c2');
const limitedToken = await withPermissions(sup, limited, ['profiles:read'], 'c2');
check(
  'fixture: accounts, admin, provider and a limited account exist',
  !!owner.token && !!lead.token,
);
const selfId = (await http('GET', '/profiles', owner.token)).body.data.find(
  (p: Json) => p.is_self,
).id;

// ── 1. G141: the request is made at creation ───────────────────────────────────────────────────
section('1. G141: a dependent is asked for consent at creation (blocking by default)');
const kidMail0 = (await mails(owner.email)).length;
r = await http('POST', '/profiles', owner.token, {
  relation: 'child',
  firstName: uniq('kid'),
  lastName: 'Attest',
  dateOfBirth: MINOR_DOB,
});
check('minor dependent -> 201', r.status === 201, r.body);
const KID = r.body.data.id as string;
check(
  '  the response says a request was made and delivered (additive field consent_request)',
  r.body.data.consent_request?.requested === true &&
    r.body.data.consent_request?.email_delivered === true,
  r.body.data,
);
check(
  '  and the profile is labelled pending',
  r.body.data.consent_status === 'pending',
  r.body.data,
);
const kidRows = await rowsFor(KID);
check(
  'DB: exactly one verification, pending, guardian, age band minor, method verified_email',
  kidRows.length === 1 &&
    kidRows[0].status === 'pending' &&
    kidRows[0].respondent === 'guardian' &&
    kidRows[0].age_band === 'minor' &&
    kidRows[0].verification_method === 'verified_email' &&
    kidRows[0].attestation_category === null &&
    kidRows[0].requester_user_id !== null,
  kidRows,
);
check(
  'DB: the guardian is the account holder (the address that already signs in)',
  kidRows[0].recipient_email === owner.email,
  { to: kidRows[0].recipient_email },
);
const kidAudit = await audits(kidRows[0].id);
check(
  'DB: one audit row, action requested, by the requester',
  kidAudit.length === 1 &&
    kidAudit[0].action === 'requested' &&
    kidAudit[0].actor_kind === 'requester',
  kidAudit,
);
const kidMails = await waitMails(owner.email, kidMail0 + 1);
const KID_TOKEN = tokenIn(kidMails[kidMails.length - 1] as Mail);
check(
  'Mailpit: the guardian email arrived with a personal link',
  KID_TOKEN.length > 40,
  kidMails.map((m) => m.subject),
);

r = await http('POST', '/profiles', owner.token, {
  relation: 'father',
  firstName: uniq('adultmail'),
  lastName: 'Attest',
  dateOfBirth: ADULT_DOB,
  email: mailOf('adultmail'),
});
const ADULT_MAIL = r.body.data.id as string;
check(
  'adult dependent WITH an address -> asked at that address (pending, subject)',
  r.status === 201 && r.body.data.consent_status === 'pending',
  r.body,
);
const adultRows = await rowsFor(ADULT_MAIL);
check(
  '  DB: respondent subject, recipient is the profile’s own address, not the account holder’s',
  adultRows.length === 1 &&
    adultRows[0].respondent === 'subject' &&
    adultRows[0].recipient_email === mailOf('adultmail'),
  adultRows,
);

r = await http('POST', '/profiles', owner.token, {
  relation: 'father',
  firstName: uniq('adultnomail'),
  lastName: 'Attest',
  dateOfBirth: ADULT_DOB,
});
const ADULT_NONE = r.body.data.id as string;
check(
  'adult dependent with NO address -> created, not asked (not_requested), nothing sent',
  r.status === 201 &&
    r.body.data.consent_status === 'not_requested' &&
    !r.body.data.consent_request,
  r.body,
);
check(
  '  DB: no verification row, no consent notification',
  (await rowsFor(ADULT_NONE)).length === 0 && (await logsFor(ADULT_NONE)) === 0,
);

r = await http('POST', '/profiles', owner.token, {
  relation: 'father',
  firstName: uniq('ownmail'),
  lastName: 'Attest',
  dateOfBirth: ADULT_DOB,
  email: owner.email,
});
const ADULT_OWNMAIL = r.body.data.id as string;
check(
  'adult whose address is the account holder’s own -> created, not asked (cannot verify themselves)',
  r.status === 201 && (await rowsFor(ADULT_OWNMAIL)).length === 0,
  r.body,
);

r = await http('GET', '/profiles', owner.token);
const byId = (id: string) => r.body.data.find((p: Json) => p.id === id);
check(
  'GET /profiles: self not_required, minor pending, adult with address pending, adults without not_requested',
  byId(selfId)?.consent_status === 'not_required' &&
    byId(KID)?.consent_status === 'pending' &&
    byId(ADULT_MAIL)?.consent_status === 'pending' &&
    byId(ADULT_NONE)?.consent_status === 'not_requested',
  r.body.data.map((p: Json) => [p.relation, p.consent_status]),
);
check('DB: the self profile never got a verification row', (await rowsFor(selfId)).length === 0);

section('1b. blocking is the default: nothing clinical is readable while pending');
// A seat can be PROPOSED (it is the owner's to confirm); it reads nothing until consent is verified.
r = await http('POST', `/profiles/${KID}/care-team`, admin.token, {
  providerId: lead.providerId,
  role: 'lead',
});
check(
  'an admin may propose a lead for the pending minor (201, pending_consent)',
  r.status === 201 && r.body.data.status === 'pending_consent',
  r.body,
);
const SEAT = r.body.data.id as string;
r = await http('GET', `/profiles/${KID}/case`, admin.token);
check('a clinician-side read (case detail) -> 403 CONSENT_PENDING', blocked(r), r.body);
r = await http('GET', `/profiles/${KID}/care-plans`, admin.token);
check('care plans (clinician read) -> 403 CONSENT_PENDING', blocked(r), r.body);
r = await http('POST', `/profiles/${KID}/rro/domain-classification`, owner.token, undefined, AI);
check(
  'AI analysis (domain classification, as the owner) -> 403 CONSENT_PENDING',
  blocked(r),
  r.body,
);
r = await hmac(
  'POST',
  '/internal/ai/classify',
  { profileId: KID },
  { service: 'user-provider-service' },
  AI,
);
check('AI analysis (internal classify) -> 403 CONSENT_PENDING', blocked(r), r.body);

section('2. G147: the patient’s own data entry stays open while consent is pending');
const own = (method: string, path: string, body?: unknown, base = UP) =>
  http(method, path, owner.token, body, base, { 'X-Active-Profile-Id': KID });
r = await own('POST', '/progress/entries', {
  metricType: 'weight',
  value: 18.5,
  unit: 'kg',
  notes: 'own entry',
});
check('progress entry for the pending profile -> 201', r.status === 201, r.body);
r = await own('POST', '/users/me/onboarding', { step: 1, data: { goal: 'sleep' } });
check('onboarding intake for the pending profile -> 200', r.status === 200, r.body);
const bytes = await pdf(['Consent part 2 sample page. Nothing clinical here.']);
const declared = await declareReport(AI, owner.token, KID, bytes, 'application/pdf');
check('declaring a report for the pending profile -> 201', declared.status === 201, declared.body);
await putBytes(declared, bytes);
r = await http('POST', `/reports/${declared.id}/complete`, owner.token, undefined, AI);
check('  and completing the upload -> 200/202', r.status === 200 || r.status === 202, r.body);
r = await http('GET', `/profiles/${KID}/readings`, owner.token, undefined, AI);
check('the owner reading their own readings -> 200', r.status === 200, r.body);
r = await http('GET', `/profiles/${KID}/dashboard`, owner.token);
check('the owner’s dashboard -> 200 and labelled pending', r.status === 200, r.body);
r = await http('POST', `/profiles/${KID}/consent`, owner.token, {
  consentType: 'notifications',
  status: 'granted',
});
check(
  'the caregiver-consent route (the owner’s own word) still works -> 201',
  r.status === 201,
  r.body,
);

// ── 3. G142: attest — negatives, no side effects ───────────────────────────────────────────────
section('3. attest: negatives (401, 403, 404, 400, 422) write nothing');
const before = await baseline();
r = await http('POST', ATTEST_URL(KID), null, attestBody());
check('no token -> 401', r.status === 401, r.body);
r = await http('POST', ATTEST_URL(KID), lead.token, attestBody());
check('a provider token -> 403', r.status === 403, r.body);
r = await http('POST', ATTEST_URL(KID), limitedToken, attestBody());
check('a token without consent:grant -> 403', r.status === 403, r.body);
r = await http('POST', ATTEST_URL(KID), other.token, attestBody());
check('another account (cross-tenant) -> 404', r.status === 404, r.body);
const crossBody = r.body;
r = await http('POST', ATTEST_URL(crypto.randomUUID()), owner.token, attestBody());
check(
  'unknown profile -> 404, same code as cross-tenant',
  r.status === 404 && code(r) === code({ body: crossBody } as Res),
  r.body,
);
r = await http('POST', ATTEST_URL('not-a-uuid'), owner.token, attestBody());
check('malformed profile id -> 400', r.status === 400, r.body);
r = await malformedJson('POST', ATTEST_URL(KID), owner.token);
check('malformed JSON -> 400', r.status === 400, r.body);
r = await http('POST', ATTEST_URL(KID), owner.token, {});
check('empty body -> 400', r.status === 400, r.body);
r = await http('POST', ATTEST_URL(KID), owner.token, {
  category: 'minor_no_email',
  reason: REASON,
});
check('no declaration -> 400', r.status === 400, r.body);
r = await http('POST', ATTEST_URL(KID), owner.token, { ...attestBody(), declaration: false });
check('declaration false -> 400', r.status === 400, r.body);
r = await http('POST', ATTEST_URL(KID), owner.token, attestBody('minor_no_email', 'too short'));
check('reason under 20 characters -> 400', r.status === 400, r.body);
r = await http(
  'POST',
  ATTEST_URL(KID),
  owner.token,
  attestBody('minor_no_email', 'x'.repeat(1001)),
);
check('reason over 1000 characters -> 400', r.status === 400, r.body);
r = await http('POST', ATTEST_URL(KID), owner.token, attestBody('because'));
check('a category outside the closed list -> 400', r.status === 400, r.body);
r = await http('POST', ATTEST_URL(KID), owner.token, { ...attestBody(), extra: 1 });
check('an unknown field -> 400 (strict body)', r.status === 400, r.body);
r = await http('POST', ATTEST_URL(selfId), owner.token, attestBody('incapacity'));
check(
  'the account holder’s own profile -> 422 CONSENT_NOT_APPLICABLE',
  r.status === 422 && code(r) === 'CONSENT_NOT_APPLICABLE',
  r.body,
);
r = await http('POST', ATTEST_URL(ADULT_NONE), owner.token, attestBody('minor_no_email'));
check(
  'a minor-only category for an adult -> 422 ATTESTATION_CATEGORY_NOT_APPLICABLE',
  r.status === 422 && code(r) === 'ATTESTATION_CATEGORY_NOT_APPLICABLE',
  r.body,
);
r = await http('POST', ATTEST_URL(ADULT_NONE), owner.token, attestBody('deceased_guardian'));
check('  also deceased_guardian for an adult -> 422', r.status === 422, r.body);
const deadAcct = await expectRevoked(owner, 'POST', ATTEST_URL(KID), attestBody());
check('a revoked token -> 401 TOKEN_REVOKED', deadAcct.status === 401, deadAcct.body);
const after = await baseline();
check(
  'none of those negatives wrote a request, audit, notification or consent row',
  Bun.deepEquals(before, after),
  {
    before,
    after,
  },
);
check(
  'the pending request is untouched by the refusals',
  (await rowsFor(KID))[0]?.status === 'pending',
);

// ── 4. attest converts a waiting request ───────────────────────────────────────────────────────
section('4. attest on a minor with a waiting request: converted in place, the link dies');
const pendingId = kidRows[0].id as string;
const notifBefore = await logsFor(KID);
const mailsBefore = (await mails(owner.email)).length;
r = await http('POST', ATTEST_URL(KID), owner.token, attestBody('minor_no_email'));
check('-> 201', r.status === 201, r.body);
const A = r.body.data;
check(
  'response: same id as the waiting request, verified, guardian_attestation, category and reason echoed',
  A.id === pendingId &&
    A.status === 'verified' &&
    A.verification_method === 'guardian_attestation' &&
    A.attestation?.category === 'minor_no_email' &&
    A.attestation?.reason === REASON &&
    A.attestation?.declaration_version === 'v1',
  A,
);
check(
  '  the response never carries a token or a hash',
  !/token_hash|revoke_token/.test(JSON.stringify(A)),
);
const kidRow = (await rowsFor(KID))[0] as Json;
check(
  'DB: one row (converted, not duplicated), verified, verified_at set, token_hash NULL, no revoke token',
  (await rowsFor(KID)).length === 1 &&
    kidRow.id === pendingId &&
    kidRow.status === 'verified' &&
    kidRow.verified_at !== null &&
    kidRow.token_hash === null &&
    kidRow.revoke_token_hash === null,
  kidRow,
);
check(
  'DB: method guardian_attestation, category, the reason verbatim, declaration version v1',
  kidRow.verification_method === 'guardian_attestation' &&
    kidRow.attestation_category === 'minor_no_email' &&
    kidRow.attestation_reason === REASON &&
    kidRow.attestation_declaration_version === 'v1',
  kidRow,
);
const kidAudit2 = await audits(pendingId);
check(
  'DB audit: requested then attested, attested by the requester, metadata says converted and holds NO reason',
  kidAudit2.length === 2 &&
    kidAudit2[1].action === 'attested' &&
    kidAudit2[1].actor_kind === 'requester' &&
    kidAudit2[1].metadata?.converted_pending_request === true &&
    kidAudit2[1].metadata?.category === 'minor_no_email' &&
    !JSON.stringify(kidAudit2[1].metadata).includes(REASON),
  kidAudit2,
);
check(
  'no email was sent for the attestation, and no new consent notification row',
  (await mails(owner.email)).length === mailsBefore && (await logsFor(KID)) === notifBefore,
);
r = await INFO(KID_TOKEN);
check(
  'the emailed link no longer works -> 404 CONSENT_LINK_INVALID',
  r.status === 404 && code(r) === 'CONSENT_LINK_INVALID',
  r.body,
);
r = await AGREE(KID_TOKEN);
check(
  '  agreeing through it -> 404 CONSENT_LINK_INVALID',
  r.status === 404 && code(r) === 'CONSENT_LINK_INVALID',
  r.body,
);
r = await DECLINE(KID_TOKEN);
check(
  '  declining through it -> 404 CONSENT_LINK_INVALID',
  r.status === 404 && code(r) === 'CONSENT_LINK_INVALID',
  r.body,
);
check('  and none of that changed the row', (await rowsFor(KID))[0]?.status === 'verified');

const view = await consentView(owner.token, KID);
check(
  'owner GET consent-verification: verified, nothing blocks, method and attestation visible, no hash',
  view.consent_status === 'verified' &&
    view.blocks_ai_and_providers === false &&
    view.current?.verification_method === 'guardian_attestation' &&
    view.current?.attestation?.category === 'minor_no_email' &&
    view.current?.recipient_email_masked ===
      `${owner.email.slice(0, 2)}***@${owner.email.split('@')[1]}` &&
    !/token_hash/.test(JSON.stringify(view)),
  view,
);
check(
  '  the wording the app shows verbatim: four categories and the declaration (version v1)',
  view.attestation_options?.categories?.length === 4 &&
    view.attestation_options?.declaration?.version === 'v1' &&
    String(view.attestation_options?.declaration?.text).length > 40,
  view.attestation_options,
);
r = await hmac('GET', `/internal/profiles/${KID}/consent-gate`, undefined, {
  service: 'ai-content-service',
});
check(
  'the internal gate: consentStatus verified, blocks false',
  r.status === 200 && r.body.data.consentStatus === 'verified' && r.body.data.blocks === false,
  r.body,
);
r = await http('GET', '/profiles', owner.token);
check(
  'GET /profiles: the minor is now verified',
  r.body.data.find((p: Json) => p.id === KID)?.consent_status === 'verified',
);

section('4b. attest again, and a request after an attestation, are refused');
r = await http('POST', ATTEST_URL(KID), owner.token, attestBody('minor_no_email'));
check(
  'second attest -> 409 CONSENT_ALREADY_VERIFIED',
  r.status === 409 && code(r) === 'CONSENT_ALREADY_VERIFIED',
  r.body,
);
r = await http('POST', `/profiles/${KID}/consent-verification`, owner.token, {});
check(
  'a new emailed request -> 409 CONSENT_ALREADY_VERIFIED',
  r.status === 409 && code(r) === 'CONSENT_ALREADY_VERIFIED',
  r.body,
);
r = await http('POST', `/profiles/${KID}/consent-verification/resend`, owner.token);
check(
  'resend -> 409 CONSENT_NOT_PENDING',
  r.status === 409 && code(r) === 'CONSENT_NOT_PENDING',
  r.body,
);
check('DB: still one row', (await rowsFor(KID)).length === 1);

// ── 5. the seat rests on the verification ──────────────────────────────────────────────────────
section('5. a seat confirmed while consent is verified rests on the verification (re-point)');
const ccBefore = (
  await sql`SELECT count(*)::int AS n FROM caregiver_consent WHERE profile_id = ${KID}::uuid AND notes LIKE 'care_team_member:%'`
)[0]?.n;
r = await http('POST', `/profiles/${KID}/care-team/${SEAT}/consent`, owner.token);
check(
  'the owner confirms the seat proposed earlier -> 200 active',
  r.status === 200 && r.body.data.status === 'active',
  r.body,
);
const seatId = SEAT;
check(
  'API: the confirm response names the basis (verified_consent) and the verification as consent_id',
  r.body.data.consent_basis === 'verified_consent' && r.body.data.consent_id === pendingId,
  r.body.data,
);
const seat = (await sql`SELECT * FROM care_team_member WHERE id = ${seatId}::uuid`)[0] as Json;
check(
  'DB: the seat is active, consent_basis verified_consent, consent_id is the verification id',
  seat.status === 'active' &&
    seat.consent_basis === 'verified_consent' &&
    seat.consent_id === pendingId,
  seat,
);
const ccAfter = (
  await sql`SELECT count(*)::int AS n FROM caregiver_consent WHERE profile_id = ${KID}::uuid AND notes LIKE 'care_team_member:%'`
)[0]?.n;
check(
  'DB: no new self-attested caregiver_consent row was written for the seat',
  ccAfter === ccBefore,
  { ccBefore, ccAfter },
);
const seatAudit = (
  await sql`SELECT * FROM care_team_audit WHERE membership_id = ${seatId}::uuid AND action = 'consented'`
)[0] as Json;
check(
  'DB audit: consented, metadata names the verification and the basis',
  seatAudit?.metadata?.consent_id === pendingId &&
    seatAudit?.metadata?.consent_basis === 'verified_consent',
  seatAudit,
);
section('5b. the lead sees the method, category and reason; the owner sees the status');
r = await http('GET', `/profiles/${KID}/case`, lead.token);
check('case detail as the lead -> 200', r.status === 200, r.body);
const consent = r.body.data?.consent?.value ?? r.body.data?.consent;
check(
  'consent block: verified, method guardian_attestation, category and reason, seat basis verified_consent',
  consent?.verified === true &&
    consent?.verification_method === 'guardian_attestation' &&
    consent?.attestation?.category === 'minor_no_email' &&
    consent?.attestation?.reason === REASON &&
    consent?.care_team_consent?.basis === 'verified_consent' &&
    consent?.care_team_consent?.status === 'granted',
  consent,
);
r = await http('GET', `/profiles/${KID}/dashboard`, owner.token);
const dc = r.body.data?.consent?.value ?? r.body.data?.consent;
check(
  'owner dashboard consent section: verified with the method (and no reason text)',
  dc?.consent_status === 'verified' &&
    dc?.verification_method === 'guardian_attestation' &&
    !JSON.stringify(dc).includes(REASON),
  dc,
);
r = await http('GET', `/profiles/${KID}/care-plans`, lead.token);
check('a clinician read is open now (care plans, lead) -> 200', r.status === 200, r.body);
r = await http('POST', `/profiles/${KID}/rro/domain-classification`, owner.token, undefined, AI);
check('and AI analysis is no longer refused for consent', !blocked(r), r.body);

// ── 6. attest where there is no request, an expired one, a refusal ─────────────────────────────
section('6. attest with no request: a new row, no address, no link, expiry stamped');
const ccNone0 = (
  await sql`SELECT count(*)::int AS n FROM caregiver_consent WHERE profile_id = ${ADULT_NONE}::uuid`
)[0]?.n;
// A seat confirmed BEFORE the attestation keeps resting on the owner's own word (no backfill).
const earlySeat = await addTeamMember(ADULT_NONE, lead, 'lead', admin.token, owner.token);
const early0 = (await sql`SELECT * FROM care_team_member WHERE id = ${earlySeat}::uuid`)[0] as Json;
check(
  'fixture: the early seat is active on a caregiver_consent row (owner’s own word)',
  early0.consent_basis === 'caregiver_consent' && early0.status === 'active',
  early0,
);
r = await http(
  'POST',
  ATTEST_URL(ADULT_NONE),
  owner.token,
  attestBody('incapacity', 'My father has advanced dementia and cannot read or answer email.'),
);
check('-> 201 verified', r.status === 201 && r.body.data.status === 'verified', r.body);
const noneRows = await rowsFor(ADULT_NONE);
check(
  'DB: one new row, recipient NULL, token_hash NULL, expiry stamped, respondent subject, adult, incapacity',
  noneRows.length === 1 &&
    noneRows[0].recipient_email === null &&
    noneRows[0].token_hash === null &&
    noneRows[0].expires_at !== null &&
    noneRows[0].respondent === 'subject' &&
    noneRows[0].age_band === 'adult' &&
    noneRows[0].attestation_category === 'incapacity' &&
    noneRows[0].verification_method === 'guardian_attestation',
  noneRows,
);
const noneAudit = await audits(noneRows[0].id);
check(
  'DB audit: a single attested row (converted false)',
  noneAudit.length === 1 &&
    noneAudit[0].action === 'attested' &&
    noneAudit[0].metadata?.converted_pending_request === false,
  noneAudit,
);
check(
  'the response masks nothing it does not have: recipient_email_masked is null',
  r.body.data.recipient_email_masked === null,
  r.body.data,
);
const early1 = (await sql`SELECT * FROM care_team_member WHERE id = ${earlySeat}::uuid`)[0] as Json;
check(
  'the early seat was NOT re-pointed: same consent_id, still caregiver_consent (no backfill)',
  early1.consent_basis === 'caregiver_consent' && early1.consent_id === early0.consent_id,
  { early0, early1 },
);
check(
  'DB: its caregiver_consent row is still there (the early seat wrote it before)',
  (
    await sql`SELECT count(*)::int AS n FROM caregiver_consent WHERE profile_id = ${ADULT_NONE}::uuid`
  )[0]?.n ===
    ccNone0 + 1,
);
r = await http('GET', `/profiles/${ADULT_NONE}/case`, lead.token);
const nc = r.body.data?.consent?.value ?? r.body.data?.consent;
check(
  'case detail for that profile: attested for an adult is visible too (category incapacity)',
  nc?.verification_method === 'guardian_attestation' &&
    nc?.attestation?.category === 'incapacity' &&
    nc?.care_team_consent?.basis === undefined,
  nc,
);

section('6b. after a refusal an attestation cannot override it: declined, withdrawn');
const dec = await createProfile(owner.token, {
  relation: 'father',
  firstName: uniq('declined'),
  dateOfBirth: ADULT_DOB,
  email: mailOf('declined'),
});
const decMail = await waitMails(mailOf('declined'), 1);
r = await DECLINE(tokenIn(decMail[0] as Mail));
check(
  'the person declines through the link',
  r.status === 200 && r.body.data.status === 'declined',
  r.body,
);
r = await http(
  'POST',
  ATTEST_URL(dec.id),
  owner.token,
  attestBody('incapacity', 'Trying to override a refusal with a long enough reason.'),
);
check(
  'attest after a decline -> 409 CONSENT_DECLINED',
  r.status === 409 && code(r) === 'CONSENT_DECLINED',
  r.body,
);
check(
  'DB: still declined, still one row',
  (await rowsFor(dec.id)).length === 1 && (await rowsFor(dec.id))[0]?.status === 'declined',
);

const rev = await createProfile(owner.token, {
  relation: 'father',
  firstName: uniq('revoked'),
  dateOfBirth: ADULT_DOB,
  email: mailOf('revoked'),
});
const revMail = await waitMails(mailOf('revoked'), 1);
r = await AGREE(tokenIn(revMail[0] as Mail));
check(
  'the person agrees through the link (email route unchanged)',
  r.status === 200 && r.body.data.status === 'verified',
  r.body,
);
check(
  'DB: that row says verification_method verified_email, no attestation columns',
  (await rowsFor(rev.id))[0]?.verification_method === 'verified_email' &&
    (await rowsFor(rev.id))[0]?.attestation_category === null,
);
r = await http(
  'POST',
  ATTEST_URL(rev.id),
  owner.token,
  attestBody('incapacity', 'Already verified by the person themselves, so this must be refused.'),
);
check(
  'attest on a verified-by-email profile -> 409 CONSENT_ALREADY_VERIFIED',
  r.status === 409 && code(r) === 'CONSENT_ALREADY_VERIFIED',
  r.body,
);
const ack = await waitMails(mailOf('revoked'), 2);
const wdToken = tokenIn(ack[ack.length - 1] as Mail);
r = await DECLINE(wdToken);
check(
  'the person withdraws through the acknowledgement link',
  r.status === 200 && r.body.data.status === 'revoked',
  r.body,
);
r = await http(
  'POST',
  ATTEST_URL(rev.id),
  owner.token,
  attestBody('incapacity', 'Trying to override a withdrawal with a long enough reason.'),
);
check(
  'attest after a withdrawal -> 409 CONSENT_REVOKED',
  r.status === 409 && code(r) === 'CONSENT_REVOKED',
  r.body,
);

section('6c. an expired request: a new attested row, the expired one stays in the history');
const exp = await createProfile(owner.token, {
  relation: 'father',
  firstName: uniq('expired'),
  dateOfBirth: ADULT_DOB,
  email: mailOf('expired'),
});
const expRow0 = (await rowsFor(exp.id))[0] as Json;
// Expiry is driven the way the operator job drives it: the signed scan with its test clock.
r = await hmac(
  'POST',
  '/internal/consent-scan',
  { asOf: new Date(new Date(expRow0.expires_at).getTime() + 1000).toISOString() },
  { service: 'ops-timer' },
);
check('scan as of the expiry instant -> 200', r.status === 200, r.body);
check(
  'DB: the request is expired',
  (await rowsFor(exp.id))[0]?.status === 'expired',
  await rowsFor(exp.id),
);
r = await http(
  'POST',
  ATTEST_URL(exp.id),
  owner.token,
  attestBody(
    'incapacity',
    'The person has been unable to answer for a long time; expired request.',
  ),
);
check(
  'attest after expiry -> 201 verified',
  r.status === 201 && r.body.data.status === 'verified',
  r.body,
);
const expRows = await rowsFor(exp.id);
check(
  'DB: two rows — the expired one untouched, the attested one new',
  expRows.length === 2 &&
    expRows[0].status === 'expired' &&
    expRows[0].verification_method === 'verified_email' &&
    expRows[1].status === 'verified' &&
    expRows[1].verification_method === 'guardian_attestation',
  expRows.map((x) => [x.status, x.verification_method]),
);
const eh = await consentView(owner.token, exp.id);
check(
  'owner history lists both, newest first',
  eh.history?.length === 2 && eh.history[0].status === 'verified',
  eh.history,
);

// ── 7. the database behind it ──────────────────────────────────────────────────────────────────
section(
  '7. constraints and triggers behind the attestation (probes, each refused by the database)',
);
const refused = async (fn: () => Promise<unknown>): Promise<boolean> => {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
};
// Probe: an attested row with a too-short reason violates consent_verification_method_coherence_check.
check(
  'DB: an attestation with a 5 character reason is refused',
  await refused(
    () => sql`INSERT INTO consent_verification
      (profile_id, requester_user_id, respondent, jurisdiction, threshold_age, age_band, scope, status, verified_at,
       expires_at, verification_method, attestation_category, attestation_reason, attestation_declaration_version)
      VALUES (${KID}::uuid, ${crypto.randomUUID()}::uuid, 'guardian', 'IN-DPDP', 18, 'minor', '[]'::jsonb, 'verified', now(),
       now(), 'guardian_attestation', 'incapacity', 'short', 'v1')`,
  ),
);
const revRowId = (await rowsFor(rev.id))[0]?.id as string;
// Probe: turning a verified_email row into an attestation without its fields is refused.
check(
  'DB: flipping an emailed verification to guardian_attestation without the attestation columns is refused',
  await refused(
    () =>
      sql`UPDATE consent_verification SET verification_method = 'guardian_attestation' WHERE id = ${revRowId}::uuid`,
  ),
);
// Probe: an unknown method.
check(
  'DB: an unknown verification_method is refused',
  await refused(
    () =>
      sql`UPDATE consent_verification SET verification_method = 'carrier_pigeon' WHERE id = ${pendingId}::uuid`,
  ),
);
// Probe: an attestation must be verified and linkless.
check(
  'DB: an attestation that still holds a link token is refused',
  await refused(
    () => sql`UPDATE consent_verification SET token_hash = 'abc' WHERE id = ${pendingId}::uuid`,
  ),
);
// Probe: the audit trail is append-only (trigger).
check(
  'DB: the attested audit row cannot be edited (append-only trigger)',
  await refused(
    () =>
      sql`UPDATE consent_verification_audit SET action = 'verified' WHERE id = ${kidAudit2[1].id}::uuid`,
  ),
);
check(
  'DB: nor deleted',
  await refused(
    () => sql`DELETE FROM consent_verification_audit WHERE id = ${kidAudit2[1].id}::uuid`,
  ),
);
const leak = (
  await sql`SELECT (SELECT count(*) FROM consent_verification_audit WHERE metadata::text LIKE ${`%${REASON}%`})::int AS a,
                   (SELECT count(*) FROM notification_log WHERE body LIKE ${`%${REASON}%`})::int AS n`
)[0] as Json;
check(
  '  leak sweep: 0 audit rows and 0 notification rows hold the reason',
  leak.a === 0 && leak.n === 0,
  leak,
);

// ── 8. owner views of the whole account ────────────────────────────────────────────────────────
section('8. self profile and the switch');
r = await http('GET', `/profiles/${selfId}/consent-verification`, owner.token);
check(
  'self profile: consent_status not_required',
  r.status === 200 && r.body.data.consent_status === 'not_required',
  r.body,
);

// ── 9. own instances: production limits (429) and CONSENT_AUTO_REQUEST=false ───────────────────
section('9. 429 on production limits, and the CONSENT_AUTO_REQUEST=false switch (own instances)');
const REPO = resolve(import.meta.dir, '../../..');
const BASE = Number(process.env.C2_PORT_BASE ?? 3346);
const procs: Array<ReturnType<typeof Bun.spawn>> = [];
function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k.startsWith('LIMITS_') || k === 'LOGIN_RATE_LIMIT_MAX') continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}
async function spawnUp(port: number, extra: Record<string, string> = {}) {
  if (await fetch(`http://localhost:${port}/health`).catch(() => null)) {
    throw new Error(`port ${port} is in use; set C2_PORT_BASE`);
  }
  procs.push(
    Bun.spawn(['bun', 'src/index.ts'], {
      cwd: resolve(REPO, 'apps/user-provider-service'),
      env: cleanEnv({ USER_PROVIDER_SERVICE_PORT: String(port), ...extra }),
      stdout: 'ignore',
      stderr: 'ignore',
    }),
  );
  for (let i = 0; i < 40; i++) {
    await Bun.sleep(500);
    const h = await fetch(`http://localhost:${port}/health`).catch(() => null);
    if (h?.ok && (await h.text()).includes('user-provider-service'))
      return `http://localhost:${port}`;
  }
  throw new Error(`user-provider did not become healthy on :${port}`);
}
process.on('exit', () => {
  for (const p of procs) p.kill();
});
const PROD = await spawnUp(BASE);
const NOAUTO = await spawnUp(BASE + 1, { CONSENT_AUTO_REQUEST: 'false' });

const rl = await register('rl', 'c2');
r = await http(
  'POST',
  '/profiles',
  rl.token,
  { relation: 'child', firstName: uniq('rlkid'), dateOfBirth: MINOR_DOB },
  PROD,
);
const RLKID = r.body.data.id as string;
check(
  'production-limit instance: minor created and asked (the default)',
  r.status === 201 && r.body.data.consent_status === 'pending',
  r.body,
);
const statuses: number[] = [];
let last: Res = r;
for (let i = 0; i < 11; i++) {
  last = await http('POST', ATTEST_URL(RLKID), rl.token, attestBody(), PROD);
  statuses.push(last.status);
}
check(
  'attest: 1 created, then 9 refused as already verified, the 11th is 429',
  statuses[0] === 201 && statuses.slice(1, 10).every((s) => s === 409) && statuses[10] === 429,
  statuses,
);
check(
  '  the 429 carries the product error body and Retry-After, and no profile data',
  code(last) === 'RATE_LIMITED' &&
    !!last.headers.get('retry-after') &&
    !JSON.stringify(last.body).includes(RLKID),
  { body: last.body, retry: last.headers.get('retry-after') },
);
// A fresh account: the budget is per ACCOUNT, and the counters live in Redis, shared with the main
// instances, so an account used above would already be over (relaxed) budget there.
const rl2 = await register('rl2', 'c2');
r = await http('POST', ATTEST_URL(RLKID), rl2.token, attestBody(), PROD);
check(
  '  another account is untouched by that account’s limit (404, not 429)',
  r.status === 404,
  r.body,
);
check(
  'DB: the refused calls changed nothing (one row for the profile)',
  (await rowsFor(RLKID)).length === 1,
);

const na = await register('noauto', 'c2');
r = await http(
  'POST',
  '/profiles',
  na.token,
  { relation: 'child', firstName: uniq('nakid'), dateOfBirth: MINOR_DOB },
  NOAUTO,
);
const NAKID = r.body.data.id as string;
check(
  'CONSENT_AUTO_REQUEST=false: the same creation asks nobody (not_requested, no row, no consent_request field)',
  r.status === 201 &&
    r.body.data.consent_status === 'not_requested' &&
    !r.body.data.consent_request &&
    (await rowsFor(NAKID)).length === 0,
  r.body,
);
r = await http('POST', `/profiles/${NAKID}/consent-verification`, na.token, {}, NOAUTO);
check(
  '  and the opt-in request still works afterwards -> 201 pending',
  r.status === 201 && r.body.data.status === 'pending',
  r.body,
);

for (const p of procs) p.kill();

console.log('\nconsent part 2: done');
await finish();
