import crypto from 'node:crypto';

/**
 * The link in a verified-consent email (V-W13-4). Pure: no database, no clock, no config, so the
 * rules are testable by hand.
 *
 * A token is `<purpose>.<verification id>.<32 random bytes>.<signature>`, base64url parts:
 *  - signed with HMAC-SHA256 over the first three parts, so a token that was never issued by this
 *    service (a guess, an edited id, a swapped purpose) is rejected before any database read;
 *  - only the SHA-256 of the whole token is stored (`token_hash`): a database dump holds no link
 *    that can be followed;
 *  - the hash is compared in constant time, and the signature too (`timingSafeEqual`);
 *  - one purpose per token: `v` answers a request (agree or decline), `r` withdraws a consent that
 *    was given. A `v` token cannot do what an `r` token does.
 *
 * Single use is enforced by the database (the status moves in the same statement), not here.
 */

export type TokenPurpose = 'v' | 'r';

export interface ParsedToken {
  purpose: TokenPurpose;
  verificationId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const b64 = (buf: Buffer) => buf.toString('base64url');

function sign(secret: string, payload: string): string {
  return crypto
    .createHmac('sha256', `consent-link:v1:${secret}`)
    .update(payload)
    .digest('base64url');
}

/** Constant-time equality of two strings; false (not a throw) on a length mismatch. */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  if (x.length !== y.length) {
    // Still spend a comparison so timing does not say "wrong length".
    crypto.timingSafeEqual(x, x);
    return false;
  }
  return crypto.timingSafeEqual(x, y);
}

export function generateToken(
  purpose: TokenPurpose,
  verificationId: string,
  secret: string,
): string {
  const head = `${purpose}.${b64(Buffer.from(verificationId))}.${b64(crypto.randomBytes(32))}`;
  return `${head}.${sign(secret, head)}`;
}

/** SHA-256 hex of the whole token: what the database keeps. */
export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Check shape and signature, return what the token claims. Null for anything else; the caller
 * answers every null the same way. A valid signature proves this service issued the token, not
 * that it is still the current one: the caller compares the hash with the row.
 */
export function parseToken(token: unknown, secret: string): ParsedToken | null {
  if (typeof token !== 'string' || token.length > 400) return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const [purpose, idPart, nonce, signature] = parts as [string, string, string, string];
  if (purpose !== 'v' && purpose !== 'r') return null;
  if (!nonce || !signature) return null;
  const expected = sign(secret, `${purpose}.${idPart}.${nonce}`);
  if (!safeEqual(signature, expected)) return null;
  const id = Buffer.from(idPart, 'base64url').toString();
  if (!UUID.test(id)) return null;
  return { purpose, verificationId: id };
}

/** True when `token` is the one whose hash is stored. Constant time. */
export function tokenMatchesHash(token: string, storedHash: string | null | undefined): boolean {
  if (!storedHash) return false;
  return safeEqual(hashToken(token), storedHash);
}
