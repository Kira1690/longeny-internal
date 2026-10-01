import type { BenchmarkTier, ReferenceTier } from '@longeny/types';

/**
 * Tier-set rules shared by the importer (which decides whether a reference row
 * is usable) and the engine (which places a value). One definition, so a row the
 * importer accepts is a row the engine can place a value in.
 *
 * Tiers are ordered by **value**, not by label: for lipids the client's
 * "Optimal" band sits below "Above Optimal", for HbA1c above "Sub-Optimal".
 *
 * Bounds are inclusive. Printed ranges leave a gap of one unit of their last
 * decimal ("4.7–5.1" then "5.2–5.4"); a value in that gap goes to the lower tier.
 * A larger gap, an overlap, or a duplicate tier makes the row ambiguous.
 */

export interface TierProblem {
  code: 'empty' | 'inverted' | 'overlap' | 'gap' | 'duplicate_tier' | 'no_optimal' | 'open_end_mid';
  detail: string;
}

export function decimalsOf(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const s = String(n);
  const i = s.indexOf('.');
  return i === -1 ? 0 : s.length - i - 1;
}

/** One unit of the last printed decimal of the two bounds involved. */
export function stepBetween(a: number, b: number): number {
  return 10 ** -Math.max(decimalsOf(a), decimalsOf(b));
}

const lo = (t: ReferenceTier) => t.min ?? Number.NEGATIVE_INFINITY;
const hi = (t: ReferenceTier) => t.max ?? Number.POSITIVE_INFINITY;

/** Tiers sorted low→high by value. Does not validate. */
export function sortByValue(tiers: readonly ReferenceTier[]): ReferenceTier[] {
  return [...tiers].sort((a, b) => lo(a) - lo(b) || hi(a) - hi(b));
}

/** Everything wrong with a tier set. Empty array = unambiguous. */
export function validateTiers(tiers: readonly ReferenceTier[]): TierProblem[] {
  const problems: TierProblem[] = [];
  if (tiers.length === 0) return [{ code: 'empty', detail: 'no tiers' }];

  const seen = new Set<BenchmarkTier>();
  for (const t of tiers) {
    if (seen.has(t.tier))
      problems.push({ code: 'duplicate_tier', detail: `${t.tier} appears twice` });
    seen.add(t.tier);
    if (t.min !== null && t.max !== null && t.min > t.max) {
      problems.push({ code: 'inverted', detail: `${t.tier}: ${t.min} > ${t.max}` });
    }
  }
  if (!seen.has('optimal')) problems.push({ code: 'no_optimal', detail: 'no Optimal tier' });

  const sorted = sortByValue(tiers);
  for (let i = 0; i < sorted.length; i++) {
    const t = sorted[i] as ReferenceTier;
    if (t.min === null && i > 0) {
      problems.push({ code: 'open_end_mid', detail: `${t.tier} is open below but not lowest` });
    }
    if (t.max === null && i < sorted.length - 1) {
      problems.push({ code: 'open_end_mid', detail: `${t.tier} is open above but not highest` });
    }
    const next = sorted[i + 1];
    if (!next) continue;
    if (t.max === null || next.min === null) continue;
    if (next.min <= t.max) {
      problems.push({
        code: 'overlap',
        detail: `${t.tier} (…${t.max}) overlaps ${next.tier} (${next.min}…)`,
      });
    } else if (next.min - t.max > stepBetween(t.max, next.min) + 1e-9) {
      problems.push({
        code: 'gap',
        detail: `gap between ${t.tier} (…${t.max}) and ${next.tier} (${next.min}…)`,
      });
    }
  }
  return problems;
}

/**
 * The tier a value falls in, or null when the set is ambiguous or the value
 * cannot be placed. A value in a one-step printing gap goes to the lower tier.
 */
export function tierFor(value: number, tiers: readonly ReferenceTier[]): ReferenceTier | null {
  if (!Number.isFinite(value) || validateTiers(tiers).length > 0) return null;
  const sorted = sortByValue(tiers);
  for (let i = 0; i < sorted.length; i++) {
    const t = sorted[i] as ReferenceTier;
    const next = sorted[i + 1];
    if (value >= lo(t) && value <= hi(t)) return t;
    if (next && value > hi(t) && value < lo(next)) return t;
  }
  return null;
}
