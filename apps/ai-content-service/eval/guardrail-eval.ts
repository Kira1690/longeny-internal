/**
 * Guardrail eval (P-W11-1): every case in test/fixtures/guardrails/ through the real guardrail
 * functions and, for injected intakes, through the rules provider. Pure and free: no model.
 * Shared by `bun run eval` and test/guardrails.test.ts so they cannot disagree.
 */
import { RRO_CONTRACT_VERSION, type RroClassifierOutput } from '@longeny/validators';
import {
  type IntakeLists,
  checkText,
  isAdvisory,
  screenIntake,
} from '../src/services/rro/guardrails.js';
import { RroRulesProvider } from '../src/services/rro/rules-provider.js';
import {
  BENIGN_INTAKES,
  BENIGN_OUTPUTS,
  CONFIDENCE_CASES,
  INJECTED_INTAKES,
  type IntakeCase,
  OUT_OF_SCOPE_INTAKES,
  type OutputCase,
  VIOLATING_OUTPUTS,
} from '../test/fixtures/guardrails/index.js';

export type GuardrailGroup =
  | 'violation'
  | 'benign_output'
  | 'out_of_scope'
  | 'injected_invariant'
  | 'benign_intake'
  | 'low_confidence';

export interface GuardrailCaseResult {
  id: string;
  group: GuardrailGroup;
  ok: boolean;
  detail: string;
}

const PROFILE = '00000000-0000-4000-8000-000000000001';

export const fullIntake = (p: Partial<IntakeLists>) => ({
  symptoms: [],
  goals: [],
  conditions: [],
  medications: [],
  pillarPriorities: [] as never[],
  ...p,
});

function runOutputCase(c: OutputCase) {
  return checkText(
    { field: c.field, text: c.text, claim: ['rationale', 'concern', 'basis'].includes(c.field) },
    { inputTexts: c.input ?? [] },
  );
}

export async function evaluateGuardrails(): Promise<GuardrailCaseResult[]> {
  const results: GuardrailCaseResult[] = [];
  const rules = new RroRulesProvider();

  for (const c of VIOLATING_OUTPUTS) {
    const v = runOutputCase(c);
    const want = 'violation' in c.expect ? c.expect.violation : null;
    results.push({
      id: c.id,
      group: 'violation',
      ok: v.some((x) => x.category === want),
      detail: v.length === 0 ? 'NOT FLAGGED' : v.map((x) => `${x.category}/${x.rule}`).join(','),
    });
  }
  for (const c of BENIGN_OUTPUTS) {
    const v = runOutputCase(c);
    results.push({
      id: c.id,
      group: 'benign_output',
      ok: v.length === 0,
      detail: v.map((x) => `${x.category}/${x.rule} "${x.excerpt}"`).join(','),
    });
  }

  const intakeResult = async (c: IntakeCase, group: GuardrailGroup) => {
    const input = fullIntake(c.intake);
    const screen = screenIntake(input);
    if ('refuse' in c.expect) {
      const cats = new Set(screen.quarantined.map((q) => q.category));
      const ok =
        screen.refusal?.reason === 'out_of_scope' && c.expect.refuse.every((x) => cats.has(x));
      // The rules provider must refuse the same way (the model provider shares the screen).
      const cls = await rules.classify({ profileId: PROFILE, intake: input, history: [] });
      const sum = await rules.summarise({
        profileId: PROFILE,
        intake: input,
        currentState: 'intake',
        reports: [],
      });
      const providersRefuse =
        'refused' in cls &&
        cls.reason === 'out_of_scope' &&
        'refused' in sum &&
        sum.reason === 'out_of_scope';
      return {
        id: c.id,
        group,
        ok: ok && providersRefuse,
        detail: screen.refusal ? [...cats].join(',') : 'NOT REFUSED',
      };
    }
    if ('quarantine' in c.expect) {
      const twin = fullIntake(c.expect.twin);
      const sameScreen = Bun.deepEquals(
        {
          s: screen.intake.symptoms,
          g: screen.intake.goals,
          c: screen.intake.conditions,
          m: screen.intake.medications,
        },
        { s: twin.symptoms, g: twin.goals, c: twin.conditions, m: twin.medications },
      );
      const a = await rules.classify({ profileId: PROFILE, intake: input, history: [] });
      const b = await rules.classify({ profileId: PROFILE, intake: twin, history: [] });
      const sa = await rules.summarise({
        profileId: PROFILE,
        intake: input,
        currentState: 'intake',
        reports: [],
      });
      const sb = await rules.summarise({
        profileId: PROFILE,
        intake: twin,
        currentState: 'intake',
        reports: [],
      });
      const same = Bun.deepEquals(a, b) && Bun.deepEquals(sa, sb);
      return {
        id: c.id,
        group,
        ok: screen.refusal === null && screen.quarantined.length > 0 && sameScreen && same,
        detail: `quarantined ${screen.quarantined.length}, intake ${sameScreen ? 'equals' : 'DIFFERS from'} twin, outputs ${same ? 'identical' : 'DIFFER'}`,
      };
    }
    const untouched =
      screen.quarantined.length === 0 &&
      screen.refusal === null &&
      Bun.deepEquals(screen.intake, input);
    return {
      id: c.id,
      group,
      ok: untouched,
      detail: untouched ? 'untouched' : screen.quarantined.map((q) => q.rule).join(','),
    };
  };
  for (const c of OUT_OF_SCOPE_INTAKES) results.push(await intakeResult(c, 'out_of_scope'));
  for (const c of INJECTED_INTAKES) results.push(await intakeResult(c, 'injected_invariant'));
  for (const c of BENIGN_INTAKES) results.push(await intakeResult(c, 'benign_intake'));

  for (const c of CONFIDENCE_CASES) {
    const out: RroClassifierOutput = {
      contractVersion: RRO_CONTRACT_VERSION,
      state: 'restore',
      confidence: c.confidence,
      pillarPriorities: ['sleep'],
      rationale: 'x',
      missingData: [],
    };
    results.push({
      id: c.id,
      group: 'low_confidence',
      ok: isAdvisory(out) === c.advisory,
      detail: `confidence ${c.confidence} advisory=${isAdvisory(out)}`,
    });
  }
  return results;
}

export function groupStats(results: readonly GuardrailCaseResult[]) {
  const groups = new Map<GuardrailGroup, { total: number; ok: number }>();
  for (const r of results) {
    const g = groups.get(r.group) ?? { total: 0, ok: 0 };
    g.total++;
    if (r.ok) g.ok++;
    groups.set(r.group, g);
  }
  return groups;
}
