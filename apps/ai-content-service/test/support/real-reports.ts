/**
 * Report-flow helpers for the ai-content e2e suites (testing improvement principle).
 *
 * Everything here calls the real routes with real login tokens: declare -> PUT the bytes to the
 * presigned URL -> complete -> the reader worker reads it. Nothing is inserted into a table.
 *
 * Import it AFTER the suite has pointed TEST_BASE_URL at user-provider (see the suites' headers),
 * because `testing/real-api.ts` reads that variable when it is first loaded:
 *
 *   const { ... } = await import('./support/real-reports.js');
 */
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { http, type Json, check, hmac } from '../../../../testing/real-api.js';

/** Marker the fake OCR reads as "nothing legible" — see report-reader/ocr.ts. */
export const UNREADABLE = 'LONGENY-TEST-UNREADABLE';

export async function pdf(pages: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of pages) {
    const page = doc.addPage();
    if (text) page.drawText(text, { x: 40, y: 700, size: 11, font });
  }
  return doc.save();
}

/** A 1x1 PNG: goes to OCR, so exactly one page is sent. */
export const ONE_PIXEL_PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  ),
  (c) => c.charCodeAt(0),
);

export interface Declared {
  id: string;
  url: string;
  headers: Record<string, string>;
  status: number;
  body: Json;
}

/** POST /profiles/:profileId/reports. `base` is the gateway API root or the ai-content root. */
export async function declareReport(
  base: string,
  token: string | null,
  profileId: string,
  bytes: Uint8Array,
  mimeType: string,
  extra: Record<string, unknown> = {},
): Promise<Declared> {
  const r = await http(
    'POST',
    `/profiles/${profileId}/reports`,
    token,
    {
      title: 'Report',
      fileName: 'report.bin',
      fileSize: bytes.byteLength,
      mimeType,
      documentType: 'lab_report',
      ...extra,
    },
    base,
  );
  return {
    id: r.body?.data?.report?.id,
    url: r.body?.data?.upload?.url,
    headers: r.body?.data?.upload?.headers,
    status: r.status,
    body: r.body,
  };
}

/** PUT the bytes to the presigned URL (S3 / LocalStack). Returns the HTTP status. */
export async function putBytes(
  d: Declared,
  bytes: Uint8Array,
  contentType = d.headers['Content-Type'],
): Promise<number> {
  if (!d.url?.startsWith('http://localhost') && !d.url?.startsWith('http://127.0.0.1')) {
    console.error('Upload link does not point at LocalStack — refusing to write to real AWS.');
    process.exit(1);
  }
  return (
    await fetch(d.url, {
      method: 'PUT',
      headers: { 'Content-Type': contentType as string },
      body: bytes,
    })
  ).status;
}

export const settled = (s: string) => s === 'read' || s === 'failed';

/** Poll GET /reports/:id until `done(processing_status)`. */
export async function waitReport(
  base: string,
  token: string,
  id: string,
  done: (s: string) => boolean = settled,
  ms = 15_000,
): Promise<Json> {
  const until = Date.now() + ms;
  let last: Json;
  while (Date.now() < until) {
    last = (await http('GET', `/reports/${id}`, token, undefined, base)).body?.data;
    if (last && done(last.processing_status)) return last;
    await Bun.sleep(250);
  }
  return last;
}

/** Declare, PUT, complete and wait until the reader has settled it. */
export async function uploadAndRead(
  base: string,
  token: string,
  profileId: string,
  bytes: Uint8Array,
  mimeType: string,
  extra: Record<string, unknown> = {},
) {
  const d = await declareReport(base, token, profileId, bytes, mimeType, extra);
  const put = await putBytes(d, bytes);
  const complete = await http('POST', `/reports/${d.id}/complete`, token, undefined, base);
  return {
    id: d.id,
    declared: d,
    put,
    complete,
    report: await waitReport(base, token, d.id),
  };
}

const NEXT_STAGE: Record<string, string> = {
  intake: 'reverse',
  reverse: 'restore',
  restore: 'optimise',
};
const STAGES = ['intake', 'reverse', 'restore', 'optimise'];

/**
 * Move a profile forward to `target` through user-provider's service-to-service route
 * `POST /internal/rro-state/transition` (HMAC-signed, source `clinician`) — the contract the
 * calling services use; the lead-physician confirm route needs a full classification and is
 * covered by rro-confirm.e2e. One valid step at a time, from the profile's current stage.
 */
export async function setStage(profileId: string, current: string, target: string) {
  let at = current;
  while (at !== target) {
    if (STAGES.indexOf(target) < STAGES.indexOf(at)) throw new Error(`cannot go back to ${target}`);
    const next = NEXT_STAGE[at] as string;
    const r = await hmac(
      'POST',
      '/internal/rro-state/transition',
      { profileId, toState: next, reason: 'test setup', source: 'clinician' },
      { service: 'ai-content-service' },
    );
    if (r.status !== 200)
      throw new Error(`stage ${at} -> ${next}: ${r.status} ${JSON.stringify(r.body)}`);
    at = next;
  }
  check(`profile moved to ${target} through the service route`, true);
}
