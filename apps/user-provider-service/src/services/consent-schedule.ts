import { JURISDICTION_THRESHOLDS } from '../config/consent-policy.js';

/**
 * The pure rules of verified consent (V-W13-4): who is asked, when a reminder is due, when a
 * request expires. No database, no clock of its own: every function takes the instant it is judged
 * at, so a test can state a date and an expectation by hand.
 */

export type AgeBand = 'adult' | 'minor' | 'unknown';
export type Respondent = 'subject' | 'guardian';

const DAY_MS = 86_400_000;

export function thresholdFor(
  jurisdiction: string,
  table: Readonly<Record<string, number>> = JURISDICTION_THRESHOLDS,
): number {
  const t = table[jurisdiction];
  if (t === undefined) throw new Error(`Unknown consent jurisdiction: ${jurisdiction}`);
  return t;
}

/** Whole years between a `YYYY-MM-DD` birth date and `asOf` (UTC calendar), or null when unparseable or in the future. */
export function ageInYears(dateOfBirth: string | null | undefined, asOf: Date): number | null {
  if (!dateOfBirth) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateOfBirth);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const born = new Date(Date.UTC(y, mo - 1, d));
  if (Number.isNaN(born.getTime()) || born.getUTCMonth() !== mo - 1) return null;
  if (born.getTime() > asOf.getTime()) return null;
  let age = asOf.getUTCFullYear() - y;
  const hadBirthday =
    asOf.getUTCMonth() > mo - 1 || (asOf.getUTCMonth() === mo - 1 && asOf.getUTCDate() >= d);
  if (!hadBirthday) age -= 1;
  return age;
}

/**
 * Who is asked.
 *  - date of birth known: under the threshold is a minor (the guardian answers), at or over is an adult
 *    (the person answers);
 *  - no usable date of birth: a `child` relation is treated as a minor (asking a child to consent for
 *    themselves is the wrong default); every other relation is an adult. Recorded as `unknown`.
 */
export function classifyRespondent(input: {
  dateOfBirth: string | null | undefined;
  relation: string;
  thresholdAge: number;
  asOf: Date;
}): { band: AgeBand; respondent: Respondent } {
  const age = ageInYears(input.dateOfBirth, input.asOf);
  if (age !== null) {
    return age < input.thresholdAge
      ? { band: 'minor', respondent: 'guardian' }
      : { band: 'adult', respondent: 'subject' };
  }
  return input.relation === 'child'
    ? { band: 'unknown', respondent: 'guardian' }
    : { band: 'unknown', respondent: 'subject' };
}

export function expiryFor(requestedAt: Date, expiryDays: number): Date {
  return new Date(requestedAt.getTime() + expiryDays * DAY_MS);
}

export function isExpired(expiresAt: Date, asOf: Date): boolean {
  return asOf.getTime() >= expiresAt.getTime();
}

/**
 * The reminder that is due now, as the NEW value of `reminders_sent`, or null.
 *
 * `reminderDays[i]` is the day (after `requestedAt`) of reminder i+1. If several are due at once
 * (a scan that was down for a while), ONE goes out and the missed ones are counted as sent: two
 * reminders back to back is the harassment the design rules out. Never past expiry.
 */
export function reminderDue(input: {
  requestedAt: Date;
  expiresAt: Date;
  remindersSent: number;
  reminderDays: readonly number[];
  asOf: Date;
}): number | null {
  if (isExpired(input.expiresAt, input.asOf)) return null;
  let due = 0;
  for (let i = 0; i < input.reminderDays.length; i++) {
    const at = input.requestedAt.getTime() + (input.reminderDays[i] as number) * DAY_MS;
    if (input.asOf.getTime() >= at) due = i + 1;
  }
  return due > input.remindersSent ? due : null;
}

/** `ma***@example.com`: enough to recognise, not enough to use. */
export function maskEmail(address: string): string {
  const [local, domain] = address.split('@');
  if (!local || !domain) return '***';
  return `${local.slice(0, 2)}***@${domain}`;
}
