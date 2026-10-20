/**
 * Which reading a marker is tiered on when two share the same effective time (G115).
 * Rule: newest `measured_at` wins; on an exact tie CONFIRMED beats proposed, whichever was
 * inserted first; a strictly newer proposed reading still beats an older confirmed one.
 *
 * REAL Postgres, the real `ReadingsService.latestPerMarker` (the query behind
 * GET /profiles/:id/benchmarks). Direct INSERTs into biomarker_readings are an ORDERING
 * PROBE: the extraction flow cannot be made to emit two readings with an identical
 * timestamp on demand. The `documents` parent row is also inserted directly. Rows are
 * deleted by id in afterAll.
 *
 *   set -a; source .env; set +a; bun test apps/ai-content-service/test/readings-tie-order.test.ts
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { inArray } from 'drizzle-orm';
import { db } from '../src/db/index.js';
import { biomarker_readings, documents } from '../src/db/schema.js';
import { ReadingsService } from '../src/services/readings.service.js';

const OWNER = crypto.randomUUID();
const docs: string[] = [];
const T = new Date('2026-09-01T08:30:00.000Z');
const LATER = new Date('2026-09-02T08:30:00.000Z');

async function profileWithDoc(): Promise<{ profile: string; doc: string }> {
  const doc = crypto.randomUUID();
  const profile = crypto.randomUUID();
  docs.push(doc);
  await db.insert(documents).values({
    id: doc,
    owner_id: OWNER,
    owner_type: 'user',
    profile_id: profile,
    document_type: 'lab_report',
    title: 'tie-order probe',
    file_key: `test/${doc}.pdf`,
    file_name: 'test.pdf',
    file_size: 1n,
    mime_type: 'application/pdf',
    rro_state_at_upload: 'reverse',
    processing_status: 'read',
    page_count: 1,
  });
  return { profile, doc };
}

async function put(
  profile: string,
  doc: string,
  status: 'proposed' | 'confirmed',
  measuredAt: Date,
  value: string,
): Promise<string> {
  const [row] = await db
    .insert(biomarker_readings)
    .values({
      profile_id: profile,
      document_id: doc,
      printed_name: 'Ferritin',
      marker_code: 'ferritin',
      raw_value: value,
      value,
      unit: 'ng/mL',
      measured_at: measuredAt,
      status,
      entry_method: 'manual',
      created_by_auth_id: OWNER,
      ...(status === 'confirmed' ? { reviewed_by_auth_id: OWNER, reviewed_at: new Date() } : {}),
    })
    .returning({ id: biomarker_readings.id });
  if (!row) throw new Error('insert failed');
  return row.id;
}

afterAll(async () => {
  if (docs.length === 0) return;
  await db.delete(biomarker_readings).where(inArray(biomarker_readings.document_id, docs));
  await db.delete(documents).where(inArray(documents.id, docs));
});

describe('latest reading per marker, tie on measured_at', () => {
  test('confirmed wins when inserted first', async () => {
    const { profile, doc } = await profileWithDoc();
    const c = await put(profile, doc, 'confirmed', T, '50');
    await put(profile, doc, 'proposed', T, '60');
    const { latest } = await ReadingsService.latestPerMarker(profile);
    expect(latest.get('ferritin')?.id).toBe(c);
  });

  test('confirmed wins when inserted last', async () => {
    const { profile, doc } = await profileWithDoc();
    await put(profile, doc, 'proposed', T, '60');
    const c = await put(profile, doc, 'confirmed', T, '50');
    const { latest } = await ReadingsService.latestPerMarker(profile);
    expect(latest.get('ferritin')?.id).toBe(c);
  });

  test('a strictly newer proposed reading still wins', async () => {
    const { profile, doc } = await profileWithDoc();
    await put(profile, doc, 'confirmed', T, '50');
    const p = await put(profile, doc, 'proposed', LATER, '60');
    const { latest } = await ReadingsService.latestPerMarker(profile);
    expect(latest.get('ferritin')?.id).toBe(p);
  });

  test('same status, same time: the answer is stable across calls', async () => {
    const { profile, doc } = await profileWithDoc();
    await put(profile, doc, 'confirmed', T, '50');
    await put(profile, doc, 'confirmed', T, '55');
    const a = await ReadingsService.latestPerMarker(profile);
    const b = await ReadingsService.latestPerMarker(profile);
    expect(a.latest.get('ferritin')?.id).toBe(b.latest.get('ferritin')?.id);
  });
});
