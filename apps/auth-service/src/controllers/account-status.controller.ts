import { BadRequestError, NotFoundError } from '@longeny/errors';
import { uuidSchema } from '@longeny/validators';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { credentials } from '../db/schema.js';
import { createAuditLog } from '../services/audit.service.js';
import { invalidateAllUserTokens, revokeAllSessions } from '../services/token.service.js';

const bodySchema = z.object({
  status: z.enum(['active', 'suspended', 'deactivated']),
  reason: z.string().max(500).optional(),
});

/**
 * PUT /internal/auth/credentials/:credentialId/status (HMAC)
 *
 * The one way an account is disabled or re-enabled across the platform (V-W14-2).
 *
 * Before this existed the admin console's "suspend / deactivate user" wrote only the
 * user-provider `users.status` column. The credential here never changed, so a suspended user
 * could still log in, keep refreshing, and use the access token already in hand: found by the
 * cross-service matrix. Disabling now (1) sets the credential status, which `login`, `refresh` and
 * Google sign-in refuse, (2) ends every session so no refresh token survives, and (3) invalidates
 * every access token issued so far (every service checks `user_invalidated_before`), so the
 * effect is immediate, not "from the next login".
 *
 * Re-enabling restores `active` (or `pending_verification` when the email was never verified).
 * Idempotent.
 */
export async function handleSetCredentialStatus({ params, body, request }: any) {
  const id = uuidSchema.safeParse(params.credentialId);
  if (!id.success) throw new BadRequestError('Credential id must be a UUID');
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) throw new BadRequestError('status must be active, suspended or deactivated');

  const [credential] = await db
    .select({
      id: credentials.id,
      status: credentials.status,
      email_verified: credentials.email_verified,
    })
    .from(credentials)
    .where(eq(credentials.id, id.data))
    .limit(1);
  if (!credential) throw new NotFoundError('Credential', id.data);

  const next =
    parsed.data.status === 'active'
      ? credential.email_verified
        ? 'active'
        : 'pending_verification'
      : parsed.data.status;

  await db
    .update(credentials)
    .set({ status: next, updated_at: new Date() })
    .where(eq(credentials.id, credential.id));

  if (parsed.data.status !== 'active') {
    await revokeAllSessions(credential.id);
    await invalidateAllUserTokens(credential.id, { includeCurrentSecond: true });
  }

  await createAuditLog({
    credentialId: credential.id,
    eventType: parsed.data.status === 'active' ? 'user.account.enabled' : 'user.account.disabled',
    ipAddress: 'internal',
    userAgent: request.headers.get('X-Service-Name') ?? undefined,
    action: 'set_status',
    result: 'success',
    purpose: 'account_administration',
    metadata: { previous: credential.status, status: next, reason: parsed.data.reason },
  });

  return {
    success: true,
    data: { credentialId: credential.id, previousStatus: credential.status, status: next },
    meta: { timestamp: new Date().toISOString() },
  };
}
