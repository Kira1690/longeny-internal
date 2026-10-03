/**
 * Sets up a live demo of Week 9 on the dev server's Swagger.
 *
 * Registers two REAL accounts through the gateway (owner, stranger), adds the owner's
 * father, and uploads three real lab reports that go through real S3 + Textract.
 * Nothing is extracted: the demo does that live. Everything is left in place; remove it with
 *   bun run scripts/w9-server-demo-fixture.ts --cleanup
 *
 * On the server, from apps/ai-content-service (needs ../../.env sourced and /tmp/w9 from
 * test/live/make-biomarker-reports.py):
 *   GATEWAY_URL=http://localhost:4001 bun run ../../scripts/w9-server-demo-fixture.ts
 */
import crypto from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { DeleteObjectsCommand, S3Client } from '@aws-sdk/client-s3';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import postgres from 'postgres';

const API = `${process.env.GATEWAY_URL ?? 'http://localhost:4001'}/api/v1`;
const DIR = process.env.W9_DIR ?? '/tmp/w9';
const OUT = process.env.DEMO_OUT ?? '/tmp/w9-demo.json';
const SPECS: Record<string, any> = JSON.parse(readFileSync(`${DIR}/reports.json`, 'utf8'));

async function j(method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

if (process.argv.includes('--cleanup')) {
  if (!existsSync(OUT)) throw new Error(`no ${OUT}`);
  const d = JSON.parse(readFileSync(OUT, 'utf8'));
  const sql = postgres(process.env.AI_CONTENT_DATABASE_URL as string, { max: 1 });
  const docs = await sql<{ id: string; file_key: string }[]>`
    SELECT id, file_key FROM documents WHERE profile_id = ${d.profileId}`;
  const bucket = process.env.S3_DOCUMENTS_BUCKET;
  if (bucket && docs.length) {
    await new S3Client({ region: process.env.AWS_REGION ?? 'ap-south-1' }).send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: { Objects: docs.map((x) => ({ Key: x.file_key })) },
      }),
    );
  }
  for (const t of [
    'biomarker_readings',
    'report_pages',
    'document_versions',
    'document_access',
    'document_access_log',
    'document_tags',
  ]) {
    await sql`DELETE FROM ${sql(t)} WHERE document_id IN (SELECT id FROM documents WHERE profile_id = ${d.profileId})`.catch(
      () => {},
    );
  }
  await sql`DELETE FROM documents WHERE profile_id = ${d.profileId}`;
  console.log(`removed ${docs.length} reports (rows, S3 objects). Accounts and profiles remain.`);
  await sql.end();
  process.exit(0);
}

const RUN = crypto.randomBytes(3).toString('hex');
const PASSWORD = `Demo!${crypto.randomBytes(5).toString('hex')}Aa1`;

async function account(name: string) {
  const email = `w9demo-${name}-${RUN}@longeny.test`;
  const r = await j('POST', '/auth/register', {
    email,
    password: PASSWORD,
    firstName: 'W9 Demo',
    lastName: name,
  });
  if (r.status !== 200 && r.status !== 201)
    throw new Error(`register ${name}: ${JSON.stringify(r.body)}`);
  return { email, token: r.body.data.accessToken as string, authId: r.body.data.user.id as string };
}

async function pdf(spec: any): Promise<{ bytes: Uint8Array; mime: string; name: string }> {
  if (spec.kind === 'png')
    return {
      bytes: new Uint8Array(readFileSync(`${DIR}/${spec.pages[0].png}`)),
      mime: 'image/png',
      name: 'report.png',
    };
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Courier);
  for (const p of spec.pages) {
    const page = doc.addPage();
    if (p.type === 'text') {
      p.lines.forEach((l: string, i: number) =>
        page.drawText(l, { x: 30, y: 810 - i * 14, size: 10, font }),
      );
    } else {
      const img = await doc.embedPng(readFileSync(`${DIR}/${p.png}`));
      const w = 555;
      const h = (img.height / img.width) * w;
      page.drawImage(img, { x: 20, y: 842 - 20 - h, width: w, height: h });
    }
  }
  return { bytes: await doc.save(), mime: 'application/pdf', name: 'report.pdf' };
}

const owner = await account('owner');
const stranger = await account('stranger');
const prof = await j(
  'POST',
  '/profiles',
  { relation: 'father', firstName: `Dad-${RUN}` },
  owner.token,
);
const profileId = prof.body.data.id as string;

const picks: [string, string][] = [
  ['A_text', 'Text-layer PDF: the rule-based parser reads it, no model'],
  ['B_scanned', 'Scanned PDF: Textract OCR, then the parser'],
  ['D_hard', 'Narrative layout: the parser cannot read it, so Sonnet does'],
];
const reports: any[] = [];
for (const [key, why] of picks) {
  const spec = SPECS[key];
  const f = await pdf(spec);
  const d = await j(
    'POST',
    `/profiles/${profileId}/reports`,
    {
      title: `${spec.title} (demo ${RUN})`,
      fileName: f.name,
      fileSize: f.bytes.byteLength,
      mimeType: f.mime,
      documentType: 'lab_report',
      reportedAt: '2026-09-01',
    },
    owner.token,
  );
  const id = d.body.data.report.id as string;
  await fetch(d.body.data.upload.url, {
    method: 'PUT',
    headers: d.body.data.upload.headers,
    body: f.bytes,
  });
  await j('POST', `/reports/${id}/complete`, undefined, owner.token);
  let status = '';
  for (let i = 0; i < 100 && status !== 'read' && status !== 'failed'; i++) {
    await Bun.sleep(1500);
    status = (await j('GET', `/reports/${id}`, undefined, owner.token)).body?.data
      ?.processing_status;
  }
  reports.push({ key, reportId: id, title: spec.title, why, status, truth: spec.truth });
  console.log(key, id, status);
  await Bun.sleep(1200);
}

writeFileSync(
  OUT,
  JSON.stringify({ run: RUN, password: PASSWORD, owner, stranger, profileId, reports }, null, 2),
);
console.log(`wrote ${OUT}`);
