import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { JURISDICTION_THRESHOLDS } from '../src/config/consent-policy.js';
import { SCOPE_LABELS, fill } from '../src/config/consent-wording.js';
import {
  ageInYears,
  classifyRespondent,
  expiryFor,
  isExpired,
  maskEmail,
  reminderDue,
  thresholdFor,
} from '../src/services/consent-schedule.js';
import { statusBlocks } from '../src/services/consent-state.js';
import {
  generateToken,
  hashToken,
  parseToken,
  safeEqual,
  tokenMatchesHash,
} from '../src/services/consent-token.js';

/**
 * V-W13-4 pure logic. Dates are written out by hand: the expected answer is stated, not computed
 * with the code under test.
 */
const SECRET = 'unit-test-secret-not-a-real-one';
const ID = '5b2c9e1a-3d4f-4a6b-8c7d-1e2f3a4b5c6d';
const d = (iso: string) => new Date(iso);

describe('jurisdiction and threshold', () => {
  test('IN-DPDP is 18 and the table has the GDPR row at 16', () => {
    expect(thresholdFor('IN-DPDP')).toBe(18);
    expect(thresholdFor('EU-GDPR')).toBe(16);
    expect(Object.keys(JURISDICTION_THRESHOLDS).sort()).toEqual(['EU-GDPR', 'IN-DPDP']);
  });
  test('an unknown jurisdiction is an error, never a silent default', () => {
    expect(() => thresholdFor('XX')).toThrow();
  });
  test('a custom table is honoured (the threshold is data, not code)', () => {
    expect(thresholdFor('ZZ', { ZZ: 21 })).toBe(21);
  });
});

describe('age', () => {
  const asOf = d('2026-10-20T12:00:00Z');
  test('birthday not yet reached this year', () => {
    expect(ageInYears('2008-10-21', asOf)).toBe(17);
  });
  test('birthday today counts', () => {
    expect(ageInYears('2008-10-20', asOf)).toBe(18);
  });
  test('birthday passed', () => {
    expect(ageInYears('1950-01-01', asOf)).toBe(76);
  });
  test('garbage, impossible and future dates are unknown, not zero', () => {
    expect(ageInYears('not a date', asOf)).toBeNull();
    expect(ageInYears('2026-02-31', asOf)).toBeNull();
    expect(ageInYears('2030-01-01', asOf)).toBeNull();
    expect(ageInYears(null, asOf)).toBeNull();
  });
});

describe('who is asked', () => {
  const asOf = d('2026-10-20T12:00:00Z');
  test('under the threshold: the guardian answers', () => {
    expect(
      classifyRespondent({ dateOfBirth: '2012-05-05', relation: 'child', thresholdAge: 18, asOf }),
    ).toEqual({ band: 'minor', respondent: 'guardian' });
  });
  test('exactly the threshold age: the person answers', () => {
    expect(
      classifyRespondent({ dateOfBirth: '2008-10-20', relation: 'child', thresholdAge: 18, asOf }),
    ).toEqual({ band: 'adult', respondent: 'subject' });
  });
  test('the same 17 year old is an adult under a lower threshold (rows keep the rule they were taken under)', () => {
    expect(
      classifyRespondent({ dateOfBirth: '2009-01-01', relation: 'child', thresholdAge: 16, asOf }),
    ).toEqual({ band: 'adult', respondent: 'subject' });
    expect(
      classifyRespondent({ dateOfBirth: '2009-01-01', relation: 'child', thresholdAge: 18, asOf }),
    ).toEqual({ band: 'minor', respondent: 'guardian' });
  });
  test('no date of birth: a child goes to the guardian, anyone else answers for themselves', () => {
    expect(
      classifyRespondent({ dateOfBirth: null, relation: 'child', thresholdAge: 18, asOf }),
    ).toEqual({ band: 'unknown', respondent: 'guardian' });
    expect(
      classifyRespondent({ dateOfBirth: null, relation: 'father', thresholdAge: 18, asOf }),
    ).toEqual({ band: 'unknown', respondent: 'subject' });
  });
});

describe('expiry and reminders (request made 2026-10-01T09:00Z, days 3 and 10, expiry 14)', () => {
  const requestedAt = d('2026-10-01T09:00:00Z');
  const expiresAt = expiryFor(requestedAt, 14);
  const days = [3, 10];
  const due = (remindersSent: number, asOf: string) =>
    reminderDue({ requestedAt, expiresAt, remindersSent, reminderDays: days, asOf: d(asOf) });

  test('expires 14 days later, to the second', () => {
    expect(expiresAt.toISOString()).toBe('2026-10-15T09:00:00.000Z');
    expect(isExpired(expiresAt, d('2026-10-15T08:59:59Z'))).toBe(false);
    expect(isExpired(expiresAt, d('2026-10-15T09:00:00Z'))).toBe(true);
  });
  test('nothing is due before day 3', () => {
    expect(due(0, '2026-10-04T08:59:59Z')).toBeNull();
  });
  test('the first reminder is due at day 3, once', () => {
    expect(due(0, '2026-10-04T09:00:00Z')).toBe(1);
    expect(due(1, '2026-10-04T09:00:00Z')).toBeNull();
    expect(due(1, '2026-10-10T08:00:00Z')).toBeNull();
  });
  test('the second reminder is due at day 10, once', () => {
    expect(due(1, '2026-10-11T09:00:00Z')).toBe(2);
    expect(due(2, '2026-10-14T09:00:00Z')).toBeNull();
  });
  test('a scan that was down sends ONE reminder and counts the missed one as sent', () => {
    expect(due(0, '2026-10-13T09:00:00Z')).toBe(2);
    expect(due(2, '2026-10-13T09:00:00Z')).toBeNull();
  });
  test('never a reminder at or after expiry', () => {
    expect(due(0, '2026-10-15T09:00:00Z')).toBeNull();
    expect(due(1, '2026-10-20T09:00:00Z')).toBeNull();
  });
  test('only the configured count: one reminder day means one reminder', () => {
    expect(
      reminderDue({
        requestedAt,
        expiresAt,
        remindersSent: 1,
        reminderDays: [3],
        asOf: d('2026-10-13T09:00:00Z'),
      }),
    ).toBeNull();
  });
});

describe('blocking statuses', () => {
  test('pending, declined, expired and revoked block; everything else does not', () => {
    for (const s of ['pending', 'declined', 'expired', 'revoked'] as const) {
      expect(statusBlocks(s)).toBe(true);
    }
    for (const s of ['not_required', 'not_requested', 'self_attested', 'verified'] as const) {
      expect(statusBlocks(s)).toBe(false);
    }
  });
});

describe('the link token', () => {
  test('round trip: purpose and id come back, the hash matches, nothing readable is stored', () => {
    const token = generateToken('v', ID, SECRET);
    expect(parseToken(token, SECRET)).toEqual({ purpose: 'v', verificationId: ID });
    const hash = hashToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(token);
    expect(tokenMatchesHash(token, hash)).toBe(true);
  });
  test('two tokens for the same request differ (the nonce is random)', () => {
    expect(generateToken('v', ID, SECRET)).not.toBe(generateToken('v', ID, SECRET));
  });
  test('a different secret rejects the signature', () => {
    expect(parseToken(generateToken('v', ID, SECRET), 'another-secret')).toBeNull();
  });
  test('tampering with any part is rejected before a database read', () => {
    const [purpose, id, nonce, sig] = generateToken('v', ID, SECRET).split('.') as [
      string,
      string,
      string,
      string,
    ];
    expect(parseToken(`r.${id}.${nonce}.${sig}`, SECRET)).toBeNull(); // purpose swapped
    const otherId = Buffer.from('11111111-1111-4111-8111-111111111111').toString('base64url');
    expect(parseToken(`${purpose}.${otherId}.${nonce}.${sig}`, SECRET)).toBeNull(); // id swapped
    expect(parseToken(`${purpose}.${id}.${nonce.slice(0, -2)}AA.${sig}`, SECRET)).toBeNull(); // nonce edited
    expect(parseToken(`${purpose}.${id}.${nonce}.${sig.slice(0, -2)}AA`, SECRET)).toBeNull(); // sig edited
  });
  test('rubbish of every shape is null, never a throw', () => {
    for (const bad of [
      undefined,
      null,
      42,
      '',
      'a.b.c',
      'v.x.y.z',
      'v..',
      'x'.repeat(500),
      {},
      [],
    ]) {
      expect(parseToken(bad as unknown, SECRET)).toBeNull();
    }
  });
  test('a valid signature on a non-uuid id is rejected', () => {
    // Signed by us, so the signature is right, but the id is not a uuid.
    const crypto = require('node:crypto');
    const head = `v.${Buffer.from('not-a-uuid').toString('base64url')}.abc`;
    const sig = crypto
      .createHmac('sha256', `consent-link:v1:${SECRET}`)
      .update(head)
      .digest('base64url');
    expect(parseToken(`${head}.${sig}`, SECRET)).toBeNull();
  });
  test('a null or different stored hash never matches', () => {
    const token = generateToken('v', ID, SECRET);
    expect(tokenMatchesHash(token, null)).toBe(false);
    expect(tokenMatchesHash(token, hashToken('another'))).toBe(false);
  });
});

describe('constant-time comparison', () => {
  test('safeEqual: equal, unequal, and different lengths (false, no throw)', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(safeEqual('', '')).toBe(true);
  });
  test('code level: the token module compares with timingSafeEqual', () => {
    const src = readFileSync(new URL('../src/services/consent-token.ts', import.meta.url), 'utf8');
    expect(src).toContain('timingSafeEqual');
  });
  test('code level: nothing in the consent service compares a token or its hash with == / === / !==', () => {
    const src = readFileSync(
      new URL('../src/services/consent-verification.service.ts', import.meta.url),
      'utf8',
    );
    expect(src).not.toMatch(
      /(token_hash|revoke_token_hash|presented|hashToken\([^)]*\))\s*[!=]==?\s/,
    );
    expect(src).toContain('tokenMatchesHash');
  });
});

describe('wording and masking', () => {
  test('fill replaces known placeholders and leaves unknown ones visible', () => {
    expect(fill('Hi {REQUESTER} {X}', { REQUESTER: 'Asha' })).toBe('Hi Asha {X}');
  });
  test('every scope label is marked PROPOSED (VG-W13-1 owns the wording)', () => {
    for (const label of Object.values(SCOPE_LABELS)) expect(label).toContain('PROPOSED');
  });
  test('masking keeps two characters', () => {
    expect(maskEmail('asha.rao@example.com')).toBe('as***@example.com');
    expect(maskEmail('nonsense')).toBe('***');
  });
});
