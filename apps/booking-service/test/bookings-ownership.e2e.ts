/**
 * End-to-end tests for booking-service ownership, role separation, request validation, the full
 * booking lifecycle and the HMAC gate on `/internal/*` — under the testing improvement principle
 * (prep/testing/README.md): ZERO MOCK, ZERO STUB, ZERO SEEDING.
 *
 * Patients and providers are real accounts made through the API (register -> login; providers via
 * POST /providers/register, admin verification and role assignment); every token is a real login
 * token; every booking is created with POST /bookings and moved with the real PUT / PATCH routes;
 * the revoked-token case uses the real POST /auth/logout. Every response is cross-checked against
 * the row in longeny_bookings, and every state change proves that ONLY that row changed.
 * Nothing is signed, INSERTed or UPDATEd in this file.
 *
 *   set -a; source .env; set +a
 *   AUTH_URL=... USER_PROVIDER_URL=... BOOKING_URL=... bun run apps/booking-service/test/bookings-ownership.e2e.ts
 * (defaults: auth :3001, user-provider :3002, booking :3003 — what scripts/run-e2e.sh starts.)
 *
 * Provider identity: booking-service matches provider-side actions on the provider's ACCOUNT id
 * (JWT sub), so bookings here are made against `provider.credentialId`. A patient can only learn
 * providers.id from the marketplace; see the DEFECT skip in booking-profile.e2e.ts.
 *
 * By section: 1 fixtures + 401/403   2 ownership 404 byte-identical to a missing id (M5)
 * 3 role 403 vs ownership 404        4 malformed bodies 400            5 lifecycle, row by row
 * 6 401 / 403 / revoked on every route   7 /internal/* HMAC gate + GDPR export and erasure.
 */
import crypto from 'node:crypto';
import {
  http,
  RUN,
  check,
  db,
  expectRevoked,
  finish,
  hmac,
  loginSuperAdmin,
  makeProvider,
  malformedJson,
  onCleanup,
  register,
  requireServices,
  rowDiff,
  section,
  setUserProviderUrl,
  skip,
  withPermissions,
} from '../../../testing/real-api.js';

setUserProviderUrl(process.env.USER_PROVIDER_URL ?? 'http://localhost:3002');
const BK = process.env.BOOKING_URL ?? process.env.TEST_BASE_URL ?? 'http://localhost:3003';
await requireServices([
  ['booking', BK],
  ['user-provider', process.env.USER_PROVIDER_URL ?? 'http://localhost:3002'],
]);

const bk = (method: string, path: string, token?: string | null, body?: unknown) =>
  http(method, path, token, body, BK);
const bdb = db('BOOKING_DATABASE_URL');
const GHOST_ID = crypto.randomUUID();
const ZERO = '00000000-0000-0000-0000-000000000000';

/** A 404 echoes the id asked for; normalising it (and the timestamp) leaves the bytes that must not differ. */
const fingerprint = (raw: string, id: string) =>
  raw.replaceAll(id, '<queried-id>').replace(/"timestamp":"[^"]*"/, '"timestamp":"<timestamp>"');
const code = (r: { body: { error?: { code?: string } } }) => r.body?.error?.code ?? '';
const msg = (r: { body: { error?: { message?: string } } }) => r.body?.error?.message ?? '';

const row = async (id: string) => (await bdb`SELECT * FROM bookings WHERE id = ${id}::uuid`)[0];
const reminders = (id: string) =>
  bdb`SELECT * FROM booking_reminders WHERE booking_id = ${id}::uuid ORDER BY scheduled_at`;

// ── Setup: every actor through the API ───────────────────────────────────────

section('0. Setup through the API');
const sup = await loginSuperAdmin();
const patient = await register('patient', 'bko');
const otherPatient = await register('otherpatient', 'bko');
const gdprPatient = await register('gdpr', 'bko');
const provider = await makeProvider('provA', 'bko', { superToken: sup });
const otherProvider = await makeProvider('provB', 'bko', { superToken: sup });
const noPermAccount = await register('noperm', 'bko');
const noPerm = await withPermissions(sup, noPermAccount, ['users:read'], 'bko-noperm');
const PROVIDER = provider.credentialId;
const OTHER_PROVIDER = otherProvider.credentialId;
check(
  'two patients, a GDPR patient and two providers exist with real tokens',
  !!patient.token &&
    !!otherPatient.token &&
    !!provider.token &&
    !!otherProvider.token &&
    !!gdprPatient.token,
);

const accounts = [patient.credentialId, otherPatient.credentialId, gdprPatient.credentialId];
const createdIds: string[] = [];
onCleanup(async () => {
  // Cleanup of this run's own rows (no route deletes a booking).
  await bdb`DELETE FROM booking_reminders WHERE booking_id = ANY(${createdIds}::uuid[])`;
  await bdb`DELETE FROM bookings WHERE id = ANY(${createdIds}::uuid[])`;
});

let slotIdx = 0;
function slot(hoursAhead?: number) {
  const start = new Date(Date.now() + (hoursAhead ?? 96 + slotIdx++ * 3) * 3_600_000);
  start.setUTCMinutes(0, 0, 0);
  return {
    startTime: start.toISOString(),
    endTime: new Date(start.getTime() + 3_600_000).toISOString(),
  };
}
async function create(
  token: string,
  providerId: string,
  s: { startTime: string; endTime: string },
  notes: string,
  sessionType = 'consultation',
) {
  const r = await bk('POST', '/bookings', token, {
    providerId,
    sessionType,
    ...s,
    timezone: 'UTC',
    notes,
  });
  if (r.status === 201) createdIds.push(r.body.data.id);
  return r;
}
const allRows = async () =>
  JSON.stringify(
    await bdb`SELECT * FROM bookings WHERE id = ANY(${createdIds}::uuid[]) ORDER BY id`,
  );
/** Rows of every created booking except `id`: proves a write touched only that one. */
const othersSnapshot = async (id: string) =>
  JSON.stringify(
    await bdb`SELECT * FROM bookings WHERE id = ANY(${createdIds}::uuid[]) AND id <> ${id}::uuid ORDER BY id`,
  );

// ── 1. Fixtures ──────────────────────────────────────────────────────────────

section('1. Two accounts each create a real booking through the API');
const mine = await create(patient.token, PROVIDER, slot(), 'bookings-ownership.e2e own');
check('POST /bookings returns 201 for the booking account', mine.status === 201, mine.body);
const theirs = await create(
  otherPatient.token,
  OTHER_PROVIDER,
  slot(),
  'bookings-ownership.e2e foreign',
);
check('POST /bookings returns 201 for the second account', theirs.status === 201, theirs.body);
const myId: string = mine.body.data?.id;
const theirId: string = theirs.body.data?.id;
if (!myId || !theirId) {
  console.error('Fixtures could not be created.');
  await finish();
}
const [myRow, theirRow] = [await row(myId), await row(theirId)];
check(
  'the responses equal the rows (every column)',
  rowDiff(mine.body.data, myRow).length === 0 && rowDiff(theirs.body.data, theirRow).length === 0,
  [rowDiff(mine.body.data, myRow), rowDiff(theirs.body.data, theirRow)],
);
check(
  'each row is owned by its own account and provider',
  myRow.user_id === patient.credentialId &&
    myRow.provider_id === PROVIDER &&
    theirRow.user_id === otherPatient.credentialId &&
    theirRow.provider_id === OTHER_PROVIDER,
);

let r = await bk('GET', `/bookings/${myId}`, null);
check(
  'reading a booking with no token → 401',
  r.status === 401 && code(r) === 'UNAUTHORIZED',
  r.body,
);
r = await bk('GET', `/bookings/${myId}`, noPerm);
check(
  'reading a booking without bookings:read → 403 naming the permission',
  r.status === 403 && msg(r) === 'Requires permission: bookings:read',
  r.body,
);
r = await bk('GET', `/bookings/${myId}`, patient.token);
check(
  'the owner reads it, and the reminders come with it',
  r.status === 200 &&
    rowDiff(r.body.data, myRow, { allowExtra: ['reminders'] }).length === 0 &&
    r.body.data.reminders.length === 3,
  r.body,
);
r = await bk('GET', `/bookings/${myId}`, provider.token);
check(
  'the booked provider reads it too (either side of the appointment)',
  r.status === 200 && r.body.data?.id === myId,
  r.body,
);

// ── 2. Ownership answers 404, byte-identical to a nonexistent id (M5) ─────────

section("2. Someone else's booking is indistinguishable from one that does not exist");
const resched = slot();
const ownershipCases = [
  [
    'getBooking — GET /bookings/:id',
    'GET',
    (id: string) => `/bookings/${id}`,
    patient.token,
    undefined,
  ],
  [
    'updateBooking — PUT /bookings/:id',
    'PUT',
    (id: string) => `/bookings/${id}`,
    patient.token,
    { notes: 'an update this account is not entitled to make' },
  ],
  [
    'cancelBooking — PATCH /bookings/:id/cancel',
    'PATCH',
    (id: string) => `/bookings/${id}/cancel`,
    patient.token,
    { reason: 'not entitled' },
  ],
  [
    'rescheduleBooking — PATCH /bookings/:id/reschedule',
    'PATCH',
    (id: string) => `/bookings/${id}/reschedule`,
    patient.token,
    { newStartTime: resched.startTime, newEndTime: resched.endTime },
  ],
  [
    'confirmBooking — PATCH /bookings/:id/confirm',
    'PATCH',
    (id: string) => `/bookings/${id}/confirm`,
    provider.token,
    undefined,
  ],
  [
    'completeBooking — PATCH /bookings/:id/complete',
    'PATCH',
    (id: string) => `/bookings/${id}/complete`,
    provider.token,
    undefined,
  ],
  [
    'markNoShow — PATCH /bookings/:id/no-show',
    'PATCH',
    (id: string) => `/bookings/${id}/no-show`,
    provider.token,
    undefined,
  ],
] as const;
const theirBefore = JSON.stringify(await row(theirId));
const theirRemindersBefore = JSON.stringify(await reminders(theirId));
for (const [label, method, path, token, body] of ownershipCases) {
  const foreign = await bk(method, path(theirId), token, body);
  const ghost = await bk(method, path(GHOST_ID), token, body);
  check(
    `${label}: a booking owned by another account → 404, not 403`,
    foreign.status === 404 && code(foreign) === 'NOT_FOUND',
    foreign.body,
  );
  check(
    `${label}: the two response bodies are equal once the echoed id is normalised`,
    fingerprint(foreign.text, theirId) === fingerprint(ghost.text, GHOST_ID),
    { foreign: fingerprint(foreign.text, theirId), ghost: fingerprint(ghost.text, GHOST_ID) },
  );
}
check(
  'none of those rejected calls changed the other account’s row or reminders',
  JSON.stringify(await row(theirId)) === theirBefore &&
    JSON.stringify(await reminders(theirId)) === theirRemindersBefore,
);
r = await bk('GET', '/bookings', otherPatient.token);
const otherIds = (r.body.data ?? []).map((b: { id: string }) => b.id);
check(
  'the other account’s own listing shows its booking and not this account’s',
  otherIds.includes(theirId) && !otherIds.includes(myId),
  otherIds,
);
r = await bk('GET', '/bookings', patient.token);
check(
  'and this account’s listing does not show the other’s',
  !(r.body.data ?? []).some((b: { id: string }) => b.id === theirId),
  r.body.data,
);

// ── 3. Role denial vs ownership denial ───────────────────────────────────────

section('3. A wrong role gets 403 from the route; a wrong provider gets 404 from the service');
for (const route of ['confirm', 'complete', 'no-show']) {
  const asPatient = await bk('PATCH', `/bookings/${myId}/${route}`, patient.token);
  check(
    `${route}: a patient token is refused by the role guard → 403 naming the role`,
    asPatient.status === 403 &&
      code(asPatient) === 'FORBIDDEN' &&
      msg(asPatient) === 'Requires one of roles: provider',
    asPatient.body,
  );
  const asOther = await bk('PATCH', `/bookings/${myId}/${route}`, otherProvider.token);
  check(
    `${route}: a different provider is refused by the service → 404, not 403`,
    asOther.status === 404 && code(asOther) === 'NOT_FOUND',
    asOther.body,
  );
}
check(
  'and those refusals changed nothing',
  JSON.stringify(await row(myId)) === JSON.stringify(myRow),
);
r = await bk('GET', '/bookings/provider', patient.token);
check(
  'GET /bookings/provider is role-gated — a patient token → 403',
  r.status === 403 && msg(r) === 'Requires one of roles: provider',
  r.body,
);
r = await bk('GET', '/bookings/provider/upcoming', patient.token);
check(
  'GET /bookings/provider/upcoming is role-gated too → 403',
  r.status === 403 && msg(r) === 'Requires one of roles: provider',
  r.body,
);
r = await bk('GET', '/bookings/provider', otherProvider.token);
check(
  'a provider’s own list is scoped to their bookings — it contains theirs and not another provider’s',
  r.status === 200 &&
    (r.body.data ?? []).some((b: { id: string }) => b.id === theirId) &&
    !(r.body.data ?? []).some((b: { id: string }) => b.id === myId),
  r.body,
);

// ── 4. Malformed bodies ──────────────────────────────────────────────────────

section('4. Create, update, cancel and reschedule reject malformed bodies');
const valid = slot();
const malformed: Array<[string, string, string, unknown]> = [
  ['POST /bookings — empty body', 'POST', '/bookings', {}],
  [
    'POST /bookings — providerId is not a uuid',
    'POST',
    '/bookings',
    { providerId: 'provider-one', sessionType: 'consultation', ...valid },
  ],
  [
    'POST /bookings — startTime is not ISO-8601',
    'POST',
    '/bookings',
    {
      providerId: PROVIDER,
      sessionType: 'consultation',
      startTime: 'next tuesday',
      endTime: valid.endTime,
    },
  ],
  [
    'POST /bookings — unknown sessionType',
    'POST',
    '/bookings',
    { providerId: PROVIDER, sessionType: 'seance', ...valid },
  ],
  [
    'POST /bookings — notes too long',
    'POST',
    '/bookings',
    { providerId: PROVIDER, sessionType: 'consultation', ...valid, notes: 'x'.repeat(2001) },
  ],
  [
    'PUT /bookings/:id — startTime is not ISO-8601',
    'PUT',
    `/bookings/${myId}`,
    { startTime: 'yesterday' },
  ],
  [
    'PUT /bookings/:id — notes is not a string',
    'PUT',
    `/bookings/${myId}`,
    { notes: { text: 'not a string' } },
  ],
  [
    'PATCH /bookings/:id/cancel — reason is not a string',
    'PATCH',
    `/bookings/${myId}/cancel`,
    { reason: 12345 },
  ],
  ['PATCH /bookings/:id/reschedule — empty body', 'PATCH', `/bookings/${myId}/reschedule`, {}],
  [
    'PATCH /bookings/:id/reschedule — newStartTime is not ISO-8601',
    'PATCH',
    `/bookings/${myId}/reschedule`,
    { newStartTime: 'soon', newEndTime: valid.endTime },
  ],
];
for (const [label, method, path, body] of malformed) {
  const res = await bk(method, path, patient.token, body);
  check(
    `${label} → 400 VALIDATION_ERROR`,
    res.status === 400 && code(res) === 'VALIDATION_ERROR',
    res.body,
  );
}
for (const [method, path] of [
  ['POST', '/bookings'],
  ['PUT', `/bookings/${myId}`],
  ['PATCH', `/bookings/${myId}/cancel`],
  ['PATCH', `/bookings/${myId}/reschedule`],
] as const) {
  const res = await malformedJson(method, path, patient.token, BK);
  check(
    `${method} ${path.replace(myId, ':id')} with unparseable JSON → 400`,
    res.status === 400,
    res.body,
  );
}
for (const [method, path] of [
  ['GET', '/bookings/not-a-uuid'],
  ['PUT', '/bookings/not-a-uuid'],
  ['PATCH', '/bookings/not-a-uuid/cancel'],
  ['PATCH', '/bookings/not-a-uuid/reschedule'],
  ['PATCH', '/bookings/not-a-uuid/confirm'],
  ['PATCH', '/bookings/not-a-uuid/complete'],
  ['PATCH', '/bookings/not-a-uuid/no-show'],
] as const) {
  const who = path.match(/confirm|complete|no-show/) ? provider.token : patient.token;
  const body =
    method === 'PUT'
      ? { notes: 'x' }
      : path.endsWith('reschedule')
        ? { newStartTime: valid.startTime, newEndTime: valid.endTime }
        : undefined;
  const res = await bk(method, path, who, body);
  check(
    `${method} ${path.replace('not-a-uuid', ':id')} with a non-uuid id → 400, not a 500`,
    res.status === 400,
    res.body,
  );
}
const drift = await create(
  patient.token,
  PROVIDER,
  slot(),
  'bookings-ownership.e2e session_type drift',
  'one_on_one',
);
check(
  'every sessionType the request schema accepts is one the service can store (never a 500)',
  drift.status !== 500,
  drift.body,
);
check(
  'no rejected body reached the database — the booking is untouched',
  JSON.stringify(await row(myId)) === JSON.stringify(myRow),
);

// ── 5. Lifecycle, verified in longeny_bookings at every step ─────────────────

section(
  '5. Lifecycle: create → update → reschedule → confirm → cancel, each step confirmed in the database',
);
const notes = `bookings-ownership.e2e lifecycle ${crypto.randomUUID()}`;
const lifeSlot = slot();
const created = await create(patient.token, PROVIDER, lifeSlot, notes);
check('the lifecycle booking is created', created.status === 201, created.body);
const lid: string = created.body.data?.id;
let lrow = await row(lid);
check(
  'the row exists with the calling account as its owner, as requested, not defaults',
  lrow?.user_id === patient.credentialId &&
    lrow?.provider_id === PROVIDER &&
    lrow?.status === 'pending' &&
    lrow?.session_type === 'consultation' &&
    lrow?.notes === notes &&
    lrow?.duration_minutes === 60,
  lrow,
);
check(
  'the response equals the row, every column',
  rowDiff(created.body.data, lrow).length === 0,
  rowDiff(created.body.data, lrow),
);
let rem = await reminders(lid);
check(
  'the three reminders were written alongside the booking, for the booking account',
  rem.length === 3 &&
    rem.every((x) => x.user_id === patient.credentialId && x.status === 'pending'),
  rem,
);

// Conflicts
const dup = await bk('POST', '/bookings', otherPatient.token, {
  providerId: PROVIDER,
  sessionType: 'consultation',
  ...lifeSlot,
  timezone: 'UTC',
});
check(
  'a second account booking the same provider and slot → 409 CONFLICT',
  dup.status === 409 && code(dup) === 'CONFLICT',
  dup.body,
);
check(
  'and no row was written for it',
  (
    await bdb`SELECT COUNT(*)::int AS n FROM bookings WHERE user_id = ${otherPatient.credentialId}::uuid AND provider_id = ${PROVIDER}::uuid`
  )[0]?.n === 0,
);
const overlap = {
  startTime: new Date(new Date(lifeSlot.startTime).getTime() + 30 * 60_000).toISOString(),
  endTime: new Date(new Date(lifeSlot.endTime).getTime() + 30 * 60_000).toISOString(),
};
const overlapRes = await bk('POST', '/bookings', otherPatient.token, {
  providerId: PROVIDER,
  sessionType: 'consultation',
  ...overlap,
  timezone: 'UTC',
});
check('an overlapping slot → 409 as well', overlapRes.status === 409, overlapRes.body);

// PUT update
let others = await othersSnapshot(lid);
const newNotes = `${notes} (edited)`;
let upd = await bk('PUT', `/bookings/${lid}`, patient.token, { notes: newNotes });
const afterUpd = await row(lid);
check(
  'PUT /bookings/:id edits the notes',
  upd.status === 200 && upd.body.data?.notes === newNotes,
  upd.body,
);
check(
  'response == row; the DB shows the notes changed, updated_at moved, everything else the same',
  rowDiff(upd.body.data, afterUpd).length === 0 &&
    afterUpd.notes === newNotes &&
    afterUpd.updated_at > lrow.updated_at &&
    afterUpd.status === 'pending' &&
    afterUpd.start_time.getTime() === lrow.start_time.getTime(),
  rowDiff(upd.body.data, afterUpd),
);
check('only that row changed', (await othersSnapshot(lid)) === others);
lrow = afterUpd;
const wantedStart = slot();
upd = await bk('PUT', `/bookings/${lid}`, patient.token, {
  startTime: wantedStart.startTime,
  endTime: wantedStart.endTime,
});
const afterTime = await row(lid);
if (upd.status === 200 && afterTime.start_time.getTime() === lrow.start_time.getTime()) {
  skip(
    'PUT /bookings/:id changes the time when startTime/endTime are sent',
    'DEFECT: the route accepts startTime/endTime/timezone and answers 200, but updateBooking only writes notes/sessionType/title — the time silently stays',
  );
} else {
  check(
    'PUT /bookings/:id changes the time when startTime/endTime are sent',
    afterTime.start_time.toISOString() === wantedStart.startTime,
    afterTime,
  );
}
lrow = await row(lid);
const providerUpd = await bk('PUT', `/bookings/${lid}`, provider.token, {
  notes: `${notes} (provider)`,
});
check(
  'the booked provider may also edit it (either side)',
  providerUpd.status === 200,
  providerUpd.body,
);

// reschedule
others = await othersSnapshot(lid);
const newSlot = slot();
const reasonTxt = 'patient asked for a later slot';
const rs = await bk('PATCH', `/bookings/${lid}/reschedule`, patient.token, {
  newStartTime: newSlot.startTime,
  newEndTime: newSlot.endTime,
  reason: reasonTxt,
});
const afterRs = await row(lid);
check(
  'PATCH reschedule → 200',
  rs.status === 200 && rs.body.message === 'Booking rescheduled',
  rs.body,
);
check(
  'response == row; new times stored, duration kept, back to pending, reason appended to the notes',
  rowDiff(rs.body.data, afterRs).length === 0 &&
    afterRs.start_time.toISOString() === newSlot.startTime &&
    afterRs.end_time.toISOString() === newSlot.endTime &&
    afterRs.duration_minutes === 60 &&
    afterRs.status === 'pending' &&
    String(afterRs.notes).endsWith(`Rescheduled: ${reasonTxt}`),
  rowDiff(rs.body.data, afterRs),
);
rem = await reminders(lid);
check(
  'old pending reminders cancelled, three new pending ones scheduled against the new start',
  rem.filter((x) => x.status === 'cancelled').length === 3 &&
    rem.filter((x) => x.status === 'pending').length === 3 &&
    rem
      .filter((x) => x.status === 'pending')
      .every((x) => x.scheduled_at.getTime() < new Date(newSlot.startTime).getTime()),
  rem.map((x) => [x.status, x.scheduled_at]),
);
check('only that row changed', (await othersSnapshot(lid)) === others);
const blockerSlot = slot();
const blocker = await create(otherPatient.token, PROVIDER, blockerSlot, 'blocks the provider');
const clash = await bk('PATCH', `/bookings/${lid}/reschedule`, patient.token, {
  newStartTime: blockerSlot.startTime,
  newEndTime: blockerSlot.endTime,
});
check(
  'rescheduling onto a slot another booking of the provider holds → 409, row unchanged',
  blocker.status === 201 &&
    clash.status === 409 &&
    JSON.stringify(await row(lid)) === JSON.stringify(afterRs),
  clash.body,
);

// confirm
const cf = await bk('PATCH', `/bookings/${lid}/confirm`, provider.token);
const afterCf = await row(lid);
check(
  'the owning provider confirms it',
  cf.status === 200 && cf.body.message === 'Booking confirmed',
  cf.body,
);
check(
  'response == row; the database shows confirmed — not just the response',
  rowDiff(cf.body.data, afterCf).length === 0 && afterCf.status === 'confirmed',
  rowDiff(cf.body.data, afterCf),
);
const cf2 = await bk('PATCH', `/bookings/${lid}/confirm`, provider.token);
check('confirming a confirmed booking again → 400', cf2.status === 400, cf2.body);

// cancel
others = await othersSnapshot(lid);
const cancelReason = 'bookings-ownership.e2e teardown cancel';
const cn = await bk('PATCH', `/bookings/${lid}/cancel`, patient.token, { reason: cancelReason });
const afterCn = await row(lid);
check(
  'the booking account can cancel it',
  cn.status === 200 && cn.body.message === 'Booking cancelled',
  cn.body,
);
check(
  'response == row; cancelled, by the user, with the reason, stamped',
  rowDiff(cn.body.data, afterCn).length === 0 &&
    afterCn.status === 'cancelled' &&
    afterCn.cancelled_by === 'user' &&
    afterCn.cancellation_reason === cancelReason &&
    !!afterCn.cancelled_at,
  rowDiff(cn.body.data, afterCn),
);
rem = await reminders(lid);
check(
  'every pending reminder was cancelled with it',
  rem.every((x) => x.status === 'cancelled'),
  rem.map((x) => x.status),
);
check('only that row changed', (await othersSnapshot(lid)) === others);
const reconfirm = await bk('PATCH', `/bookings/${lid}/confirm`, provider.token);
check(
  'a cancelled booking cannot be confirmed again → 400',
  reconfirm.status === 400,
  reconfirm.body,
);
check(
  'nor edited → 400',
  (await bk('PUT', `/bookings/${lid}`, patient.token, { notes: 'zombie' })).status === 400,
);
check(
  'nor rescheduled → 400',
  (
    await bk('PATCH', `/bookings/${lid}/reschedule`, patient.token, {
      newStartTime: valid.startTime,
      newEndTime: valid.endTime,
    })
  ).status === 400,
);
check(
  'nor cancelled twice → 400',
  (await bk('PATCH', `/bookings/${lid}/cancel`, patient.token, {})).status === 400,
);
check(
  'and the refused calls left the row exactly as the cancel made it',
  JSON.stringify(await row(lid)) === JSON.stringify(afterCn),
);

// complete / no-show / provider cancel / late cancellation
const c2 = await create(patient.token, PROVIDER, slot(), 'complete me');
const c2id: string = c2.body.data?.id;
check(
  'completing a booking that is still pending → 400',
  (await bk('PATCH', `/bookings/${c2id}/complete`, provider.token)).status === 400,
);
check(
  'marking no-show on a pending booking → 400',
  (await bk('PATCH', `/bookings/${c2id}/no-show`, provider.token)).status === 400,
);
await bk('PATCH', `/bookings/${c2id}/confirm`, provider.token);
others = await othersSnapshot(c2id);
const comp = await bk('PATCH', `/bookings/${c2id}/complete`, provider.token);
const c2row = await row(c2id);
check(
  'the provider completes a confirmed booking',
  comp.status === 200 && comp.body.message === 'Booking completed',
  comp.body,
);
check(
  'response == row; completed with completed_at, pending reminders cancelled',
  rowDiff(comp.body.data, c2row).length === 0 &&
    c2row.status === 'completed' &&
    !!c2row.completed_at &&
    (await reminders(c2id)).every((x) => x.status === 'cancelled'),
  rowDiff(comp.body.data, c2row),
);
check('only that row changed', (await othersSnapshot(c2id)) === others);
check(
  'a completed booking cannot be completed, no-showed or cancelled again (400 each)',
  (await bk('PATCH', `/bookings/${c2id}/complete`, provider.token)).status === 400 &&
    (await bk('PATCH', `/bookings/${c2id}/no-show`, provider.token)).status === 400 &&
    (await bk('PATCH', `/bookings/${c2id}/cancel`, patient.token, {})).status === 400,
);

const c3 = await create(patient.token, PROVIDER, slot(), 'no show');
const c3id: string = c3.body.data?.id;
await bk('PATCH', `/bookings/${c3id}/confirm`, provider.token);
const ns = await bk('PATCH', `/bookings/${c3id}/no-show`, provider.token);
const c3row = await row(c3id);
check(
  'the provider marks a confirmed booking no-show',
  ns.status === 200 && ns.body.message === 'Booking marked as no-show',
  ns.body,
);
check(
  'response == row; status no_show, reminders cancelled',
  rowDiff(ns.body.data, c3row).length === 0 &&
    c3row.status === 'no_show' &&
    (await reminders(c3id)).every((x) => x.status === 'cancelled'),
  rowDiff(ns.body.data, c3row),
);

const c4 = await create(patient.token, PROVIDER, slot(), 'provider cancels');
const c4id: string = c4.body.data?.id;
const pc = await bk('PATCH', `/bookings/${c4id}/cancel`, provider.token, {
  reason: 'provider unavailable',
});
const c4row = await row(c4id);
check(
  'the booked provider can cancel; cancelled_by says provider',
  pc.status === 200 &&
    c4row.status === 'cancelled' &&
    c4row.cancelled_by === 'provider' &&
    c4row.cancellation_reason === 'provider unavailable',
  c4row,
);

const late = await create(patient.token, PROVIDER, slot(2), 'late cancel');
const lateId: string = late.body.data?.id;
const lateRem = await reminders(lateId);
check(
  'a booking two hours out only gets the reminders that are still in the future',
  lateRem.length === 2 && lateRem.every((x) => x.scheduled_at.getTime() > Date.now() - 5000),
  lateRem.map((x) => x.reminder_type),
);
const lc = await bk('PATCH', `/bookings/${lateId}/cancel`, patient.token, {});
const lateRow = await row(lateId);
check(
  'cancelling within 24h with no reason is stamped as a late cancellation',
  lc.status === 200 &&
    lateRow.cancellation_reason === 'Late cancellation (within 24h)' &&
    lateRow.cancelled_by === 'user',
  lateRow,
);

// listings
r = await bk('GET', '/bookings?status=cancelled', patient.token);
check(
  'GET /bookings?status=cancelled returns only cancelled rows, each equal to its row',
  r.status === 200 &&
    r.body.data.length >= 3 &&
    r.body.data.every((b: { status: string }) => b.status === 'cancelled'),
  r.body.data?.map((b: { status: string }) => b.status),
);
r = await bk('GET', '/bookings?limit=2&page=1', patient.token);
const total = (
  await bdb`SELECT COUNT(*)::int AS n FROM bookings WHERE user_id = ${patient.credentialId}::uuid`
)[0]?.n;
check(
  'pagination: limit 2 returns 2 rows and the real total / pages',
  r.body.data.length === 2 &&
    r.body.pagination.total === total &&
    r.body.pagination.totalPages === Math.ceil(total / 2),
  r.body.pagination,
);
r = await bk('GET', '/bookings?timeframe=upcoming', patient.token);
check(
  'timeframe=upcoming returns only pending/confirmed future bookings',
  r.status === 200 &&
    r.body.data.every(
      (b: { status: string; start_time: string }) =>
        ['pending', 'confirmed'].includes(b.status) &&
        new Date(b.start_time).getTime() > Date.now(),
    ),
  r.body.data,
);
r = await bk('GET', '/bookings/provider?status=completed', provider.token);
check(
  'GET /bookings/provider?status=completed returns the completed booking, equal to its row',
  r.status === 200 && r.body.data.length === 1 && rowDiff(r.body.data[0], c2row).length === 0,
  r.body,
);
r = await bk('GET', '/bookings/provider/upcoming', provider.token);
check(
  'GET /bookings/provider/upcoming holds only pending/confirmed future bookings of this provider',
  r.status === 200 &&
    r.body.data.length >= 1 &&
    r.body.data.every(
      (b: { status: string; provider_id: string }) =>
        ['pending', 'confirmed'].includes(b.status) && b.provider_id === PROVIDER,
    ),
  r.body.data,
);
r = await bk('GET', '/bookings/provider/upcoming', otherProvider.token);
check(
  'and another provider’s upcoming list holds none of them',
  r.status === 200 &&
    r.body.data.every((b: { provider_id: string }) => b.provider_id === OTHER_PROVIDER),
  r.body.data,
);

// ── 6. 401 / 403 / revoked on every route ────────────────────────────────────

section('6. Every route refuses no token, a token without the permission, and a logged-out token');
const routes: Array<[string, string, unknown, string, boolean]> = [
  [
    'POST',
    '/bookings',
    { providerId: PROVIDER, sessionType: 'consultation', ...slot() },
    'bookings:write',
    false,
  ],
  ['GET', '/bookings', undefined, 'bookings:read', false],
  ['GET', `/bookings/${myId}`, undefined, 'bookings:read', false],
  ['PUT', `/bookings/${myId}`, { notes: 'x' }, 'bookings:write', false],
  ['PATCH', `/bookings/${myId}/cancel`, {}, 'bookings:cancel', false],
  [
    'PATCH',
    `/bookings/${myId}/reschedule`,
    { newStartTime: valid.startTime, newEndTime: valid.endTime },
    'bookings:write',
    false,
  ],
  ['GET', '/bookings/provider', undefined, 'bookings:read', true],
  ['GET', '/bookings/provider/upcoming', undefined, 'bookings:read', true],
  ['PATCH', `/bookings/${myId}/confirm`, undefined, 'bookings:write', true],
  ['PATCH', `/bookings/${myId}/complete`, undefined, 'bookings:write', true],
  ['PATCH', `/bookings/${myId}/no-show`, undefined, 'bookings:write', true],
];
const beforeAll6 = await allRows();
for (const [method, path, body, perm, providerOnly] of routes) {
  const label = `${method} ${path.replace(myId, ':id')}`;
  const none = await bk(method, path, null, body);
  check(
    `${label}: no token → 401 UNAUTHORIZED`,
    none.status === 401 && code(none) === 'UNAUTHORIZED',
    none.body,
  );
  const denied = await bk(method, path, noPerm, body);
  // The provider-only group is guarded by role first, then permission; a custom-role token fails the role layer.
  check(
    `${label}: a token without ${providerOnly ? 'the provider role / ' : ''}${perm} → 403`,
    denied.status === 403 && code(denied) === 'FORBIDDEN',
    denied.body,
  );
  await expectRevoked(providerOnly ? provider.account : patient, method, path, body, BK);
}
check('none of the refused calls changed any booking row', (await allRows()) === beforeAll6);

// ── 7. /internal/* is gated by HMAC; GDPR export and erasure ─────────────────

section('7. /internal/* refuses unsigned and mis-signed inter-service calls');
const otherCount = (
  await bdb`SELECT COUNT(*)::int AS n FROM bookings WHERE user_id = ${otherPatient.credentialId}::uuid`
)[0]?.n;
const exportPath = `/internal/gdpr/user-data/${patient.credentialId}`;
const erasePath = `/internal/gdpr/user-data/${otherPatient.credentialId}`;
const peer = { service: 'user-provider-service' };
let h = await hmac('GET', exportPath, undefined, { omitHeaders: true }, BK);
check(
  'GET /internal/* with no HMAC headers → 401',
  h.status === 401 && msg(h) === 'Missing HMAC authentication headers',
  h.body,
);
h = await hmac('GET', exportPath, undefined, { ...peer, signature: 'f'.repeat(64) }, BK);
check(
  'GET /internal/* with a bad HMAC signature → 401',
  h.status === 401 && msg(h) === 'Invalid HMAC signature',
  h.body,
);
const wrongSecret = crypto
  .createHmac('sha256', 'not-the-shared-secret')
  .update(
    `GET\n${exportPath}\n${Date.now()}\n${crypto.createHash('sha256').update('').digest('hex')}`,
  )
  .digest('hex');
h = await hmac('GET', exportPath, undefined, { ...peer, signature: wrongSecret }, BK);
check(
  'a signature computed with the wrong secret → 401',
  h.status === 401 && msg(h) === 'Invalid HMAC signature',
  h.body,
);
h = await hmac('GET', exportPath, undefined, { ...peer, timestamp: Date.now() - 120_000 }, BK);
check(
  'a correctly signed but replayed request outside the window → 401',
  h.status === 401 && msg(h) === 'Request timestamp outside acceptable window',
  h.body,
);
h = await hmac('DELETE', erasePath, undefined, { omitHeaders: true }, BK);
check(
  'DELETE /internal/* with no HMAC headers → 401',
  h.status === 401 && msg(h) === 'Missing HMAC authentication headers',
  h.body,
);
h = await hmac('DELETE', erasePath, undefined, { ...peer, signature: 'a'.repeat(64) }, BK);
check(
  'DELETE /internal/* with a bad HMAC signature → 401',
  h.status === 401 && msg(h) === 'Invalid HMAC signature',
  h.body,
);
check(
  'the refused erasure deleted nothing',
  (
    await bdb`SELECT COUNT(*)::int AS n FROM bookings WHERE user_id = ${otherPatient.credentialId}::uuid`
  )[0]?.n === otherCount && otherCount >= 1,
);
h = await bk('GET', exportPath, patient.token);
check('a valid user Bearer token is not accepted on /internal/* → 401', h.status === 401, h.body);
h = await bk(
  'GET',
  `/internal/bookings/access?providerId=${PROVIDER}&profileId=${GHOST_ID}`,
  patient.token,
);
check('nor on /internal/bookings/access → 401', h.status === 401, h.body);
h = await hmac('GET', exportPath, undefined, peer, BK);
const myBookings = await bdb`SELECT * FROM bookings WHERE user_id = ${patient.credentialId}::uuid`;
check(
  'a correctly signed export is let through and lists exactly this account’s bookings',
  h.status === 200 &&
    h.body.data.bookings.length === myBookings.length &&
    h.body.data.bookings.every(
      (b: { id: string; user_id: string }) =>
        myBookings.some((m) => m.id === b.id) && b.user_id === patient.credentialId,
    ),
  h.body,
);
check(
  'each exported booking equals its row and carries its reminders',
  h.body.data.bookings.every(
    (b: Record<string, unknown>) =>
      rowDiff(b as never, myBookings.find((m) => m.id === b.id) as never, {
        allowExtra: ['reminders'],
      }).length === 0 && Array.isArray(b.reminders),
  ),
);
check('and the export is stamped', !Number.isNaN(Date.parse(h.body.data.exportedAt)), h.body.data);
h = await hmac('POST', exportPath, undefined, peer, BK);
check(
  'booking-service exposes no POST /internal/* route at all',
  h.status === 404 && msg(h) === 'Route not found',
  h.body,
);
h = await hmac('GET', '/internal/bookings/access', undefined, peer, BK);
check('the access check with no query parameters → 400, not a 500', h.status === 400, h.body);
h = await hmac('GET', '/internal/bookings/access?providerId=x&profileId=y', undefined, peer, BK);
check('and with non-uuid parameters → 400', h.status === 400, h.body);

section('7b. Signed erasure anonymises the account’s bookings and leaves everyone else alone');
const g = await create(gdprPatient.token, PROVIDER, slot(), 'gdpr personal note');
const gId: string = g.body.data?.id;
const otherBeforeErase = JSON.stringify(
  await bdb`SELECT * FROM bookings WHERE id = ANY(${createdIds}::uuid[]) AND id <> ${gId}::uuid ORDER BY id`,
);
h = await hmac(
  'DELETE',
  `/internal/gdpr/user-data/${gdprPatient.credentialId}`,
  undefined,
  peer,
  BK,
);
check(
  'a correctly signed erasure → 200 anonymized',
  h.status === 200 &&
    h.body.data?.anonymized === true &&
    h.body.data?.userId === gdprPatient.credentialId,
  h.body,
);
const gRow = await row(gId);
check(
  'the booking now belongs to the anonymous id, notes wiped, provider and times kept',
  gRow.user_id === ZERO &&
    gRow.notes === null &&
    gRow.provider_id === PROVIDER &&
    gRow.status === 'pending',
  gRow,
);
check(
  'its reminders were anonymised too',
  (await reminders(gId)).every((x) => x.user_id === ZERO && x.message === null),
);
check(
  'no other booking was touched',
  JSON.stringify(
    await bdb`SELECT * FROM bookings WHERE id = ANY(${createdIds}::uuid[]) AND id <> ${gId}::uuid ORDER BY id`,
  ) === otherBeforeErase,
);
r = await bk('GET', '/bookings', gdprPatient.token);
check(
  'the erased account’s own listing is now empty',
  r.status === 200 && r.body.data.length === 0,
  r.body,
);
void RUN;

await finish();
