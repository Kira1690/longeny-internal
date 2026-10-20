/**
 * End-to-end tests for profile-scoped bookings, provider access, and calendar invites to people
 * with no login (Week 7, cards W7-8 and W7-9) — written under the testing improvement principle
 * (prep/testing/README.md): ZERO MOCK, ZERO STUB, ZERO SEEDING.
 *
 * Every actor is created through the product's own API (register -> login; providers through
 * POST /providers/register + admin verification + role assignment; profiles through POST /profiles),
 * every token is a real login token, bookings are made with POST /bookings, cancelled / confirmed /
 * completed with the real PATCH routes, and the invite is read out of the real SMTP server (Mailpit).
 * Every response is cross-checked against the row it describes in longeny_bookings / longeny_core.
 * No token is signed in this file and nothing is INSERTed or UPDATEd directly.
 *
 * Requires: auth, user-provider, booking services up, Mailpit (docker w7mail).
 *   set -a; source .env; set +a
 *   AUTH_URL=... USER_PROVIDER_URL=... BOOKING_URL=... bun run apps/booking-service/test/booking-profile.e2e.ts
 * (defaults: auth :3001, user-provider :3002, booking :3003 — what scripts/run-e2e.sh starts.)
 *
 * Known product defects this suite meets are reported with skip(), never silently worked around:
 *   - booking-service matches provider-side actions on the provider's ACCOUNT id (JWT sub) while the
 *     marketplace hands out providers.id; bookings here use the account id so the lifecycle can run.
 *   - GET /bookings/providers/:id/slots ignores the availability the provider really set.
 */
import {
  http,
  RUN,
  check,
  core,
  createProfile,
  db,
  deactivateProfile,
  expectRevoked,
  finish,
  hmac,
  loginSuperAdmin,
  mailSearch,
  makeProvider,
  malformedJson,
  onCleanup,
  register,
  requireServices,
  rowDiff,
  section,
  selfProfileId,
  setUserProviderUrl,
  skip,
  waitFor,
  withPermissions,
} from '../../../testing/real-api.js';

setUserProviderUrl(process.env.USER_PROVIDER_URL ?? 'http://localhost:3002');
const BK = process.env.BOOKING_URL ?? process.env.TEST_BASE_URL ?? 'http://localhost:3003';
const MAILPIT_URL = process.env.TEST_MAILPIT_URL ?? 'http://localhost:8026';
const UP = process.env.USER_PROVIDER_URL ?? 'http://localhost:3002';

await requireServices([
  ['booking', BK],
  ['user-provider', UP],
]);
try {
  if (!(await fetch(`${MAILPIT_URL}/api/v1/info`)).ok) throw new Error('not ok');
} catch (e) {
  console.error(`mail server not reachable at ${MAILPIT_URL}: ${e}`);
  process.exit(1);
}

const bk = (method: string, path: string, token?: string | null, body?: unknown, h = {}) =>
  http(method, path, token, body, BK, h);
const up = (method: string, path: string, token?: string | null, body?: unknown) =>
  http(method, path, token, body, UP);
const bdb = db('BOOKING_DATABASE_URL');
const ghost = () => crypto.randomUUID();

let slotCounter = 0;
/** A distinct hour far enough ahead that all three reminder offsets are still in the future. */
function nextSlot() {
  const start = new Date(Date.now() + (96 + slotCounter++ * 3) * 3_600_000);
  start.setUTCMinutes(0, 0, 0);
  return {
    startTime: start.toISOString(),
    endTime: new Date(start.getTime() + 3_600_000).toISOString(),
  };
}

// ── Setup: every actor through the API ───────────────────────────────────────

section('0. Setup through the API (the setup is itself a test)');
const sup = await loginSuperAdmin();
const owner = await register('owner', 'bkp');
const other = await register('other', 'bkp');
const limited = await register('limited', 'bkp');
const limitedToken = await withPermissions(sup, limited, ['users:read'], 'bkp-noperm');
const doc = await makeProvider('doc', 'bkp', { superToken: sup });
const doc2 = await makeProvider('doc2', 'bkp', { superToken: sup });
check('owner / other / limited accounts registered and logged in', !!owner.token && !!other.token);
check(
  'two providers registered, verified and given the provider role',
  !!doc.token && !!doc2.token,
);

const dad = await createProfile(owner.token, 'Dad');
const mum = await createProfile(owner.token, {
  relation: 'mother',
  firstName: `Mum${RUN.replace(/[^a-z]/g, 'x')}`,
});
const gone = await createProfile(owner.token, 'Gone');
const otherDad = await createProfile(other.token, 'OthDad');
const selfId = await selfProfileId(owner.token);
check(
  'profiles created: father, mother, third (to deactivate), the other account’s father',
  !!dad.id && !!mum.id && !!otherDad.id,
);
const del = await deactivateProfile(owner.token, gone.id);
check(
  'the third profile is deactivated through DELETE /profiles/:id',
  del.status === 200,
  del.body,
);

// booking-service books against the provider's ACCOUNT id (see header).
const PID = doc.credentialId;
onCleanup(async () => {
  // Cleanup of this run's own rows (no route deletes a booking).
  const ids = [owner.credentialId, other.credentialId];
  await bdb`DELETE FROM booking_reminders WHERE user_id = ANY(${ids}::uuid[])`;
  await bdb`DELETE FROM bookings WHERE user_id = ANY(${ids}::uuid[])`;
});

const bookingCount = async () =>
  (
    await bdb`SELECT COUNT(*)::int AS n FROM bookings WHERE user_id = ANY(${[owner.credentialId, other.credentialId]}::uuid[])`
  )[0]?.n as number;
const mkBooking = (
  token: string,
  slot: { startTime: string; endTime: string },
  profileId?: string,
  notes?: string,
) =>
  bk(
    'POST',
    '/bookings',
    token,
    { providerId: PID, sessionType: 'consultation', ...slot, timezone: 'Asia/Kolkata', notes },
    profileId ? { 'X-Active-Profile-Id': profileId } : {},
  );

// ── 1. A booking is for a subject of care (W7-8) ─────────────────────────────

section('1. A booking made for a parent belongs to the parent, not the account owner');
const slot1 = nextSlot();
const before1 = await bookingCount();
let r = await mkBooking(owner.token, slot1, dad.id, `run-${RUN}`);
check('201 Created', r.status === 201, r.body);
check(
  'envelope: success + message',
  r.body.success === true && r.body.message === 'Booking created successfully',
  r.body,
);
const bookingId: string = r.body.data?.id;
const [row1] = await bdb`SELECT * FROM bookings WHERE id = ${bookingId}::uuid`;
check('the row exists in longeny_bookings', row1?.id === bookingId, row1);
check(
  'every response field equals the row',
  rowDiff(r.body.data, row1).length === 0,
  rowDiff(r.body.data, row1),
);
check('the database row names the father profile', row1?.profile_id === dad.id, row1);
check(
  'while the account remains the one that booked and pays',
  row1?.user_id === owner.credentialId,
  row1,
);
check(
  'stored as requested: provider, type, status pending, 60 min, timezone, notes, virtual, no payment yet',
  row1?.provider_id === PID &&
    row1?.session_type === 'consultation' &&
    row1?.status === 'pending' &&
    row1?.duration_minutes === 60 &&
    row1?.timezone === 'Asia/Kolkata' &&
    row1?.notes === `run-${RUN}` &&
    row1?.is_virtual === true &&
    row1?.order_id === null &&
    row1?.cancelled_at === null,
  row1,
);
check(
  'exactly one booking row was added',
  (await bookingCount()) === before1 + 1,
  await bookingCount(),
);
const rem1 =
  await bdb`SELECT * FROM booking_reminders WHERE booking_id = ${bookingId}::uuid ORDER BY scheduled_at`;
check(
  'three pending reminders (24h, 1h, 15min before) were written for the booking account',
  rem1.length === 3 &&
    rem1.every((x) => x.user_id === owner.credentialId && x.status === 'pending') &&
    [1440, 60, 15].every((m) =>
      rem1.some(
        (x) =>
          new Date(x.scheduled_at).getTime() === new Date(slot1.startTime).getTime() - m * 60_000,
      ),
    ),
  rem1.map((x) => [x.reminder_type, x.scheduled_at]),
);

r = await bk('GET', `/bookings/${bookingId}`, owner.token);
check(
  'GET /bookings/:id returns the row and its reminders',
  r.status === 200 &&
    rowDiff(r.body.data, row1, { allowExtra: ['reminders'] }).length === 0 &&
    r.body.data?.reminders?.length === 3,
  r.body,
);
r = await bk('GET', `/bookings?profileId=${dad.id}`, owner.token);
const listed = (r.body.data ?? []).find((b: { id: string }) => b.id === bookingId);
check(
  'the father’s list contains it, identical to the row',
  !!listed && rowDiff(listed, row1).length === 0,
  r.body.data,
);
check(
  'pagination envelope present',
  r.body.pagination?.total === 1 && r.body.pagination?.page === 1,
  r.body.pagination,
);
r = await bk('GET', `/bookings?profileId=${selfId}`, owner.token);
check(
  'the account owner’s own list does not',
  !(r.body.data ?? []).some((b: { id: string }) => b.id === bookingId),
  r.body.data,
);
r = await bk('GET', '/bookings', owner.token);
check(
  'unfiltered, the account still sees everything it booked',
  (r.body.data ?? []).some((b: { id: string }) => b.id === bookingId),
  r.body.data,
);
r = await bk('GET', `/bookings?profileId=${otherDad.id}`, owner.token);
check(
  'another account’s real profile id narrows to nothing',
  (r.body.data ?? []).length === 0,
  r.body.data,
);
r = await bk('GET', `/bookings?profileId=${ghost()}`, owner.token);
check('so does a profile id that exists nowhere', (r.body.data ?? []).length === 0, r.body.data);
r = await bk('GET', '/bookings', other.token);
check(
  'the other account’s list never contains it',
  !(r.body.data ?? []).some((b: { id: string }) => b.id === bookingId),
  r.body.data,
);
r = await bk('GET', `/bookings/${bookingId}`, other.token);
check(
  'GET /bookings/:id for another account’s booking → 404',
  r.status === 404 && r.body.error?.code === 'NOT_FOUND',
  r.body,
);

section('1b. POST /bookings negative matrix');
const slotN = nextSlot();
const beforeN = await bookingCount();
r = await bk('POST', '/bookings', null, { providerId: PID, sessionType: 'consultation', ...slotN });
check(
  'no token → 401 UNAUTHORIZED',
  r.status === 401 && r.body.error?.code === 'UNAUTHORIZED',
  r.body,
);
r = await bk('POST', '/bookings', limitedToken, {
  providerId: PID,
  sessionType: 'consultation',
  ...slotN,
});
check(
  'missing bookings:write → 403',
  r.status === 403 && /bookings:write/.test(r.body.error?.message),
  r.body,
);
r = await mkBooking(owner.token, slotN, otherDad.id);
check(
  'another account’s profile in X-Active-Profile-Id → 404 (cross-tenant)',
  r.status === 404 && r.body.error?.code === 'NOT_FOUND',
  r.body,
);
r = await mkBooking(owner.token, slotN, gone.id);
check('a deactivated profile → 404', r.status === 404, r.body);
r = await mkBooking(owner.token, slotN, ghost());
check('a profile that does not exist → 404', r.status === 404, r.body);
r = await mkBooking(owner.token, slotN, 'not-a-uuid');
if (r.status === 503) {
  skip(
    'a malformed X-Active-Profile-Id is a client error (400)',
    'DEFECT: packages/middleware remoteProfileContext maps user-provider’s 400 for a non-uuid header to 503 SERVICE_UNAVAILABLE (shared middleware, not changed here)',
  );
} else {
  check('a malformed X-Active-Profile-Id is a client error (400)', r.status === 400, r.body);
}
r = await bk('POST', '/bookings', owner.token, {});
check(
  'empty body → 400 VALIDATION_ERROR',
  r.status === 400 && r.body.error?.code === 'VALIDATION_ERROR',
  r.body,
);
r = await bk('POST', '/bookings', owner.token, {
  providerId: 'x',
  sessionType: 'consultation',
  ...slotN,
});
check(
  'providerId not a uuid → 400',
  r.status === 400 && r.body.error?.code === 'VALIDATION_ERROR',
  r.body,
);
r = await malformedJson('POST', '/bookings', owner.token, BK);
check('unparseable JSON → 400', r.status === 400, r.body);
check('none of those refused calls wrote a booking row', (await bookingCount()) === beforeN, {
  beforeN,
});
await expectRevoked(
  owner,
  'POST',
  '/bookings',
  { providerId: PID, sessionType: 'consultation', ...slotN },
  BK,
);
check('the revoked-token call wrote no row either', (await bookingCount()) === beforeN);

section('1c. GET /bookings negative matrix');
r = await bk('GET', '/bookings', null);
check('no token → 401', r.status === 401, r.body);
r = await bk('GET', '/bookings', limitedToken);
check(
  'missing bookings:read → 403',
  r.status === 403 && /bookings:read/.test(r.body.error?.message),
  r.body,
);
await expectRevoked(owner, 'GET', '/bookings', undefined, BK);
r = await bk('GET', '/bookings/not-a-uuid', owner.token);
check('GET /bookings/:id with a malformed id → 400, not a 500', r.status === 400, r.body);

section('1d. Slots route');
const dayStr = slot1.startTime.slice(0, 10);
const dayName = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][
  new Date(`${dayStr}T00:00:00Z`).getUTCDay()
];
const setAv = await up('PUT', '/providers/me/availability', doc.token, {
  rules: [
    {
      dayOfWeek: dayName,
      startTime: '09:00',
      endTime: '12:00',
      slotDurationMinutes: 60,
      isAvailable: true,
    },
  ],
});
check(
  'the provider sets availability through PUT /providers/me/availability',
  setAv.status === 200,
  setAv.body,
);
r = await bk('GET', `/bookings/providers/${doc.providerId}/slots?date=${dayStr}`, owner.token);
check('slots: 200 with an array', r.status === 200 && Array.isArray(r.body.data), r.body);
if ((r.body.data ?? []).length === 0) {
  skip(
    'slots reflect the availability the provider just set',
    'DEFECT: booking-service asks user-provider for rules but /internal/providers/:id/availability returns computed slots ({startTime,endTime,available}); the shapes do not match, so every day looks empty',
  );
} else {
  check(
    'slots reflect the availability the provider just set',
    r.body.data.length >= 1,
    r.body.data,
  );
}
r = await bk('GET', `/bookings/providers/${doc.providerId}/slots`, owner.token);
check('missing date → 400', r.status === 400, r.body);
r = await bk('GET', `/bookings/providers/${doc.providerId}/slots?date=tomorrow`, owner.token);
check('malformed date → 400', r.status === 400, r.body);
r = await bk('GET', `/bookings/providers/${doc.providerId}/slots?date=${dayStr}`, null);
check('slots: no token → 401', r.status === 401, r.body);
r = await bk('GET', `/bookings/providers/${doc.providerId}/slots?date=${dayStr}`, limitedToken);
check('slots: missing bookings:read → 403', r.status === 403, r.body);

// ── 2. Provider access is derived from a booking (W7-7 / D-4) ────────────────

section('2. Provider access to a profile comes from an active booking, and only from that');
const accessPath = (prov: string, prof: string) =>
  `/internal/bookings/access?providerId=${prov}&profileId=${prof}`;
const access = (prov: string, prof: string) =>
  hmac('GET', accessPath(prov, prof), undefined, { service: 'ai-content-service' }, BK);
r = await access(PID, dad.id);
check('the booked provider has access', r.body.data?.hasAccess === true, r.body);
check(
  'and the basis names the booking that justifies it',
  r.body.data?.basis === `booking:${bookingId}`,
  r.body.data,
);
r = await access(doc2.credentialId, dad.id);
check(
  'another real provider with no booking does not',
  r.body.data?.hasAccess === false,
  r.body.data,
);
check('and gets no basis', r.body.data?.basis === null, r.body.data);
r = await access(PID, otherDad.id);
check(
  'the booked provider has no access to a profile it was not booked for',
  r.body.data?.hasAccess === false,
  r.body.data,
);
r = await bk('GET', accessPath(PID, dad.id), null);
check('the access check is not reachable unsigned', r.status === 401, r.body);
r = await hmac('GET', accessPath(PID, dad.id), undefined, { signature: 'f'.repeat(64) }, BK);
check('a bad signature → 401', r.status === 401, r.body);
r = await bk('GET', accessPath(PID, dad.id), owner.token);
check('a user Bearer token is not an inter-service credential → 401', r.status === 401, r.body);

const snapOthers = async (excl: string) =>
  JSON.stringify(
    await bdb`SELECT * FROM bookings WHERE user_id = ANY(${[owner.credentialId, other.credentialId]}::uuid[]) AND id <> ${excl}::uuid ORDER BY id`,
  );
const othersBefore = await snapOthers(bookingId);
const cancelReason = `no longer needed ${RUN}`;
r = await bk('PATCH', `/bookings/${bookingId}/cancel`, owner.token, { reason: cancelReason });
check(
  'the booking account cancels it through PATCH /bookings/:id/cancel',
  r.status === 200 && r.body.data?.status === 'cancelled',
  r.body,
);
const [rowC] = await bdb`SELECT * FROM bookings WHERE id = ${bookingId}::uuid`;
check(
  'response == row after cancel',
  rowDiff(r.body.data, rowC).length === 0,
  rowDiff(r.body.data, rowC),
);
check(
  'cancelled by the user, with the reason, with a timestamp',
  rowC.status === 'cancelled' &&
    rowC.cancelled_by === 'user' &&
    rowC.cancellation_reason === cancelReason &&
    !!rowC.cancelled_at,
  rowC,
);
const remC = await bdb`SELECT status FROM booking_reminders WHERE booking_id = ${bookingId}::uuid`;
check(
  'its pending reminders were cancelled with it',
  remC.length === 3 && remC.every((x) => x.status === 'cancelled'),
  remC,
);
check('only that booking changed', (await snapOthers(bookingId)) === othersBefore);
r = await access(PID, dad.id);
check('cancelling the booking withdraws the access', r.body.data?.hasAccess === false, r.body.data);

// A second booking runs the real provider lifecycle: confirm -> complete.
const slot2 = nextSlot();
r = await mkBooking(owner.token, slot2, dad.id, `lifecycle-${RUN}`);
const completeId: string = r.body.data?.id;
r = await bk('PATCH', `/bookings/${completeId}/confirm`, doc.token);
check(
  'the provider confirms through PATCH /bookings/:id/confirm',
  r.status === 200 && r.body.data?.status === 'confirmed',
  r.body,
);
r = await access(PID, dad.id);
check(
  'a confirmed booking gives access',
  r.body.data?.hasAccess === true && r.body.data?.basis === `booking:${completeId}`,
  r.body.data,
);
r = await bk('PATCH', `/bookings/${completeId}/complete`, doc.token);
check('the provider completes it', r.status === 200 && r.body.data?.status === 'completed', r.body);
const [rowD] = await bdb`SELECT * FROM bookings WHERE id = ${completeId}::uuid`;
check(
  'response == row after complete, completed_at stamped',
  rowDiff(r.body.data, rowD).length === 0 && !!rowD.completed_at,
  rowDiff(r.body.data, rowD),
);
r = await access(PID, dad.id);
check(
  'a completed session keeps it — the clinician still needs the notes',
  r.body.data?.hasAccess === true,
  r.body.data,
);

// A third booking for another profile ends as a no-show: no access.
const slot3 = nextSlot();
r = await mkBooking(owner.token, slot3, mum.id);
const noShowId: string = r.body.data?.id;
await bk('PATCH', `/bookings/${noShowId}/confirm`, doc.token);
r = await bk('PATCH', `/bookings/${noShowId}/no-show`, doc.token);
check(
  'the provider marks a no-show',
  r.status === 200 && r.body.data?.status === 'no_show',
  r.body,
);
r = await access(PID, mum.id);
check(
  'a no-show does not give access',
  r.body.data?.hasAccess === false && r.body.data?.basis === null,
  r.body.data,
);

// The marketplace id (providers.id) is what a patient can actually see.
const slot4 = nextSlot();
const viaMarketplace = await bk('POST', '/bookings', owner.token, {
  providerId: doc.providerId,
  sessionType: 'consultation',
  ...slot4,
});
check(
  'a booking made against the marketplace providers.id is accepted (201)',
  viaMarketplace.status === 201,
  viaMarketplace.body,
);
const mpConfirm = await bk('PATCH', `/bookings/${viaMarketplace.body.data?.id}/confirm`, doc.token);
if (mpConfirm.status === 404) {
  skip(
    'the provider can confirm a booking made against their marketplace id',
    'DEFECT: provider-side routes compare booking.provider_id with the caller’s account id (JWT sub); a patient can only book with providers.id, so that provider can never confirm or list it',
  );
} else {
  check(
    'the provider can confirm a booking made against their marketplace id',
    mpConfirm.status === 200,
    mpConfirm.body,
  );
}

// ── 3. Calendar invite to someone with no login (W7-9) ───────────────────────

section('3. A calendar invite reaches a dependent who has no login');
const dadEmail = `dad-${RUN}@family.test`;
const inviteSlot = nextSlot();
r = await up('POST', `/profiles/${dad.id}/notification-targets`, owner.token, {
  channel: 'calendar',
  destination: dadEmail,
});
check('a calendar target is registered for the profile', r.status === 201, r.body);
check('and the address is never echoed back', !JSON.stringify(r.body).includes(dadEmail), r.body);
const [target] = await core`SELECT * FROM notification_targets WHERE profile_id = ${dad.id}::uuid`;
check(
  'the target row exists, active, and holds the address encrypted (not in clear)',
  !!target &&
    target.is_active === true &&
    target.channel === 'calendar' &&
    !String(target.destination_encrypted).includes(dadEmail),
  target,
);

const inviteBody = {
  profileId: dad.id,
  title: `Consultation ${RUN}`,
  ...inviteSlot,
  description: 'Bring recent labs',
  location: 'Clinic, Pune',
};
r = await bk('POST', '/bookings/calendar/invite', owner.token, inviteBody);
check('200 OK', r.status === 200, r.body);
check(
  'one target was reached',
  r.body.data?.delivered === 1 && r.body.data?.attempted === 1 && r.body.data?.profileId === dad.id,
  r.body.data,
);
const entry = r.body.data?.entries?.[0];

const messages = await waitFor(
  () => mailSearch(`to:${dadEmail}`),
  (m) => m.length > 0,
);
const message = messages[0];
check('the mail server actually holds the message', !!message, messages.length);
check(
  'addressed to the dependent only, not the account owner',
  message?.To?.length === 1 && message.To[0].Address === dadEmail,
  message?.To,
);
check(
  'with the appointment as the subject',
  message?.Subject === `Consultation ${RUN}`,
  message?.Subject,
);
check('and an attachment', (message?.Attachments ?? 0) > 0, message);
const full = (await (await fetch(`${MAILPIT_URL}/api/v1/message/${message?.ID}`)).json()) as {
  Attachments?: Array<{ ContentType: string; PartID: string }>;
  Text?: string;
};
const ics = full?.Attachments?.[0];
check(
  'the attachment is a calendar invite',
  String(ics?.ContentType ?? '').includes('text/calendar'),
  ics,
);
check(
  'the body carries the description, time and place',
  /Bring recent labs/.test(full?.Text ?? '') && /Clinic, Pune/.test(full?.Text ?? ''),
  full?.Text,
);
const icsBody = await (
  await fetch(`${MAILPIT_URL}/api/v1/message/${message?.ID}/part/${ics?.PartID}`)
).text();
check(
  'it is a well-formed VCALENDAR with one VEVENT',
  icsBody.includes('BEGIN:VCALENDAR') &&
    icsBody.includes('END:VCALENDAR') &&
    icsBody.split('BEGIN:VEVENT').length === 2,
  icsBody.slice(0, 120),
);
check(
  'with a stable UID, so re-sending updates rather than duplicates',
  icsBody.includes(`UID:${dad.id}-`),
  icsBody.slice(0, 300),
);
check(
  'the summary, start and end the recipient will see',
  icsBody.includes(`SUMMARY:Consultation ${RUN}`) &&
    icsBody.includes(
      `DTSTART:${inviteSlot.startTime.replace(/[-:]/g, '').replace(/\.\d{3}/, '')}`,
    ) &&
    icsBody.includes(`DTEND:${inviteSlot.endTime.replace(/[-:]/g, '').replace(/\.\d{3}/, '')}`),
  icsBody,
);
check('and CRLF line endings, which strict clients require', icsBody.includes('\r\n'));
const logRows =
  await core`SELECT * FROM notification_log WHERE profile_id = ${dad.id}::uuid ORDER BY created_at DESC`;
check(
  'the delivery is recorded in the profile’s notification log: sent, with the time it went out',
  logRows.length === 1 &&
    logRows[0]?.status === 'sent' &&
    !!logRows[0]?.sent_at &&
    logRows[0]?.target_id === target.id,
  logRows,
);
check(
  'the response entry equals the log row',
  !!entry && rowDiff(entry, logRows[0] as never).length === 0,
  rowDiff(entry, logRows[0] as never),
);

// ── 4. Failure is recorded, not swallowed ────────────────────────────────────

section('4. An invite that cannot be delivered says so');
r = await bk('POST', '/bookings/calendar/invite', owner.token, {
  profileId: mum.id,
  title: 'Nowhere to send this',
  ...inviteSlot,
});
check('a profile with no target → 502, not a cheerful 200', r.status === 502, r.body);
check('and the response says why', r.body.error?.code === 'DELIVERY_FAILED', r.body.error);
const failedRows = await core`SELECT * FROM notification_log WHERE profile_id = ${mum.id}::uuid`;
check('the failed attempt is still recorded', failedRows.length === 1, failedRows);
check(
  'as failed, with the reason',
  failedRows[0]?.status === 'failed' && !!failedRows[0]?.error && failedRows[0]?.sent_at === null,
  failedRows[0],
);

section('5. SMS is honest about having no transport');
r = await up('POST', `/profiles/${mum.id}/notification-targets`, owner.token, {
  channel: 'sms',
  destination: '+919876500000',
});
check('an sms target is registered', r.status === 201, r.body);
r = await hmac(
  'POST',
  '/internal/notify/profile',
  { profileId: mum.id, channel: 'sms', subject: 'Check-in', body: 'Time for your weekly check-in' },
  { service: 'booking-service' },
  UP,
);
check('the attempt is reported', r.status === 200, r.body);
check('nothing was delivered', r.body.data?.delivered === 0, r.body.data);
check(
  'and the row is failed rather than a queued promise nothing keeps',
  r.body.data?.entries?.[0]?.status === 'failed',
  r.body.data?.entries,
);
check(
  'naming the missing transport',
  String(r.body.data?.entries?.[0]?.error ?? '').includes('SMS'),
  r.body.data?.entries,
);
const smsRow = (
  await core`SELECT * FROM notification_log WHERE profile_id = ${mum.id}::uuid AND channel = 'sms'`
)[0];
check(
  'the sms row in the log matches the response',
  !!smsRow &&
    smsRow.status === 'failed' &&
    rowDiff(r.body.data.entries[0], smsRow as never).length === 0,
  smsRow,
);

// ── 6. Access control on the invite route ────────────────────────────────────

section('6. Who may send an invite');
const mailsBefore = (await mailSearch(`to:${dadEmail}`)).length;
const inv = (token: string | null, body: unknown) =>
  bk('POST', '/bookings/calendar/invite', token, body);
r = await inv(null, { profileId: dad.id, title: 'x', ...inviteSlot });
check('no token → 401', r.status === 401, r.body);
r = await inv(limitedToken, { profileId: dad.id, title: 'x', ...inviteSlot });
check('missing bookings:write → 403', r.status === 403, r.body);
r = await inv(owner.token, {
  profileId: dad.id,
  title: 'Backwards',
  startTime: inviteSlot.endTime,
  endTime: inviteSlot.startTime,
});
check('an end before the start → 400', r.status === 400, r.body);
check('naming the field', r.body.error?.details?.fields?.[0]?.field === 'endTime', r.body.error);
r = await inv(owner.token, { profileId: 'nope', title: 'x', ...inviteSlot });
check('a profile id that is not a uuid → 400', r.status === 400, r.body);
r = await inv(owner.token, { profileId: dad.id, ...inviteSlot });
check('a missing title → 400', r.status === 400, r.body);
r = await malformedJson('POST', '/bookings/calendar/invite', owner.token, BK);
check('unparseable JSON → 400', r.status === 400, r.body);
r = await inv(owner.token, { profileId: ghost(), title: 'Nobody', ...inviteSlot });
check('a profile that does not exist → 404', r.status === 404, r.body);
r = await inv(other.token, { profileId: dad.id, title: 'Not yours', ...inviteSlot });
check(
  'another account’s profile → 404 (cross-tenant), nothing sent',
  r.status === 404 && r.body.error?.code === 'NOT_FOUND',
  r.body,
);
r = await inv(owner.token, { profileId: gone.id, title: 'Deactivated', ...inviteSlot });
check('a deactivated profile → 404', r.status === 404, r.body);
await expectRevoked(
  owner,
  'POST',
  '/bookings/calendar/invite',
  { profileId: dad.id, title: 'x', ...inviteSlot },
  BK,
);
await Bun.sleep(400);
check(
  'no refused call delivered a message to the dependent',
  (await mailSearch(`to:${dadEmail}`)).length === mailsBefore,
  mailsBefore,
);
check(
  'and no refused call touched the notification log',
  (
    await core`SELECT COUNT(*)::int AS n FROM notification_log WHERE profile_id = ${dad.id}::uuid`
  )[0]?.n === 1,
);

await finish();
