/**
 * Verified-consent policy (V-W13-4, CARRY-FORWARD A2). Numbers and jurisdiction keys only; the
 * words people read are in `consent-wording.ts`.
 *
 * The age threshold is NOT hard-coded in the logic. A jurisdiction key resolves to a threshold
 * here, the key is chosen by `CONSENT_JURISDICTION` (config), and BOTH the key and the threshold
 * are written onto every `consent_verification` row at the moment it is made: the rule will
 * change, and a record that does not say which rule it was taken under cannot be defended.
 *
 *  - IN-DPDP: India's Digital Personal Data Protection Act treats anyone under 18 as a child who
 *    needs verifiable guardian consent. The pilot is Indian and the infrastructure is in
 *    ap-south-1, so this is the default (verified-consent-design.md section 4, decision 1).
 *  - EU-GDPR: PROPOSED row. GDPR Art. 8 sets 16 and lets each member state lower it to 13, so a
 *    real EU market needs a per-country key, not this one. It exists so a second market is a
 *    config value, not a rewrite. Needs Vijay and legal advice before use (G140).
 *
 * The legal confirmation that 18 / DPDP is right for this pilot is still a human decision
 * (design section 6); changing it costs one config value.
 */
export const JURISDICTION_THRESHOLDS: Readonly<Record<string, number>> = {
  'IN-DPDP': 18,
  'EU-GDPR': 16,
};

export const DEFAULT_JURISDICTION = 'IN-DPDP';

/** What a verified consent covers: the caregiver consent types (@longeny/types CaregiverConsentType). */
export const VERIFIED_CONSENT_SCOPE = [
  'care_coordination',
  'health_data',
  'ai_analysis',
  'notifications',
] as const;

/** Days after the request at which a reminder goes out (design: day 3 and day 10). */
export const DEFAULT_REMINDER_DAYS = [3, 10] as const;

/** Days after the request at which an unanswered request expires (design: 14). */
export const DEFAULT_EXPIRY_DAYS = 14;

/** Exactly one manual re-send per request; the second is refused 409. */
export const MAX_MANUAL_RESENDS = 1;

/**
 * Guardian attestation (V-W14-1, G142): the fallback for a person who can never answer an email.
 * A conservative, closed list; the free-text reason is required next to it.
 *
 *  - minor_no_email      a minor with no guardian address to reach (only offered for a minor)
 *  - incapacity          the person cannot understand or answer (illness, disability)
 *  - deceased_guardian   the minor's parent or guardian has died; the account holder cares for them
 *  - other_cannot_respond  any other reason the person can never answer; the reason must say why
 */
export const ATTESTATION_CATEGORIES = [
  'minor_no_email',
  'incapacity',
  'deceased_guardian',
  'other_cannot_respond',
] as const;
export type AttestationCategory = (typeof ATTESTATION_CATEGORIES)[number];

/** Categories that only make sense for a minor. */
export const MINOR_ONLY_CATEGORIES: ReadonlySet<AttestationCategory> = new Set([
  'minor_no_email',
  'deceased_guardian',
]);

export const ATTESTATION_REASON_MIN = 20;
export const ATTESTATION_REASON_MAX = 1000;

/** Bump when the declaration wording changes; stored on every attested row. */
export const ATTESTATION_DECLARATION_VERSION = 'v1';
