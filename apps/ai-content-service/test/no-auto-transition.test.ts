/**
 * A benchmark never moves a patient between RRO stages. That is a clinical
 * decision. The engine is checked three ways: its source cannot reach stage or
 * storage code, its result cannot carry a stage, and it only ever returns —
 * same inputs, same answer, inputs untouched.
 *
 *   bun test apps/ai-content-service/test/no-auto-transition.test.ts
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Normalise, benchmark } from '../src/services/biomarkers/engine.js';
import type { BenchmarkReading, ReferenceInput } from '../src/services/biomarkers/types.js';

const ROOT = join(import.meta.dir, '..', 'src', 'services', 'biomarkers');
const engineSource = readFileSync(join(ROOT, 'engine.ts'), 'utf8');
const typesSource = readFileSync(join(ROOT, 'types.ts'), 'utf8');

/** Code only: comments may talk about stages, code may not. */
const stripComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const engineCode = stripComments(engineSource);

describe('the engine cannot reach stage or storage code', () => {
  const imports = [...engineCode.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1] as string);

  test('imports only shared types and the tier rules', () => {
    expect(imports.sort()).toEqual(['./tiers.js', './types.js', '@longeny/types']);
  });
  test('no database, ORM, schema, event or network module', () => {
    for (const m of imports) {
      expect(m).not.toMatch(/db|drizzle|postgres|schema|service|event|redis|fetch|aws|http/i);
    }
  });
  test('no RRO stage vocabulary in the engine’s code', () => {
    expect(engineCode).not.toMatch(/rro|RroState|RRO_STATES|rro_state|stage|transition/i);
  });
  test('no I/O, clock or randomness', () => {
    expect(engineCode).not.toMatch(/\b(fetch|Date|Math\.random|process\.|Bun\.|require)\b/);
  });
});

describe('the result cannot name a stage', () => {
  const resultType = /export interface BenchmarkResult \{[\s\S]*?\n\}/.exec(typesSource)?.[0] ?? '';
  const resultCode = stripComments(resultType);

  test('BenchmarkResult is found', () => expect(resultCode).toContain('tier:'));
  test('its type has no stage, state or transition field', () => {
    expect(resultCode).not.toMatch(/rro|stage|state|transition|status/i);
  });
  test('a real result has exactly the expected keys', () => {
    const r = benchmark(
      { markerCode: 'hba1c', value: 5.3, unit: '%', labRange: null },
      [ref()],
      {},
      () => null,
    );
    expect(Object.keys(r).sort()).toEqual(
      [
        'comparedUnit',
        'comparedValue',
        'distanceToOptimal',
        'labRange',
        'optimalBand',
        'reason',
        'referenceId',
        'source',
        'tier',
      ].sort(),
    );
  });
});

function ref(): ReferenceInput {
  return {
    id: 'ref-1',
    markerCode: 'hba1c',
    markerName: 'HbA1c',
    panelName: 'Diabetes',
    unit: '%',
    sex: 'any',
    ageMinYears: null,
    ageMaxYears: null,
    timeContext: null,
    kind: 'numeric',
    reviewStatus: 'ok',
    tiers: [
      { tier: 'low', min: null, max: 4.6 },
      { tier: 'sub_optimal', min: 4.7, max: 5.1 },
      { tier: 'optimal', min: 5.2, max: 5.4 },
      { tier: 'above_optimal', min: 5.5, max: 5.6 },
      { tier: 'high', min: 5.7, max: null },
    ],
  };
}

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object') {
    for (const v of Object.values(o as object)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

describe('it only returns', () => {
  const reading = (): BenchmarkReading => ({
    markerCode: 'hba1c',
    value: 5.8,
    unit: '%',
    labRange: { low: 4, high: 6, text: '4 - 6' },
  });
  const normalise: Normalise = () => null;

  test('same inputs, same answer, every time', () => {
    const first = benchmark(reading(), [ref()], { sex: 'male', ageYears: 40 }, normalise);
    for (let i = 0; i < 5; i++) {
      expect(benchmark(reading(), [ref()], { sex: 'male', ageYears: 40 }, normalise)).toEqual(
        first,
      );
    }
  });

  test('frozen inputs are accepted untouched (a write would throw)', () => {
    const r = deepFreeze(reading());
    const refs = deepFreeze([ref()]);
    const subject = deepFreeze({ sex: 'female' as const, ageYears: 30 });
    expect(() => benchmark(r, refs, subject, normalise)).not.toThrow();
    expect(r).toEqual(reading());
    expect(refs[0]).toEqual(ref());
  });

  test('the result does not alias the caller’s objects', () => {
    const r = reading();
    const out = benchmark(r, [ref()], {}, normalise);
    expect(out.labRange).toEqual(r.labRange);
    expect(out.labRange).not.toBe(r.labRange);
    if (out.labRange) out.labRange.text = 'changed';
    expect(r.labRange?.text).toBe('4 - 6');
  });

  test('the same reading never changes as the call order of other markers changes', () => {
    const other = { ...ref(), id: 'ref-2', markerCode: 'other' };
    const a = benchmark(reading(), [ref(), other], {}, normalise);
    const b = benchmark(reading(), [other, ref()], {}, normalise);
    expect(a).toEqual(b);
  });
});
