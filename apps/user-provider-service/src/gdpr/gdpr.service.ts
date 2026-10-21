import { NotFoundError } from '@longeny/errors';
import {
  type GdprClient,
  type GdprServiceErasure,
  type GdprSubject,
  type GdprTableReport,
  NIL_UUID,
  eraseWithRegistry,
  exportWithRegistry,
  registryDigest,
  retentionSummary,
  sha256Hex,
  summariseReports,
} from '@longeny/types';
import { createLogger, createServiceClient, decrypt } from '@longeny/utils';
import { and, eq, inArray, lte } from 'drizzle-orm';
import Redis from 'ioredis';
import { config, redisUrl } from '../config/index.js';
import { db, sqlClient } from '../db/index.js';
import {
  admin_actions,
  gdpr_erasure_certificate,
  gdpr_erasure_requests,
  profiles,
  providers,
  users,
} from '../db/schema.js';
import { CORE_REGISTRY } from './registry.js';

const logger = createLogger('user-provider:gdpr');
const client = sqlClient as unknown as GdprClient;

/** Who and what an export or erasure is about, assembled from the account. */
export interface SubjectContext {
  userId: string;
  credentialId: string;
  subject: GdprSubject;
}

export type Executor = 'subject' | 'admin' | 'system';

export interface CertificateView {
  id: string;
  request_id: string | null;
  subject_hash: string;
  executed_by: Executor;
  profile_count: number;
  services: Record<
    string,
    {
      tables: Record<string, { action: string; rows: number; remaining: number }>;
      objects_deleted: number;
      notes: string[];
      /** Tables kept under a retention period: clock, years, rows kept. Counts only. */
      retention?: Record<string, { clock: string; years: number; rows: number }>;
    }
  >;
  totals: { deleted: number; scrubbed: number; retained_rows: number };
  registry_digest: string;
  started_at: string;
  completed_at: string;
}

export interface EraseOutcome {
  already_erased: boolean;
  certificate: CertificateView;
}

type DownstreamName = 'ai_content' | 'booking' | 'payment' | 'auth';

/** `col_encrypted` becomes `col` (decrypted for the data subject's own export); a bad blob becomes null. */
function decryptRow(row: Record<string, unknown>, key: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(row)) {
    if (!name.endsWith('_encrypted')) {
      out[name] = value;
      continue;
    }
    const plain = name.slice(0, -'_encrypted'.length);
    if (typeof value !== 'string' || value === '') {
      out[plain] = null;
      continue;
    }
    try {
      const text = decrypt(value, key);
      try {
        out[plain] = JSON.parse(text);
      } catch {
        out[plain] = text;
      }
    } catch {
      // A blob written under a retired key must not fail the whole export.
      out[plain] = null;
    }
  }
  return out;
}

/**
 * GDPR export and erasure of a whole account, across every service (V-W14-1).
 *
 * This service owns profiles, so it is the orchestrator: it assembles the subject (account ids,
 * profile ids, provider id, emails) and hands it to ai-content, booking and payment; auth is
 * addressed by credential id. Everything is driven by the per-service registries
 * (`registry.ts` and its siblings); `docs/37-gdpr-export-erase.md` has the table of classes.
 *
 * Erasure order, and why:
 *   ai-content, booking, payment, auth first; this service LAST. The subject (profile ids) can only
 *   be rebuilt while this service still holds the profiles, so a failure anywhere leaves the
 *   account intact enough to retry; every step is idempotent. Per-service results are saved on the
 *   erasure request as they complete, so a retry does not lose the counts of the steps that passed.
 *   The local step is one transaction: the registry (children first), the certificate and the
 *   request's completion. Nothing is partially erased locally.
 */
export class GdprService {
  private redisClient: Redis | null = null;

  constructor(private readonly encryptionKey: string) {}

  // ── Subject ──────────────────────────────────────────────────────────────────────────────

  async buildSubject(userId: string): Promise<SubjectContext | null> {
    const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user) return null;
    const own = await db
      .select({ id: profiles.id, email: profiles.email })
      .from(profiles)
      .where(eq(profiles.account_user_id, userId));
    const provs = await db
      .select({ id: providers.id })
      .from(providers)
      .where(eq(providers.user_id, userId));
    const emails = new Set<string>([user.email.toLowerCase()]);
    for (const p of own) if (p.email) emails.add(p.email.toLowerCase());
    return {
      userId,
      credentialId: user.auth_id,
      subject: {
        profileIds: own.map((p) => p.id),
        accountIds: [...new Set([user.id, user.auth_id])],
        providerIds: provs.map((p) => p.id),
        emails: [...emails],
      },
    };
  }

  // ── Export ───────────────────────────────────────────────────────────────────────────────

  /** The core database's part of the export, decrypted for the data subject. */
  async exportLocal(subject: GdprSubject) {
    const tables = await exportWithRegistry(client, CORE_REGISTRY, subject);
    for (const t of Object.values(tables)) {
      if (t.rows) t.rows = t.rows.map((r) => decryptRow(r, this.encryptionKey));
    }
    return tables;
  }

  /** Everything every service holds about the account. A service that fails fails the export. */
  async exportAccount(userId: string) {
    const ctx = await this.buildSubject(userId);
    if (!ctx) throw new NotFoundError('User', userId);
    const body = { subject: ctx.subject };
    const peer = (base: string) =>
      createServiceClient('user-provider-service', base, config.HMAC_SECRET);

    const [local, aiContent, booking, payment, auth] = await Promise.all([
      this.exportLocal(ctx.subject),
      peer(config.AI_CONTENT_SERVICE_URL).post<{ data: { tables: unknown } }>(
        '/internal/gdpr/export',
        body,
      ),
      peer(config.BOOKING_SERVICE_URL).post<{ data: { tables: unknown } }>(
        '/internal/gdpr/export',
        body,
      ),
      peer(config.PAYMENT_SERVICE_URL).post<{ data: { tables: unknown } }>(
        '/internal/gdpr/export',
        body,
      ),
      peer(config.AUTH_SERVICE_URL).get<{ data: { registry?: { tables: unknown } } | null }>(
        `/internal/gdpr/user-data/${ctx.credentialId}`,
      ),
    ]);

    const services = {
      user_provider: { tables: local },
      ai_content: aiContent.data,
      booking: booking.data,
      payment: payment.data,
      auth: auth.data?.registry ?? { service: 'auth', tables: {} },
    };
    return {
      exported_at: new Date().toISOString(),
      user_id: userId,
      profile_ids: ctx.subject.profileIds,
      services,
      completeness: completeness(services),
    };
  }

  // ── Erase ────────────────────────────────────────────────────────────────────────────────

  /** The certificate of an account that was already erased, or null. */
  async certificateFor(userId: string): Promise<CertificateView | null> {
    const [row] = await db
      .select()
      .from(gdpr_erasure_certificate)
      .where(eq(gdpr_erasure_certificate.subject_hash, await sha256Hex(userId)))
      .limit(1);
    return row ? this.view(row) : null;
  }

  /**
   * Erase the account everywhere. Idempotent: an account that already has a certificate returns it
   * (`already_erased: true`) and touches nothing.
   */
  async eraseAccount(
    userId: string,
    opts: { executedBy: Executor; requestId?: string; adminUserId?: string; reason?: string },
  ): Promise<EraseOutcome> {
    const done = await this.certificateFor(userId);
    if (done) return { already_erased: true, certificate: done };

    const ctx = await this.buildSubject(userId);
    if (!ctx) throw new NotFoundError('User', userId);
    const startedAt = new Date();
    const subjectHash = await sha256Hex(userId);

    // The request row carries the per-service progress. An erasure with no request (an admin acting
    // at once, the signed internal call) gets one so a retry can resume.
    const request = await this.claimRequest(userId, opts.requestId, startedAt);
    const progress = (request.services_completed ?? {}) as Record<string, GdprServiceErasure>;

    try {
      const body = { subject: ctx.subject };
      const peer = (base: string) =>
        createServiceClient('user-provider-service', base, config.HMAC_SECRET);
      const steps: Array<[DownstreamName, () => Promise<GdprServiceErasure>]> = [
        [
          'ai_content',
          async () =>
            (
              await peer(config.AI_CONTENT_SERVICE_URL).post<{ data: GdprServiceErasure }>(
                '/internal/gdpr/erase',
                body,
              )
            ).data,
        ],
        [
          'booking',
          async () =>
            (
              await peer(config.BOOKING_SERVICE_URL).post<{ data: GdprServiceErasure }>(
                '/internal/gdpr/erase',
                body,
              )
            ).data,
        ],
        [
          'payment',
          async () =>
            (
              await peer(config.PAYMENT_SERVICE_URL).post<{ data: GdprServiceErasure }>(
                '/internal/gdpr/erase',
                body,
              )
            ).data,
        ],
        [
          'auth',
          async () => {
            const res = await peer(config.AUTH_SERVICE_URL).delete<{
              data: { deleted: boolean; tables?: GdprTableReport[] };
            }>(`/internal/gdpr/user-data/${ctx.credentialId}`);
            return { service: 'auth', tables: res.data.tables ?? [] };
          },
        ],
      ];
      for (const [name, run] of steps) {
        if (progress[name]) continue;
        progress[name] = await run();
        await db
          .update(gdpr_erasure_requests)
          .set({ services_completed: progress })
          .where(eq(gdpr_erasure_requests.id, request.id));
      }

      const exportsDeleted = await this.deleteExportFiles(userId);
      const certificate = await this.finishLocal(ctx, request.id, opts.executedBy, startedAt, {
        downstream: progress,
        exportsDeleted,
        subjectHash,
      });
      if (opts.adminUserId) {
        await db.insert(admin_actions).values({
          admin_id: opts.adminUserId,
          action_type: 'delete_user',
          target_type: 'user',
          target_id: userId,
          details: { certificate_id: certificate.id, gdpr: true },
          reason: opts.reason ?? 'GDPR erasure',
        });
      }
      const purged = await this.purgeRedis(ctx.subject.accountIds).catch((error) => {
        logger.warn({ error }, 'Redis purge failed (counters expire on their own within a minute)');
        return -1;
      });
      logger.info(
        { certificateId: certificate.id, redisKeysDeleted: purged },
        'GDPR erasure of the account completed',
      );
      return { already_erased: false, certificate };
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 500) : 'unknown error';
      await db
        .update(gdpr_erasure_requests)
        .set({ last_error: message, status: 'processing' })
        .where(eq(gdpr_erasure_requests.id, request.id));
      throw error;
    }
  }

  /**
   * Local-only erasure: the core database and nothing else, no certificate. This is what
   * `DELETE /internal/gdpr/user-data/:userId` has always meant ("the erasure job's call") and it
   * stays that; the complete erasure is `eraseAccount`.
   */
  async eraseLocal(userId: string) {
    const ctx = await this.buildSubject(userId);
    if (!ctx) throw new NotFoundError('User', userId);
    const reports = await client.begin(async (tx) => {
      await tx.unsafe('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [
        `gdpr:core:${userId}`,
      ]);
      return eraseWithRegistry(tx, CORE_REGISTRY, ctx.subject);
    });
    const exportsDeleted = await this.deleteExportFiles(userId);
    await this.purgeRedis(ctx.subject.accountIds).catch(() => -1);
    return {
      tables: reports,
      exports_deleted: exportsDeleted,
      profiles_erased: ctx.subject.profileIds.length,
    };
  }

  /** Execute every request whose grace period has ended (the daily timer's call). */
  async scan(asOf: Date, onlyUserId?: string) {
    const due = await db
      .select()
      .from(gdpr_erasure_requests)
      .where(
        and(
          inArray(gdpr_erasure_requests.status, ['pending', 'processing']),
          lte(gdpr_erasure_requests.grace_period_ends, asOf),
          ...(onlyUserId ? [eq(gdpr_erasure_requests.user_id, onlyUserId)] : []),
        ),
      );
    const result: {
      as_of: string;
      evaluated: number;
      erased: number;
      failed: number;
      retention_purged?: number;
    } = { as_of: asOf.toISOString(), evaluated: due.length, erased: 0, failed: 0 };
    for (const r of due) {
      try {
        await this.eraseAccount(r.user_id, { executedBy: 'system', requestId: r.id });
        result.erased++;
      } catch (error) {
        result.failed++;
        logger.error(
          { requestId: r.id, error: error instanceof Error ? error.message : String(error) },
          'Scheduled erasure failed; it will be retried',
        );
      }
    }
    // The retention sweep is account-independent: a replay for one account does not run it.
    if (!onlyUserId) {
      try {
        result.retention_purged = (await this.purgeExpiredClinicalRecords(asOf)).deleted;
      } catch (error) {
        logger.error(
          { error: error instanceof Error ? error.message : String(error) },
          'Clinical record retention purge failed; it will be retried',
        );
      }
    }
    return result;
  }

  /**
   * Delete the clinical records of erased patients whose retention period has ended: rows marked
   * `anonymised_at` (patient link already replaced) written more than CLINICAL_RECORD_RETENTION_YEARS
   * before `asOf`. Goes through the privileged function, by row id. Counts only.
   */
  async purgeExpiredClinicalRecords(asOf: Date) {
    const years = config.CLINICAL_RECORD_RETENTION_YEARS;
    const tables: Record<string, number> = {};
    let deleted = 0;
    for (const entry of CORE_REGISTRY) {
      if (entry.retention !== 'clinical') continue;
      // Table names come from the registry, never from input.
      const rows = await client.unsafe(
        `SELECT id::text AS id FROM "${entry.table}"
          WHERE anonymised_at IS NOT NULL AND created_at < $1::timestamptz - make_interval(years => $2::int)`,
        [asOf.toISOString(), years],
      );
      let n = 0;
      if (rows.length > 0) {
        const res = await client.unsafe(
          'SELECT gdpr_privileged_apply($1::text, $2::text, $3::text, $4::text[], NULL::jsonb) AS n',
          ['delete', entry.table, 'id', rows.map((r) => String(r.id))],
        );
        n = Number(res[0]?.n ?? 0);
      }
      tables[entry.table] = n;
      deleted += n;
    }
    return { as_of: asOf.toISOString(), retention_years: years, deleted, tables };
  }

  // ── Steps ────────────────────────────────────────────────────────────────────────────────

  private async claimRequest(userId: string, requestId: string | undefined, now: Date) {
    if (requestId) {
      const [row] = await db
        .select()
        .from(gdpr_erasure_requests)
        .where(eq(gdpr_erasure_requests.id, requestId))
        .limit(1);
      if (row) {
        await db
          .update(gdpr_erasure_requests)
          .set({ status: 'processing', last_error: null })
          .where(eq(gdpr_erasure_requests.id, row.id));
        return row;
      }
    }
    const [open] = await db
      .select()
      .from(gdpr_erasure_requests)
      .where(
        and(
          eq(gdpr_erasure_requests.user_id, userId),
          inArray(gdpr_erasure_requests.status, ['pending', 'processing']),
        ),
      )
      .limit(1);
    if (open) {
      await db
        .update(gdpr_erasure_requests)
        .set({ status: 'processing', last_error: null })
        .where(eq(gdpr_erasure_requests.id, open.id));
      return open;
    }
    const [created] = await db
      .insert(gdpr_erasure_requests)
      .values({ user_id: userId, status: 'processing', grace_period_ends: now })
      .returning();
    if (!created) throw new Error('could not record the erasure request');
    return created;
  }

  /** The local step: registry erase, certificate and request completion in ONE transaction. */
  private async finishLocal(
    ctx: SubjectContext,
    requestId: string,
    executedBy: Executor,
    startedAt: Date,
    extra: {
      downstream: Record<string, GdprServiceErasure>;
      exportsDeleted: number;
      subjectHash: string;
    },
  ): Promise<CertificateView> {
    const digest = await registryDigest(CORE_REGISTRY);
    const completedAt = new Date();
    const row = await client.begin(async (tx) => {
      await tx.unsafe('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [
        `gdpr:core:${ctx.userId}`,
      ]);
      const local = await eraseWithRegistry(tx, CORE_REGISTRY, ctx.subject);
      const services: CertificateView['services'] = {
        user_provider: {
          tables: summariseReports(local),
          objects_deleted: extra.exportsDeleted,
          notes: [],
          retention: retentionSummary(CORE_REGISTRY, local, {
            clinical: config.CLINICAL_RECORD_RETENTION_YEARS,
            financial: 0,
          }),
        },
      };
      for (const [name, rep] of Object.entries(extra.downstream)) {
        services[name] = {
          tables: summariseReports(rep.tables),
          objects_deleted: rep.objects_deleted ?? 0,
          notes: rep.notes ?? [],
          ...(rep.retention ? { retention: rep.retention } : {}),
        };
      }
      const inserted = await tx.unsafe(
        `INSERT INTO gdpr_erasure_certificate
           (request_id, subject_hash, executed_by, profile_count, report, registry_digest, started_at, completed_at)
         VALUES ($1, $2, $3, $4, $5::text::jsonb, $6, $7::timestamptz, $8::timestamptz)
         ON CONFLICT (subject_hash) DO NOTHING
         RETURNING *`,
        [
          requestId,
          extra.subjectHash,
          executedBy,
          ctx.subject.profileIds.length,
          JSON.stringify({ services, totals: totalsOf(services) }),
          digest,
          startedAt.toISOString(),
          completedAt.toISOString(),
        ],
      );
      if (inserted.length === 0) {
        // A concurrent erasure of the same account won; return its certificate.
        const existing = await tx.unsafe(
          'SELECT * FROM gdpr_erasure_certificate WHERE subject_hash = $1',
          [extra.subjectHash],
        );
        return existing[0];
      }
      await tx.unsafe(
        `UPDATE gdpr_erasure_requests
            SET status = 'completed', completed_at = $2::timestamptz, certificate_id = $3, executed_by = $4,
                user_id = $5::uuid, services_completed = $6::text::jsonb, last_error = NULL
          WHERE id = $1`,
        [
          requestId,
          completedAt.toISOString(),
          inserted[0].id,
          executedBy,
          NIL_UUID,
          JSON.stringify(
            Object.fromEntries(
              Object.entries(services).map(([k, v]) => [
                k,
                { tables: Object.keys(v.tables).length },
              ]),
            ),
          ),
        ],
      );
      return inserted[0];
    });
    return this.view(row as typeof gdpr_erasure_certificate.$inferSelect);
  }

  private view(row: typeof gdpr_erasure_certificate.$inferSelect): CertificateView {
    const report = row.report as {
      services: CertificateView['services'];
      totals: CertificateView['totals'];
    };
    return {
      id: row.id,
      request_id: row.request_id,
      subject_hash: row.subject_hash,
      executed_by: row.executed_by as Executor,
      profile_count: row.profile_count,
      services: report.services,
      totals: report.totals,
      registry_digest: row.registry_digest,
      started_at: new Date(row.started_at).toISOString(),
      completed_at: new Date(row.completed_at).toISOString(),
    };
  }

  /** The exported files of this account in the exports bucket (`gdpr-exports/<userId>/`). */
  private async deleteExportFiles(userId: string): Promise<number> {
    const { S3Client, ListObjectsV2Command, DeleteObjectCommand } = await import(
      '@aws-sdk/client-s3'
    );
    const s3 = new S3Client({
      region: config.AWS_REGION,
      endpoint: config.AWS_ENDPOINT_URL,
      forcePathStyle: true,
      credentials: {
        accessKeyId: config.AWS_ACCESS_KEY_ID,
        secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
      },
    });
    let deleted = 0;
    let token: string | undefined;
    try {
      do {
        const page = await s3.send(
          new ListObjectsV2Command({
            Bucket: config.S3_EXPORTS_BUCKET,
            Prefix: `gdpr-exports/${userId}/`,
            ContinuationToken: token,
          }),
        );
        for (const object of page.Contents ?? []) {
          if (!object.Key) continue;
          await s3.send(
            new DeleteObjectCommand({ Bucket: config.S3_EXPORTS_BUCKET, Key: object.Key }),
          );
          deleted++;
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
    } catch (error) {
      // A bucket that was never created has nothing of ours in it.
      if ((error as { name?: string }).name === 'NoSuchBucket') return 0;
      throw error;
    }
    return deleted;
  }

  /**
   * Redis keys that carry an account id: request counters and the recommendation cache. The one key
   * left on purpose is `user_invalidated_before:<credentialId>`: it is what makes the access tokens
   * issued so far stop working, and it expires by itself after the 15 minute token life.
   */
  private async purgeRedis(accountIds: string[]): Promise<number> {
    this.redisClient ??= new Redis(redisUrl, { maxRetriesPerRequest: 1, lazyConnect: false });
    const redis = this.redisClient;
    let deleted = 0;
    for (const id of accountIds) {
      for (const pattern of [`ratelimit:*:account:${id}`, `recommendations:${id}:*`]) {
        let cursor = '0';
        do {
          const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
          cursor = next;
          if (keys.length > 0) deleted += await redis.del(...keys);
        } while (cursor !== '0');
      }
    }
    return deleted;
  }
}

function totalsOf(services: CertificateView['services']): CertificateView['totals'] {
  const totals = { deleted: 0, scrubbed: 0, retained_rows: 0 };
  for (const s of Object.values(services)) {
    for (const t of Object.values(s.tables)) {
      if (t.action.includes('deleted')) totals.deleted += t.rows;
      else if (t.action.includes('scrubbed')) totals.scrubbed += t.rows;
      if (t.action.includes('retained')) totals.retained_rows += t.remaining;
    }
  }
  return totals;
}

/** What the export holds and what it leaves out, so a reader can see it is complete. */
function completeness(services: Record<string, unknown>) {
  const tables: Record<string, Record<string, { count: number; note?: string }>> = {};
  let rowsTotal = 0;
  let tablesWithRows = 0;
  const excluded: Array<{ service: string; table: string; reason: string }> = [];
  for (const [name, svc] of Object.entries(services)) {
    const t = (
      svc as { tables?: Record<string, { count: number; rows?: unknown[]; note?: string }> }
    ).tables;
    tables[name] = {};
    for (const [table, entry] of Object.entries(t ?? {})) {
      tables[name][table] = { count: entry.count, ...(entry.note ? { note: entry.note } : {}) };
      rowsTotal += entry.count;
      if (entry.count > 0) tablesWithRows++;
      if (!entry.rows) {
        excluded.push({
          service: name,
          table,
          reason: entry.note ?? 'counted, not listed',
        });
      }
    }
  }
  return {
    tables_listed: Object.values(tables).reduce((n, t) => n + Object.keys(t).length, 0),
    tables_with_rows: tablesWithRows,
    rows_total: rowsTotal,
    counted_not_listed: excluded,
  };
}

/** The one instance the services and controllers share. */
export const gdprService = new GdprService(config.ENCRYPTION_KEY);
