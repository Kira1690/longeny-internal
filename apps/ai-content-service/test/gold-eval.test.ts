/**
 * Gold-set regression gate: the parser alone, over every report in
 * test/fixtures/gold. The floors below are the first recorded run
 * (see test/fixtures/gold/last-run.json). They only move up: when the parser
 * improves, raise them; a drop is a regression, not a threshold to relax.
 *
 * The slices are deliberately hard for the parser, so their miss rate is high
 * by design — those are the pages the model fallback exists for. What must never
 * move is the real-layout result and the absence of wrong values.
 *
 *   bun test apps/ai-content-service/test/gold-eval.test.ts
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { type GoldRun, loadGoldSet, runGoldSet } from '../src/scripts/gold-eval.js';

let run: GoldRun;
beforeAll(async () => {
  run = await runGoldSet();
});

describe('gold set, parser only', () => {
  test('the set is the five real layouts plus three slices of each', () => {
    const set = loadGoldSet();
    expect(set.filter((g) => g.kind === 'real').length).toBe(5);
    expect(set.filter((g) => g.kind === 'slice').length).toBe(15);
    for (const slice of ['no-range', 'merged-value-unit', 'ocr-noise']) {
      expect(set.filter((g) => g.slice === slice).length).toBe(5);
    }
    expect(run.overall.counts.expected).toBe(60);
  });

  test('real layouts: every value, unit and tier right; nothing from the model', () => {
    const real = run.groups.real;
    expect(real.rates.valueAccuracy).toBe(1);
    expect(real.rates.unitAccuracy).toBe(1);
    expect(real.rates.tierAgreement).toBe(1);
    expect(real.rates.missRate).toBe(0);
    expect(real.rates.falseValueRate).toBe(0);
    expect(real.rates.fallbackRate).toBe(0);
    expect(real.counts.unmapped).toBe(0);
  });

  test('overall floors from the first run', () => {
    const { rates } = run.overall;
    expect(rates.valueAccuracy ?? 0).toBeGreaterThanOrEqual(0.466);
    expect(rates.missRate ?? 1).toBeLessThanOrEqual(0.534);
    expect(rates.unitAccuracy ?? 0).toBe(1);
    expect(rates.tierAgreement ?? 0).toBe(1);
    expect(rates.fallbackRate ?? 1).toBeLessThanOrEqual(0.25);
  });

  test('parser-hard slices: floor, and no value is ever attributed to a marker wrongly', () => {
    const slices = run.groups.slice;
    expect(slices.rates.valueAccuracy ?? 0).toBeGreaterThanOrEqual(0.288);
    expect(slices.rates.falseValueRate).toBe(0);
    expect(run.overall.rates.falseValueRate).toBe(0);
  });

  test('a page whose value the parser could not place goes to the model, never to storage', () => {
    // merged value+unit pages are handed to the fallback; none of them was saved with a guess
    for (const r of run.reports.filter((x) => x.slice === 'merged-value-unit')) {
      expect(r.counts.fallbackPages).toBe(1);
      expect(r.counts.output).toBe(0);
    }
  });

  test('no model usage is recorded in a parser-only run', () => {
    expect(run.usage).toBeNull();
    expect(run.mode).toBe('parser-only');
    for (const r of run.reports) expect(r.error).toBeNull();
  });
});
