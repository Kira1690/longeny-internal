/**
 * Input C: turn an intake's functional measurements into per-domain evidence.
 * Pure. Cut-offs come from the rules (all PROPOSED); nothing is hard-coded here.
 */
import type { DomainEvidenceIntake, RroDomain } from '@longeny/types';
import type { FunctionalRules, SexCutoff } from './rules/rro-evidence-rules.v1.js';

export interface FunctionalEvidence {
  domain: RroDomain;
  score: number;
  ruleId: string;
  text: string;
}

type Sex = 'male' | 'female' | undefined;

function cutoff(c: SexCutoff, sex: Sex): { value: number; note: string } {
  return sex
    ? { value: c[sex], note: '' }
    : { value: c.unknown, note: ' (sex unknown: lower, conservative cut-off used)' };
}

export function scoreFunctional(
  f: NonNullable<DomainEvidenceIntake['functional']>,
  sex: Sex,
  rules: FunctionalRules,
): FunctionalEvidence[] {
  const out: FunctionalEvidence[] = [];
  const how = f.method === 'self_reported' ? ' [self-reported]' : '';
  const cap = (n: number) => Math.min(n, rules.maxScore);
  const push = (domain: RroDomain, score: number, ruleId: string, text: string) =>
    out.push({ domain, score: cap(score), ruleId, text: `${text}${how}` });

  if (f.gripStrengthKg !== undefined) {
    const c = cutoff(rules.grip.restoreBelowKg, sex);
    const reverseBelow = c.value * rules.grip.reverseBelowFractionOfRestore;
    const v = f.gripStrengthKg;
    const score = v < reverseBelow ? 3 : v < c.value ? 2 : rules.passScore;
    push(
      'muscle_function',
      score,
      'fn.grip',
      `Grip strength ${v} kg vs Restore cut-off ${c.value} kg${c.note}, Reverse below ${round(reverseBelow)} kg`,
    );
  }
  if (f.walkingSpeedMps !== undefined) {
    const r = rules.walkingSpeed;
    const v = f.walkingSpeedMps;
    const score = v <= r.reverseAtOrBelowMps ? 3 : v <= r.restoreAtOrBelowMps ? 2 : rules.passScore;
    push(
      'muscle_function',
      score,
      'fn.walking_speed',
      `Walking speed ${v} m/s (Restore <= ${r.restoreAtOrBelowMps}, Reverse <= ${r.reverseAtOrBelowMps})`,
    );
  }
  if (f.sixMinuteWalkMetres !== undefined) {
    const r = rules.sixMinuteWalk;
    const v = f.sixMinuteWalkMetres;
    const score = v < r.reverseBelowMetres ? 3 : v < r.restoreBelowMetres ? 2 : rules.passScore;
    push(
      'muscle_function',
      score,
      'fn.six_minute_walk',
      `Six-minute walk ${v} m (Restore < ${r.restoreBelowMetres}, Reverse < ${r.reverseBelowMetres})`,
    );
  }
  if (f.chairStand30sCount !== undefined) {
    const r = rules.chairStand30s;
    const v = f.chairStand30sCount;
    const score = v < r.reverseBelowCount ? 3 : v < r.restoreBelowCount ? 2 : rules.passScore;
    push(
      'muscle_function',
      score,
      'fn.chair_stand_30s',
      `30-second chair stand ${v} (Restore < ${r.restoreBelowCount}, Reverse < ${r.reverseBelowCount})`,
    );
  }
  if (f.timedUpAndGoSeconds !== undefined) {
    const r = rules.timedUpAndGo;
    const v = f.timedUpAndGoSeconds;
    const score =
      v >= r.reverseAtOrAboveSeconds ? 3 : v >= r.restoreAtOrAboveSeconds ? 2 : rules.passScore;
    push(
      'muscle_function',
      score,
      'fn.timed_up_and_go',
      `Timed Up and Go ${v} s (Restore >= ${r.restoreAtOrAboveSeconds}, Reverse >= ${r.reverseAtOrAboveSeconds})`,
    );
  }
  if (f.singleLegStandSeconds !== undefined) {
    const r = rules.singleLegStand;
    const v = f.singleLegStandSeconds;
    push(
      'muscle_function',
      v < r.restoreBelowSeconds ? 2 : rules.passScore,
      'fn.single_leg_stand',
      `Single-leg stand ${v} s (Restore < ${r.restoreBelowSeconds})`,
    );
  }
  if (f.skeletalMuscleIndex !== undefined) {
    const c = cutoff(rules.skeletalMuscleIndex.restoreBelow, sex);
    const v = f.skeletalMuscleIndex;
    push(
      'muscle_function',
      v < c.value ? 2 : rules.passScore,
      'fn.skeletal_muscle_index',
      `Skeletal muscle index ${v} kg/m2 vs Restore cut-off ${c.value}${c.note}`,
    );
  }
  if (f.vo2MaxMlKgMin !== undefined) {
    const c = cutoff(rules.vo2Max.restoreBelow, sex);
    const v = f.vo2MaxMlKgMin;
    push(
      'cardiovascular',
      v < c.value ? 2 : rules.passScore,
      'fn.vo2_max',
      `VO2 max ${v} mL/kg/min vs Restore cut-off ${c.value}${c.note}`,
    );
  }
  const adl = f.activitiesOfDailyLiving;
  if (adl?.katzIndex !== undefined) {
    const k = adl.katzIndex;
    if (k < rules.katzReverseBelow) {
      push(
        'muscle_function',
        3,
        'fn.katz',
        `Katz index ${k} of 6: loss of functional independence`,
      );
    } else if (adl.instrumentalAdlIndependent === false) {
      push(
        'muscle_function',
        2,
        'fn.katz_iadl',
        `Katz index ${k} of 6 but not independent in instrumental ADLs`,
      );
    } else {
      push('muscle_function', rules.passScore, 'fn.katz', `Katz index ${k} of 6: independent`);
    }
  } else if (adl?.instrumentalAdlIndependent === false) {
    push(
      'muscle_function',
      2,
      'fn.katz_iadl',
      'Not independent in instrumental ADLs (Katz index not given)',
    );
  }
  return out;
}

const round = (n: number) => Math.round(n * 100) / 100;
