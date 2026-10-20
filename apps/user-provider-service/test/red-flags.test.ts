/**
 * Pure logic of the red-flag gate (V-W12-5): the flag set a classification asks for, the review
 * reason text, and the request schemas. The end-to-end proof that the routes, the 409 gate and
 * the database agree is test/red-flags.e2e.ts.
 *
 *   bun test apps/user-provider-service/test/red-flags.test.ts
 */
import { describe, expect, test } from 'bun:test';
import { RED_FLAG_CLINICIAN_KEYS, RED_FLAG_KEYS, RRO_RED_FLAG_CODES } from '@longeny/types';
import {
  redFlagClearSchema,
  redFlagListQuerySchema,
  redFlagRaiseSchema,
  rroSuggestionSchema,
} from '@longeny/validators';
import { classifierFlagSet, reviewReason } from '../src/services/red-flag-gate.js';

describe('flag keys', () => {
  test('the clinician list is the nine section 8 terms plus other, and acute is the classifier only', () => {
    expect(RRO_RED_FLAG_CODES).toHaveLength(9);
    expect([...RED_FLAG_CLINICIAN_KEYS]).toEqual([...RRO_RED_FLAG_CODES, 'other']);
    expect([...RED_FLAG_KEYS]).toEqual([...RRO_RED_FLAG_CODES, 'other', 'acute']);
    expect(RED_FLAG_CLINICIAN_KEYS as readonly string[]).not.toContain('acute');
  });
});

describe('classifierFlagSet', () => {
  test('nothing in, nothing out', () => {
    expect(classifierFlagSet({})).toEqual([]);
    expect(classifierFlagSet({ redFlags: [], acuteDomains: [] })).toEqual([]);
  });

  test('one flag per detected code, the first match text kept, repeats collapsed', () => {
    const set = classifierFlagSet({
      redFlags: [
        { code: 'gi_bleeding', matched: 'black stools' },
        { code: 'gi_bleeding', matched: 'vomiting blood' },
        { code: 'severe_hypertension', matched: '  ' },
      ],
    });
    expect(set).toEqual([
      { flagKey: 'gi_bleeding', note: 'black stools' },
      // An empty match falls back to the code so the stored note is never blank.
      { flagKey: 'severe_hypertension', note: 'severe_hypertension' },
    ]);
  });

  test('every acute domain folds into ONE acute flag that names them, once each', () => {
    const set = classifierFlagSet({ acuteDomains: ['metabolic', 'liver', 'metabolic'] });
    expect(set).toEqual([{ flagKey: 'acute', note: 'Domain scored 4 (acute): metabolic, liver' }]);
  });

  test('detected flags and acute together', () => {
    const set = classifierFlagSet({
      redFlags: [{ code: 'major_deterioration', matched: 'collapsed' }],
      acuteDomains: ['brain_mental'],
    });
    expect(set.map((s) => s.flagKey)).toEqual(['major_deterioration', 'acute']);
  });

  test('a note is capped at the column limit', () => {
    const set = classifierFlagSet({
      redFlags: [{ code: 'gi_bleeding', matched: 'x'.repeat(5000) }],
    });
    expect(set[0]?.note).toHaveLength(2000);
  });
});

describe('reviewReason', () => {
  test('singular and plural, with distinct keys in a stable order', () => {
    expect(reviewReason(['gi_bleeding'])).toBe('Open red flag (1): gi_bleeding');
    expect(reviewReason(['other', 'other', 'acute'])).toBe('Open red flags (3): acute, other');
  });
});

describe('redFlagRaiseSchema', () => {
  test('accepts a section 8 term or other, with a note', () => {
    for (const flag of RED_FLAG_CLINICIAN_KEYS) {
      expect(redFlagRaiseSchema.safeParse({ flag, note: 'seen today' }).success).toBe(true);
    }
  });
  test('refuses acute (classifier only), unknown keys, a missing or blank note and extra fields', () => {
    expect(redFlagRaiseSchema.safeParse({ flag: 'acute', note: 'x' }).success).toBe(false);
    expect(redFlagRaiseSchema.safeParse({ flag: 'fever', note: 'x' }).success).toBe(false);
    expect(redFlagRaiseSchema.safeParse({ flag: 'other' }).success).toBe(false);
    expect(redFlagRaiseSchema.safeParse({ flag: 'other', note: '   ' }).success).toBe(false);
    expect(redFlagRaiseSchema.safeParse({ flag: 'other', note: 'x'.repeat(2001) }).success).toBe(
      false,
    );
    expect(
      redFlagRaiseSchema.safeParse({ flag: 'other', note: 'x', status: 'cleared' }).success,
    ).toBe(false);
  });
  test('trims the note', () => {
    const r = redFlagRaiseSchema.parse({ flag: 'other', note: '  why  ' });
    expect(r.note).toBe('why');
  });
});

describe('redFlagClearSchema and the list query', () => {
  test('clearing needs a non-blank note', () => {
    expect(redFlagClearSchema.safeParse({ note: 'reviewed' }).success).toBe(true);
    expect(redFlagClearSchema.safeParse({}).success).toBe(false);
    expect(redFlagClearSchema.safeParse({ note: ' ' }).success).toBe(false);
  });
  test('status defaults to all and refuses anything but open, cleared, all', () => {
    expect(redFlagListQuerySchema.parse({}).status).toBe('all');
    expect(redFlagListQuerySchema.parse({ status: 'open' }).status).toBe('open');
    expect(redFlagListQuerySchema.safeParse({ status: 'closed' }).success).toBe(false);
  });
});

describe('suggestion body with red flags', () => {
  const base = {
    profileId: '3b0f7a52-9d3e-4f0e-9c64-0f4f1d6b9a11',
    suggestedState: 'reverse',
    suggestedBy: 'rules',
    classificationId: '5b1f3c52-7d0e-4a1b-9a53-0c1c9f6a2e11',
    rationale: 'because',
  };
  test('the flags are optional and validated', () => {
    expect(rroSuggestionSchema.safeParse(base).success).toBe(true);
    expect(
      rroSuggestionSchema.safeParse({
        ...base,
        redFlags: [{ code: 'gi_bleeding', matched: 'black stools' }],
        acuteDomains: ['metabolic'],
      }).success,
    ).toBe(true);
    expect(
      rroSuggestionSchema.safeParse({ ...base, redFlags: [{ code: 'nope', matched: 'x' }] })
        .success,
    ).toBe(false);
    expect(rroSuggestionSchema.safeParse({ ...base, acuteDomains: ['heart'] }).success).toBe(false);
  });
});
