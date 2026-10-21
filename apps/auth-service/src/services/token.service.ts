import crypto from 'node:crypto';
import { InvalidTokenError, UnauthorizedError } from '@longeny/errors';
import { sha256 } from '@longeny/utils';
import { and, eq } from 'drizzle-orm';
import type Redis from 'ioredis';
import jwt from 'jsonwebtoken';
import { config } from '../config/index.js';
import { db } from '../db/index.js';
import { credentials, sessions } from '../db/schema.js';
import { type ResolvedIdentity, resolveIdentity } from './identity.service.js';

let redis: Redis;

export function initTokenService(_prismaUnused: unknown, redisClient: Redis): void {
  redis = redisClient;
}

export interface AccessTokenPayload {
  sub: string;
  email: string;
  /** Highest-privilege role. Kept for consumers that read a single role. */
  role: string;
  /** Every role the credential holds. Authoritative for role checks. */
  roles: string[];
  permissions: string[];
  jti: string;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

/**
 * Parse a duration string like "15m", "7d", "1h" into seconds.
 */
function parseDuration(duration: string): number {
  const match = duration.match(/^(\d+)([smhd])$/);
  if (!match) return 900; // default 15m
  const value = Number.parseInt(match[1], 10);
  switch (match[2]) {
    case 's':
      return value;
    case 'm':
      return value * 60;
    case 'h':
      return value * 3600;
    case 'd':
      return value * 86400;
    default:
      return 900;
  }
}

/**
 * Generate a JWT access token and a random refresh token.
 * The refresh token's SHA-256 hash is stored in the sessions table.
 */
export async function generateTokenPair(
  credentialId: string,
  email: string,
  identity: ResolvedIdentity,
  ipAddress: string,
  userAgent?: string,
): Promise<TokenPair> {
  const jti = crypto.randomUUID();
  const accessExpiresIn = parseDuration(config.JWT_ACCESS_EXPIRY);
  const refreshExpiresIn = parseDuration(config.JWT_REFRESH_EXPIRY);

  const accessToken = jwt.sign(
    {
      sub: credentialId,
      email,
      role: identity.primaryRole,
      roles: identity.roles,
      permissions: identity.permissions,
      jti,
    },
    config.JWT_ACCESS_SECRET,
    { expiresIn: accessExpiresIn },
  );

  // Refresh token is a random 64-byte hex string
  const refreshToken = crypto.randomBytes(64).toString('hex');
  const refreshTokenHash = sha256(refreshToken);

  // Store session with refresh token hash
  await db.insert(sessions).values({
    credential_id: credentialId,
    refresh_token_hash: refreshTokenHash,
    ip_address: ipAddress,
    user_agent: userAgent,
    expires_at: new Date(Date.now() + refreshExpiresIn * 1000),
  });

  return {
    accessToken,
    refreshToken,
    expiresIn: accessExpiresIn,
  };
}

/**
 * Rotate refresh token with reuse detection.
 */
export async function rotateRefreshToken(
  oldRefreshToken: string,
  ipAddress: string,
  userAgent?: string,
): Promise<TokenPair> {
  const oldHash = sha256(oldRefreshToken);

  // Find the session by refresh token hash
  const [session] = await db
    .select()
    .from(sessions)
    .where(eq(sessions.refresh_token_hash, oldHash))
    .limit(1);

  if (!session) {
    throw new InvalidTokenError();
  }

  // Reuse detection: if session is already revoked, someone stole the token
  if (!session.is_active || session.revoked_at) {
    // Revoke ALL sessions for this user (token theft detected)
    await db
      .update(sessions)
      .set({ is_active: false, revoked_at: new Date() })
      .where(eq(sessions.credential_id, session.credential_id));
    throw new UnauthorizedError('Token reuse detected. All sessions revoked for security.');
  }

  // Check if session has expired
  if (session.expires_at < new Date()) {
    await db
      .update(sessions)
      .set({ is_active: false, revoked_at: new Date() })
      .where(eq(sessions.id, session.id));
    throw new InvalidTokenError();
  }

  // Revoke the old session
  await db
    .update(sessions)
    .set({ is_active: false, revoked_at: new Date() })
    .where(eq(sessions.id, session.id));

  // Get credential with role and permissions
  const [credential] = await db
    .select()
    .from(credentials)
    .where(eq(credentials.id, session.credential_id))
    .limit(1);

  // A suspended or deactivated account cannot mint new tokens from a refresh token it already
  // holds (V-W14-2): login refuses the account, so refresh must too.
  if (credential && (credential.status === 'suspended' || credential.status === 'deactivated')) {
    throw new UnauthorizedError('Account is disabled');
  }

  const identity = await resolveIdentity(session.credential_id);

  return generateTokenPair(session.credential_id, credential.email, identity, ipAddress, userAgent);
}

/**
 * Blacklist an access token in Redis. TTL = remaining lifetime of the token.
 */
export async function blacklistAccessToken(accessToken: string): Promise<void> {
  try {
    // The signature is verified (expiry ignored: a token that just expired has nothing left to
    // revoke, but that is not for this check to decide). The route is public, and `jwt.decode`
    // trusts whatever the caller typed: anyone who knew a victim's `jti` could sign them out by
    // posting a made-up token carrying it (found by the route matrix, V-W14-2).
    const decoded = jwt.verify(accessToken, config.JWT_ACCESS_SECRET, {
      algorithms: ['HS256'],
      ignoreExpiration: true,
    }) as jwt.JwtPayload;
    if (!decoded?.exp || !decoded?.jti) return;

    const remainingSeconds = decoded.exp - Math.floor(Date.now() / 1000);
    if (remainingSeconds > 0) {
      await redis.set(`blacklist:${decoded.jti}`, '1', 'EX', remainingSeconds);
    }
  } catch {
    // Not a token this service signed: nothing to blacklist
  }
}

/**
 * Check if a token JTI is blacklisted OR was issued before a logout-all.
 */
export async function isTokenBlacklisted(
  jti: string,
  userId?: string,
  issuedAt?: number,
): Promise<boolean> {
  const jtiBlacklisted = await redis.get(`blacklist:${jti}`);
  if (jtiBlacklisted !== null) return true;

  // Check per-user invalidation timestamp (set by logout-all)
  if (userId && issuedAt !== undefined) {
    const invalidateBefore = await redis.get(`user_invalidated_before:${userId}`);
    if (invalidateBefore !== null && issuedAt < Number.parseInt(invalidateBefore, 10)) {
      return true;
    }
  }

  return false;
}

/**
 * Invalidate all tokens for a user issued before now (used by logout-all).
 * TTL matches JWT_ACCESS_EXPIRY so the key auto-clears once all tokens expire.
 */
export async function invalidateAllUserTokens(
  userId: string,
  options: { includeCurrentSecond?: boolean } = {},
): Promise<void> {
  // Tokens carry `iat` in whole seconds and a token is revoked when `iat < invalidated_before`, so a
  // token minted in the very second of the call survives an exclusive cut. Disabling an account
  // sets `includeCurrentSecond`: login and refresh are already refused by then, so nothing
  // legitimate can have been minted in that second, and every token that exists is revoked.
  const nowSeconds = Math.floor(Date.now() / 1000) + (options.includeCurrentSecond ? 1 : 0);
  // TTL = the configured access token lifetime (never below 15 min): no valid token can be older
  // than this. It was a literal 900, so raising JWT_ACCESS_EXPIRY would have let a logged-out
  // token come back to life after 15 minutes (V-W14-2).
  const ttl = Math.max(900, parseDuration(config.JWT_ACCESS_EXPIRY));
  await redis.set(`user_invalidated_before:${userId}`, String(nowSeconds), 'EX', ttl);
}

/**
 * Revoke a specific session by ID.
 */
export async function revokeSession(sessionId: string, credentialId: string): Promise<void> {
  await db
    .update(sessions)
    .set({ is_active: false, revoked_at: new Date() })
    .where(and(eq(sessions.id, sessionId), eq(sessions.credential_id, credentialId)));
}

/**
 * Revoke all sessions for a user.
 */
export async function revokeAllSessions(credentialId: string): Promise<void> {
  await db
    .update(sessions)
    .set({ is_active: false, revoked_at: new Date() })
    .where(and(eq(sessions.credential_id, credentialId), eq(sessions.is_active, true)));
}

/**
 * Get all active sessions for a user.
 */
export async function getActiveSessions(credentialId: string) {
  return db
    .select({
      id: sessions.id,
      ip_address: sessions.ip_address,
      user_agent: sessions.user_agent,
      last_used_at: sessions.last_used_at,
      created_at: sessions.created_at,
      expires_at: sessions.expires_at,
    })
    .from(sessions)
    .where(and(eq(sessions.credential_id, credentialId), eq(sessions.is_active, true)))
    .orderBy(sessions.created_at);
}

/**
 * Verify and decode an access token, checking blacklist.
 */
export async function verifyAccessToken(
  token: string,
): Promise<AccessTokenPayload & { iat: number; exp: number }> {
  const decoded = jwt.verify(token, config.JWT_ACCESS_SECRET, {
    algorithms: ['HS256'],
  }) as AccessTokenPayload & {
    iat: number;
    exp: number;
  };

  // Check if token is blacklisted
  if (decoded.jti) {
    const blacklisted = await isTokenBlacklisted(decoded.jti);
    if (blacklisted) {
      throw new InvalidTokenError();
    }
  }

  return decoded;
}
