/**
 * G74: a reassessment trigger that is not delivered leaves an audit row (and never raises).
 * Real components: the real HMAC service client and the real database. The unreachable
 * user-provider is a dead local port; the unhealthy one is a real local HTTP server answering 503;
 * the success path against the real HMAC route is covered by change-team-outcome-review.e2e.
 * The target is passed explicitly, so no process.env leaks between files.
 * phi_access_log is append-only, so these rows (fresh random ids) stay behind by design.
 *
 *   set -a; source .env; set +a; bun test test/reassessment-trigger-failure.test.ts
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { and, eq } from 'drizzle-orm';
import { db } from '../src/db/index.js';
import { phi_access_log } from '../src/db/schema.js';
import {
  TRIGGER_ACTOR,
  TRIGGER_FAILED_ACTION,
  notifyReportRead,
} from '../src/services/rro/reassessment-client.js';

const rows = (documentId: string) =>
  db
    .select()
    .from(phi_access_log)
    .where(
      and(
        eq(phi_access_log.resource_id, documentId),
        eq(phi_access_log.action, TRIGGER_FAILED_ACTION),
      ),
    );

const servers: Array<{ stop: (force?: boolean) => void }> = [];
afterAll(() => {
  for (const s of servers) s.stop(true);
});

describe('reassessment trigger failure visibility', () => {
  test('an unreachable user-provider: resolves false and writes one audit row', async () => {
    const profile = crypto.randomUUID();
    const doc = crypto.randomUUID();
    // Port 1 on loopback: nothing listens, the connection is refused.
    const ok = await notifyReportRead(profile, doc, { baseUrl: 'http://127.0.0.1:1', secret: 'x' });
    expect(ok).toBe(false);
    const found = await rows(doc);
    expect(found).toHaveLength(1);
    const row = found[0];
    expect(row?.actor_id).toBe(TRIGGER_ACTOR);
    expect(row?.profile_id).toBe(profile);
    expect(row?.resource_type).toBe('document');
    expect(row?.success).toBe(false);
    expect(row?.status_code).toBe(0);
    expect(row?.purpose).toBe('reassessment_trigger:network');
  });

  test('a non-2xx answer: the status is recorded, the reply body is not', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response('patient Jane Doe has diabetes', { status: 503 }),
    });
    servers.push(server);
    const profile = crypto.randomUUID();
    const doc = crypto.randomUUID();
    const ok = await notifyReportRead(profile, doc, {
      baseUrl: `http://127.0.0.1:${server.port}`,
      secret: 'x',
    });
    expect(ok).toBe(false);
    const found = await rows(doc);
    expect(found).toHaveLength(1);
    expect(found[0]?.status_code).toBe(503);
    expect(found[0]?.purpose).toBe('reassessment_trigger:http_503');
    expect(JSON.stringify(found[0])).not.toContain('Jane');
  });

  test('a delivered trigger writes no failure row', async () => {
    const server = Bun.serve({ port: 0, fetch: () => Response.json({ success: true, data: {} }) });
    servers.push(server);
    const doc = crypto.randomUUID();
    const ok = await notifyReportRead(crypto.randomUUID(), doc, {
      baseUrl: `http://127.0.0.1:${server.port}`,
      secret: 'x',
    });
    expect(ok).toBe(true);
    expect(await rows(doc)).toHaveLength(0);
  });
});
