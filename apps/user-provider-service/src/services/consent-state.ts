import { ForbiddenError } from '@longeny/errors';
import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';

/**
 * The verified-consent state of a profile, in ONE place (V-W13-4, CARRY-FORWARD A2).
 *
 * Derived, never stored, from the profile's newest `consent_verification` row:
 *
 *   status          meaning                                                          blocks
 *   not_required    the account holder's own (self) profile                          no
 *   not_requested   a dependent with no request and no consent of any kind           no
 *   self_attested   a dependent with no request but a granted caregiver consent      no
 *   pending         a request was sent and is unanswered                             YES
 *   verified        the person agreed through the link                               no
 *   declined        the person said no                                               YES
 *   expired         14 days without an answer                                        YES
 *   revoked         the person withdrew an agreement they had given                  YES
 *
 * `not_requested` and `self_attested` do NOT block: that is the rule that keeps every profile
 * created before verified consent existed working. A profile only becomes blocked when a request
 * exists. Since V-W14-1 a request is made AUTOMATICALLY when a dependent is created (G141), so
 * blocking is the default for NEW profiles; profiles that already exist stay opt-in until their
 * account holder, or a lead, asks (no backfill).
 *
 * Self profiles stay `not_required`: the holder is the subject (docs/32, G183).
 *
 * "Blocks" means: no AI analysis of the profile's data and no provider-facing surface. The account
 * holder's own surfaces stay open and carry `consent_status` as a label.
 */
export type ConsentStatus =
  | 'not_required'
  | 'not_requested'
  | 'self_attested'
  | 'pending'
  | 'verified'
  | 'declined'
  | 'expired'
  | 'revoked';

export interface ConsentState {
  status: ConsentStatus;
  blocks: boolean;
  /** The newest consent_verification id, or null when there is none. */
  verification_id: string | null;
  /**
   * How the newest request was answered (V-W14-1): `verified_email` (the person, or their guardian,
   * used the link) or `guardian_attestation` (the account holder declared the person can never
   * answer). Null when there is no request.
   */
  verification_method: string | null;
  /** The account holder's stated category and reason, for an attestation; null otherwise. */
  attestation: { category: string; reason: string } | null;
}

const BLOCKING: ReadonlySet<ConsentStatus> = new Set(['pending', 'declined', 'expired', 'revoked']);
export const statusBlocks = (status: ConsentStatus) => BLOCKING.has(status);

/** The code every refused provider or AI call carries. One code for all four blocking statuses. */
export const CONSENT_PENDING = 'CONSENT_PENDING';
export const CONSENT_PENDING_MESSAGE =
  'The patient’s consent has not been verified, so this is not available yet';

type Conn = Pick<typeof db, 'execute'>;

/** State for many profiles in one statement. A profile id that does not exist is absent from the map. */
export async function consentStatesFor(
  profileIds: readonly string[],
  conn: Conn = db,
): Promise<Map<string, ConsentState>> {
  const out = new Map<string, ConsentState>();
  if (profileIds.length === 0) return out;
  const ids = sql.join(
    profileIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = (await conn.execute(sql`
    SELECT p.id, p.is_self, v.id AS vid, v.status, v.method, v.att_category, v.att_reason,
           EXISTS (SELECT 1 FROM caregiver_consent c
                    WHERE c.profile_id = p.id AND c.status = 'granted') AS attested
      FROM profiles p
      LEFT JOIN LATERAL (
        SELECT cv.id, cv.status, cv.verification_method AS method,
               cv.attestation_category AS att_category, cv.attestation_reason AS att_reason
          FROM consent_verification cv
         WHERE cv.profile_id = p.id ORDER BY cv.created_at DESC, cv.id DESC LIMIT 1
      ) v ON true
     WHERE p.id IN (${ids})
  `)) as unknown as Array<{
    id: string;
    is_self: boolean;
    vid: string | null;
    status: string | null;
    method: string | null;
    att_category: string | null;
    att_reason: string | null;
    attested: boolean;
  }>;
  for (const r of rows) {
    let status: ConsentStatus;
    if (r.status) status = r.status as ConsentStatus;
    else if (r.is_self) status = 'not_required';
    else status = r.attested ? 'self_attested' : 'not_requested';
    out.set(r.id, {
      status,
      blocks: statusBlocks(status),
      verification_id: r.vid,
      verification_method: r.method,
      attestation:
        r.method === 'guardian_attestation' && r.att_category && r.att_reason
          ? { category: r.att_category, reason: r.att_reason }
          : null,
    });
  }
  return out;
}

export async function consentStateFor(profileId: string, conn: Conn = db): Promise<ConsentState> {
  const map = await consentStatesFor([profileId], conn);
  return (
    map.get(profileId) ?? {
      status: 'not_requested',
      blocks: false,
      verification_id: null,
      verification_method: null,
      attestation: null,
    }
  );
}

/**
 * Refuse a provider-facing or AI call while the profile's verified consent blocks. 403, one code
 * for every blocking status so a provider is not told whether the patient declined.
 */
export async function assertConsentOpen(profileId: string, conn: Conn = db): Promise<void> {
  const state = await consentStateFor(profileId, conn);
  if (state.blocks) throw new ForbiddenError(CONSENT_PENDING_MESSAGE, CONSENT_PENDING);
}

/**
 * SQL for set queries: true when the profile in `column` is blocked by verified consent. `column`
 * is a trusted literal from the caller's own query (never user input).
 */
export function consentBlockedSql(column: string) {
  return sql`(SELECT cv.status FROM consent_verification cv
               WHERE cv.profile_id = ${sql.raw(column)}
               ORDER BY cv.created_at DESC, cv.id DESC LIMIT 1)
             IN ('pending','declined','expired','revoked')`;
}
