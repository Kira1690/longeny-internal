import { BadRequestError, NotFoundError } from '@longeny/errors';
import { uuidSchema } from '@longeny/validators';
import { eq } from 'drizzle-orm';
import type { ZodTypeAny, z } from 'zod';
import { db } from '../db/index.js';
import { data_export_requests, gdpr_erasure_requests, users } from '../db/schema.js';
import type { GdprService } from '../gdpr/gdpr.service.js';
import {
  adminGdprEraseSchema,
  gdprErasureScanSchema,
  gdprInternalEraseSchema,
  gdprRetentionPurgeSchema,
} from '../validators/index.js';

function parse<S extends ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  const parsed = schema.safeParse(value ?? {});
  if (!parsed.success) {
    throw new BadRequestError('Request validation failed', 'VALIDATION_ERROR', {
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return parsed.data;
}

function userIdParam(params: { userId?: string; id?: string }): string {
  const id = params.userId ?? params.id;
  if (!uuidSchema.safeParse(id).success) throw new BadRequestError('The user id must be a UUID');
  return id as string;
}

/** GDPR export and erasure of a whole account across services (V-W14-1, docs/37). */
export class GdprController {
  constructor(private readonly gdpr: GdprService) {}

  // ── The account holder ──

  /** POST /users/me/data-export/complete */
  completeExport = async ({ store }: { store: { userId: string } }) => {
    const [user] = await db.select().from(users).where(eq(users.auth_id, store.userId)).limit(1);
    if (!user) throw new NotFoundError('User');
    const data = await this.gdpr.exportAccount(user.id);
    // The audit trail of subject access requests (best effort: the export is the answer).
    await db
      .insert(data_export_requests)
      .values({
        user_id: user.id,
        export_type: 'dsar',
        status: 'completed',
        completed_at: new Date(),
      })
      .catch(() => {});
    return { success: true, data };
  };

  // ── An admin ──

  /** POST /users/:id/gdpr-erase */
  adminErase = async ({
    params,
    body,
    store,
    set,
  }: {
    params: { id: string };
    body: unknown;
    store: { userId: string };
    set: { status?: number | string };
  }) => {
    const targetId = userIdParam(params);
    const input = parse(adminGdprEraseSchema, body);
    const [target] = await db.select().from(users).where(eq(users.id, targetId)).limit(1);
    if (!target) throw new NotFoundError('User');
    const [admin] = await db.select().from(users).where(eq(users.auth_id, store.userId)).limit(1);
    if (!admin) throw new NotFoundError('Admin account');

    if (!input.immediate) {
      const existing = await this.gdpr.certificateFor(targetId);
      if (existing) return { success: true, data: { already_erased: true, certificate: existing } };
      const grace = new Date();
      grace.setDate(grace.getDate() + 30);
      const [request] = await db
        .insert(gdpr_erasure_requests)
        .values({ user_id: targetId, status: 'pending', grace_period_ends: grace })
        .returning();
      set.status = 201;
      return { success: true, data: { request, scheduled: true } };
    }
    const outcome = await this.gdpr.eraseAccount(targetId, {
      executedBy: 'admin',
      adminUserId: admin.id,
      reason: input.reason,
    });
    return { success: true, data: outcome };
  };

  // ── Service to service (HMAC) ──

  /** GET /internal/gdpr/subject/:userId */
  subject = async ({ params }: { params: { userId: string } }) => {
    const ctx = await this.gdpr.buildSubject(userIdParam(params));
    if (!ctx) throw new NotFoundError('User');
    return { success: true, data: ctx.subject };
  };

  /** GET /internal/gdpr/accounts/:userId/export */
  exportAccount = async ({ params }: { params: { userId: string } }) => ({
    success: true,
    data: await this.gdpr.exportAccount(userIdParam(params)),
  });

  /** POST /internal/gdpr/accounts/:userId/erase */
  eraseAccount = async ({ params, body }: { params: { userId: string }; body: unknown }) => {
    const input = parse(gdprInternalEraseSchema, body);
    const outcome = await this.gdpr.eraseAccount(userIdParam(params), {
      executedBy: input.executed_by,
    });
    return { success: true, data: outcome };
  };

  /** POST /internal/gdpr/retention-purge */
  retentionPurge = async ({ body }: { body: unknown }) => {
    const input = parse(gdprRetentionPurgeSchema, typeof body === 'object' ? body : {});
    return {
      success: true,
      data: await this.gdpr.purgeExpiredClinicalRecords(
        input.asOf ? new Date(input.asOf) : new Date(),
      ),
    };
  };

  /** POST /internal/gdpr/erasure-scan */
  scan = async ({ body }: { body: unknown }) => {
    const input = parse(gdprErasureScanSchema, typeof body === 'object' ? body : {});
    return {
      success: true,
      data: await this.gdpr.scan(input.asOf ? new Date(input.asOf) : new Date(), input.userId),
    };
  };
}
