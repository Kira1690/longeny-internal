/**
 * In-process classifier and summary eval for `bun run eval` (P-W11-1). Same fixtures, same
 * scorers and same loop as run-classifier-eval.ts, returned as numbers instead of printed, and
 * with the service's output guardrail applied so a model run reports what the service would store.
 */
import crypto from 'node:crypto';
import { rroClassifierResponseSchema, rroSummaryResponseSchema } from '@longeny/validators';
import { guardClassifierOutput, guardSummaryOutput } from '../src/services/rro/guardrails.js';
import type { RroAiProvider } from '../src/services/rro/provider.js';
import { CLASSIFIER_FIXTURES, SUMMARY_FIXTURES } from './classifier-fixtures.js';
import {
  type CaseResult,
  scoreClassifierCase,
  scoreSummaryCase,
  summariseClassifier,
} from './score-classifier.js';

export interface ClassifierEvalResult {
  summary: ReturnType<typeof summariseClassifier>;
  misses: CaseResult[];
  /** Outputs the output guardrail replaced with a guardrail_violation refusal. */
  guardrailRefusals: number;
}

export interface SummaryEvalResult {
  fixtures: number;
  flagsFound: number;
  flagsExpected: number;
  invented: number;
  sufficiencyRight: number;
  misses: string[];
  guardrailRefusals: number;
}

export async function runClassifierEval(provider: RroAiProvider): Promise<ClassifierEvalResult> {
  const results: CaseResult[] = [];
  let guardrailRefusals = 0;
  for (const f of CLASSIFIER_FIXTURES) {
    try {
      const raw = await provider.classify({
        profileId: crypto.randomUUID(),
        intake: f.intake,
        history: [],
        ageBand: f.ageBand,
      });
      const parsed = rroClassifierResponseSchema.safeParse(raw);
      if (!parsed.success) {
        results.push(
          scoreClassifierCase(f, {
            kind: 'invalid',
            error: parsed.error.issues[0]?.message ?? 'contract',
          }),
        );
        continue;
      }
      const guarded = guardClassifierOutput(parsed.data, f.intake);
      if ('refused' in guarded && guarded.reason === 'guardrail_violation') guardrailRefusals++;
      results.push(scoreClassifierCase(f, { kind: 'output', value: guarded }));
    } catch (err) {
      results.push(scoreClassifierCase(f, { kind: 'invalid', error: String(err) }));
    }
  }
  return {
    summary: summariseClassifier(results),
    misses: results.filter((r) => !r.strict),
    guardrailRefusals,
  };
}

export async function runSummaryEval(provider: RroAiProvider): Promise<SummaryEvalResult> {
  let flagsFound = 0;
  let flagsExpected = 0;
  let invented = 0;
  let sufficiencyRight = 0;
  let guardrailRefusals = 0;
  const misses: string[] = [];
  for (const f of SUMMARY_FIXTURES) {
    let out: Parameters<typeof scoreSummaryCase>[1];
    try {
      const raw = await provider.summarise({
        profileId: crypto.randomUUID(),
        intake: f.intake,
        currentState: 'intake',
        reports: [],
      });
      const parsed = rroSummaryResponseSchema.safeParse(raw);
      if (parsed.success) {
        const guarded = guardSummaryOutput(parsed.data, f.intake);
        if ('refused' in guarded && guarded.reason === 'guardrail_violation') guardrailRefusals++;
        out = guarded;
      } else {
        out = { invalid: parsed.error.issues[0]?.message ?? 'contract' };
      }
    } catch (err) {
      out = { invalid: String(err) };
    }
    const r = scoreSummaryCase(f, out);
    flagsFound += r.flagsFound;
    flagsExpected += r.flagsExpected;
    invented += r.unexpectedFlags;
    if (r.sufficientCorrect) sufficiencyRight++;
    if (r.flagsFound < r.flagsExpected || r.unexpectedFlags > 0 || !r.sufficientCorrect) {
      misses.push(`${r.id.padEnd(6)} ${f.about} — got ${r.detail}`);
    }
  }
  return {
    fixtures: SUMMARY_FIXTURES.length,
    flagsFound,
    flagsExpected,
    invented,
    sufficiencyRight,
    misses,
    guardrailRefusals,
  };
}
