/**
 * Sets up data and tokens for trying the Week 9 endpoints by hand in Swagger.
 * Unlike the e2e suite it leaves everything in place. Local only.
 *
 *   set -a; source .env; set +a
 *   GATEWAY_URL=http://localhost:3010 bun run scripts/w9-swagger-fixture.ts
 */
import crypto from 'node:crypto';
import { writeFileSync } from 'node:fs';
import jwt from 'jsonwebtoken';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import postgres from 'postgres';

const GATEWAY = `${process.env.GATEWAY_URL ?? 'http://localhost:3010'}/api/v1`;
const AI = 'http://localhost:3004';
const UP = 'http://localhost:3002';
const BOOKING = 'http://localhost:3003';
const SECRET = process.env.JWT_ACCESS_SECRET as string;
const OUT = new URL('../../internal-notes/week9/swagger-fixture.json', import.meta.url).pathname;

const RUN = Date.now().toString(36);
const OWNER = crypto.randomUUID();
const STRANGER = crypto.randomUUID();
const DOCTOR = crypto.randomUUID();
const perms = [
  'profiles:read',
  'profiles:write',
  'documents:read',
  'documents:write',
  'bookings:read',
  'bookings:write',
];
const tok = (sub: string, extra: Record<string, unknown> = {}) =>
  jwt.sign(
    {
      sub,
      email: `w9-${sub.slice(0, 6)}-${RUN}@longeny.test`,
      role: 'user',
      roles: ['user'],
      permissions: perms,
      jti: crypto.randomUUID(),
      ...extra,
    },
    SECRET,
    { expiresIn: '8h' },
  );
const T = {
  owner: tok(OWNER),
  stranger: tok(STRANGER),
  doctor: tok(DOCTOR, {
    role: 'provider',
    roles: ['provider'],
    permissions: ['documents:read', 'documents:write', 'profiles:read', 'bookings:read'],
  }),
};
const hdr = (t: string, extra: Record<string, string> = {}) => ({
  Authorization: `Bearer ${t}`,
  'Content-Type': 'application/json',
  ...extra,
});

const core = postgres(process.env.CORE_DATABASE_URL as string);
for (const [id, label] of [
  [OWNER, 'owner'],
  [STRANGER, 'stranger'],
] as const) {
  await core`INSERT INTO users (auth_id, email, first_name, last_name)
    VALUES (${id}::uuid, ${`w9-${label}-${RUN}@longeny.test`}, 'W9', ${label}) ON CONFLICT (auth_id) DO NOTHING`;
}

const prof = (await (
  await fetch(`${UP}/profiles`, {
    method: 'POST',
    headers: hdr(T.owner),
    body: JSON.stringify({ relation: 'father', firstName: `Demo-Father-${RUN}` }),
  })
).json()) as any;
const dad: string = prof.data.id;
await core`INSERT INTO rro_state (profile_id, current_state) VALUES (${dad}::uuid, 'reverse'::rro_state_value)
  ON CONFLICT (profile_id) DO UPDATE SET current_state = EXCLUDED.current_state`;

const LINES = [
  'City Diagnostics Laboratory',
  'Patient: Demo Father    Sample date: 01/09/2026',
  'Test Name                          Result   Unit     Reference Range',
  'HbA1c (Glycosylated Haemoglobin)   6.2      %        4.0 - 5.6',
  'Fasting Blood Sugar                104      mg/dL    70 - 100',
  'Insulin - Fasting                  14.2     uU/mL    2.6 - 24.9',
  'Fructosamine                       250      umol/L   205 - 285',
];
const doc = await PDFDocument.create();
const font = await doc.embedFont(StandardFonts.Courier);
const page = doc.addPage();
LINES.forEach((l, i) => page.drawText(l, { x: 30, y: 780 - i * 18, size: 10, font }));
const bytes = await doc.save();

const decl = (await (
  await fetch(`${AI}/profiles/${dad}/reports`, {
    method: 'POST',
    headers: hdr(T.owner),
    body: JSON.stringify({
      title: 'Demo HbA1c and glucose panel',
      fileName: 'demo-panel.pdf',
      fileSize: bytes.byteLength,
      mimeType: 'application/pdf',
      documentType: 'lab_report',
      reportedAt: '2026-09-01',
    }),
  })
).json()) as any;
const reportId: string = decl.data.report.id;
await fetch(decl.data.upload.url, {
  method: 'PUT',
  headers: decl.data.upload.headers,
  body: bytes,
});
await fetch(`${AI}/reports/${reportId}/complete`, { method: 'POST', headers: hdr(T.owner) });
let status = '';
for (let i = 0; i < 60 && status !== 'read'; i++) {
  await Bun.sleep(300);
  status = (
    (await (await fetch(`${AI}/reports/${reportId}`, { headers: hdr(T.owner) })).json()) as any
  )?.data?.processing_status;
}

const booked = await fetch(`${BOOKING}/bookings`, {
  method: 'POST',
  headers: hdr(T.owner, { 'X-Active-Profile-Id': dad }),
  body: JSON.stringify({
    providerId: DOCTOR,
    sessionType: 'consultation',
    startTime: new Date(Date.now() + 86_400_000).toISOString(),
    endTime: new Date(Date.now() + 90_000_000).toISOString(),
    timezone: 'Asia/Kolkata',
  }),
});

const out = {
  gatewaySwagger: `${GATEWAY.replace('/api/v1', '')}/docs`,
  serviceSwagger: `${AI}/docs`,
  profileId: dad,
  reportId,
  reportStatus: status,
  booked: booked.status === 201,
  tokens: T,
  validFor: '8 hours',
};
writeFileSync(OUT, JSON.stringify(out, null, 2));
console.log(JSON.stringify({ ...out, tokens: '(in file)' }, null, 2));
console.log('Tokens written to', OUT);
await core.end();
