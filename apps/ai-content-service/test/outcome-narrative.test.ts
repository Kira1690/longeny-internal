/**
 * Outcome-review narrative (P-W13-1): the rules writer, the validator, the model request and
 * reply interpretation, and the input reduction. Pure functions over hand-written reply text:
 * no database, no network to a model, no AWS, no SDK stub.
 *
 * What only a model that answers can show (a valid narrative from Sonnet, its metering with
 * tokens and cost) is not faked here: see plan/rro/real-pipeline.md (paid-run table). A model
 * that cannot be reached uses the REAL SDK client pointed at a dead local port.
 *
 *   set -a; source .env; set +a; bun test test/outcome-narrative.test.ts
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import type { NewAiUsageRow } from '../src/db/schema.js';
import {
  BedrockNarrativeGenerator,
  NARRATIVE_MAX_OUTPUT_TOKENS,
  buildNarrativeRequestBody,
  interpretNarrativeReply,
} from '../src/services/outcome-narrative/bedrock-generator.js';
import {
  NARRATIVE_PROMPT_VERSION,
  NARRATIVE_SYSTEM_PROMPT,
  buildNarrativeUserPrompt,
} from '../src/services/outcome-narrative/prompt.js';
import {
  RULES_NARRATIVE_PROMPT_VERSION,
  RulesNarrativeGenerator,
  buildRulesNarrative,
} from '../src/services/outcome-narrative/rules-generator.js';
import { NARRATIVE_CHANGES, type NarrativeInput } from '../src/services/outcome-narrative/types.js';
import {
  type OutcomeReviewResponse,
  toNarrativeInput,
} from '../src/services/outcome-narrative/user-provider-client.js';
import { validateNarrative } from '../src/services/outcome-narrative/validator.js';
import { REJECTED_REPLY_ENV, REJECTED_REPLY_FILE } from '../src/services/rejected-replies.js';
import { setUsageSink } from '../src/services/usage/recorder.js';

/** A user-provider outcome-review reply as it is on the wire, with fictitious names only. */
const REVIEW: OutcomeReviewResponse & Record<string, unknown> = {
  profile_id: '11111111-1111-4111-8111-111111111111',
  evaluated_at: '2026-11-03T09:14:22.000Z',
  current_state: 'reverse',
  review_required: false,
  plan_version: 2,
  outcomes: [
    { id: 'o1', period_start: '2026-10-07', period_end: '2026-11-03', adherence_pct: 71.43 },
    { id: 'o0', period_start: '2026-09-09', period_end: '2026-10-06', adherence_pct: null },
  ] as never,
  adherence: { overall_pct: 71.43, days: 28, check_in_count: 20, expected_total: 28 } as never,
  check_in_streak: { current_days: 3 } as never,
  classification: { available: true, id: 'c1' },
  domains: [
    {
      domain: 'metabolic',
      baseline_status: 'reverse',
      confirmed: { score: 3, status: 'reverse' },
      latest_classification: { score: 2, status: 'restore' },
      trend_vs_baseline: 'improved',
    },
    {
      domain: 'cardiovascular',
      baseline_status: 'restore',
      confirmed: { score: 2, status: 'restore' },
      latest_classification: { score: 3, status: 'reverse' },
      trend_vs_baseline: 'worse',
    },
    {
      domain: 'gut',
      baseline_status: 'restore',
      confirmed: { score: 2, status: 'restore' },
      latest_classification: null,
      trend_vs_baseline: 'unchanged',
    },
    {
      domain: 'sleep_recovery',
      baseline_status: null,
      confirmed: null,
      latest_classification: { score: 1, status: 'optimise' },
      trend_vs_baseline: null,
    },
  ] as never,
  transition_review: {
    outcome: 'criteria_not_met',
    forward_target: 'restore',
    meets_suggested_criteria: false,
    step_back_target: null,
    blocked_by_count: 2,
    criteria_version: 'tc-1',
  },
  open_red_flags: [
    { id: 'f1', flag_key: 'severe_hypertension', source: 'clinician', raised_at: 'x' },
  ],
  reassessments: { pending_count: 1, pending: [{ id: 'r1', reason: 'check_in' }] },
  reviews: [
    {
      id: 'v1',
      decision: 'adjust_plan',
      note: 'zq-private-note: Mr Example prefers evenings',
    },
  ] as never,
};

const input = (): NarrativeInput => toNarrativeInput(REVIEW);

const goodReply = (over: Record<string, unknown> = {}) => ({
  contract: 'outcome-narrative-v1',
  summary:
    'Metabolic health is better than at baseline while cardiovascular is worse. Adherence was 71% over 28 days. The transition review does not yet find the criteria met.',
  domain_notes: [
    { domain: 'metabolic', change: 'improved', text: 'Metabolic moved from reverse to restore.' },
    {
      domain: 'cardiovascular',
      change: 'worse',
      text: 'Cardiovascular moved from restore to reverse.',
    },
  ],
  discussion_points: [
    'Ask what changed for the cardiovascular domain since baseline.',
    'Consider whether the open red flag is still current.',
  ],
  ...over,
});
const modelReply = (text: string, extra: Record<string, unknown> = {}) => ({
  content: [{ type: 'text', text }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 10, output_tokens: 20 },
  ...extra,
});

describe('toNarrativeInput: what a generator is allowed to see', () => {
  test('reduces the review to facts', () => {
    const n = input();
    expect(n.stage).toBe('reverse');
    expect(n.adherence).toEqual({
      overallPct: 71.43,
      days: 28,
      checkInCount: 20,
      expectedTotal: 28,
    });
    expect(n.checkInStreakDays).toBe(3);
    expect(n.domains.map((d) => [d.domain, d.currentStatus, d.change])).toEqual([
      ['metabolic', 'restore', 'improved'],
      ['cardiovascular', 'reverse', 'worse'],
      // no classification: the confirmed status stands in
      ['gut', 'restore', 'unchanged'],
      // no baseline: change is unknown, never invented
      ['sleep_recovery', 'optimise', 'unknown'],
    ]);
    expect(n.transitionReview).toMatchObject({
      available: true,
      outcome: 'criteria_not_met',
      blockedByCount: 2,
    });
    expect(n.openFlagKeys).toEqual(['severe_hypertension']);
    expect(n.pendingReassessmentReasons).toEqual(['check_in']);
    expect(n.recentDecisions).toEqual(['adjust_plan']);
  });

  test('no id, date of an event or clinician note text survives', () => {
    const flat = JSON.stringify(input());
    expect(flat).not.toContain('zq-private-note');
    expect(flat).not.toContain('Mr Example');
    expect(flat).not.toContain(REVIEW.profile_id as string);
  });

  test('an unavailable transition review is carried as unavailable', () => {
    const n = toNarrativeInput({ ...REVIEW, transition_review: { unavailable: true } });
    expect(n.transitionReview).toEqual({ available: false });
  });
});

describe('rules narrative', () => {
  test('is valid against the contract and the validator, with a note per domain', () => {
    const n = buildRulesNarrative(input());
    expect(validateNarrative(n, input()).ok).toBe(true);
    expect(n.contract).toBe('outcome-narrative-v1');
    expect(n.domain_notes.map((d) => d.domain)).toEqual(input().domains.map((d) => d.domain));
    expect(n.domain_notes.map((d) => d.change)).toEqual([
      'improved',
      'worse',
      'unchanged',
      'unknown',
    ]);
  });

  test('says what the data shows: figures, flags, the transition review', () => {
    const n = buildRulesNarrative(input());
    expect(n.summary).toContain('1 improved, 1 worse, 1 unchanged of 3 compared domains');
    expect(n.summary).toContain('1 domain has no baseline yet');
    expect(n.domain_notes[3]?.text).toContain('no baseline yet');
    expect(n.summary).toContain('71.43%');
    expect(n.summary).toContain('severe hypertension');
    expect(n.summary).toContain('not met yet');
    expect(n.discussion_points.join(' ')).toContain('open red flags');
    expect(n.discussion_points.join(' ')).toContain('cardiovascular');
  });

  test('is deterministic', () => {
    expect(buildRulesNarrative(input())).toEqual(buildRulesNarrative(input()));
  });

  test('never states a decision, a medicine or a diagnosis, for any transition outcome', () => {
    for (const outcome of [
      'meets_suggested_criteria',
      'criteria_not_met',
      'step_back_suggested',
      'insufficient_data',
      'no_change',
    ]) {
      const n = toNarrativeInput({
        ...REVIEW,
        transition_review: {
          outcome,
          forward_target: 'restore',
          meets_suggested_criteria: outcome === 'meets_suggested_criteria',
          step_back_target: 'reverse',
          blocked_by_count: 1,
        },
      });
      const text = buildRulesNarrative(n);
      expect(validateNarrative(text, n).ok).toBe(true);
    }
    const t = buildRulesNarrative(
      toNarrativeInput({
        ...REVIEW,
        transition_review: {
          outcome: 'meets_suggested_criteria',
          forward_target: 'restore',
          meets_suggested_criteria: true,
          step_back_target: null,
          blocked_by_count: 0,
        },
      }),
    );
    expect(t.summary).toContain('Only the lead physician can confirm a stage change');
  });

  test('every status/trend/adherence combination passes its own validator', () => {
    for (const change of NARRATIVE_CHANGES) {
      for (const pct of [null, 0, 55, 100]) {
        for (const flags of [[], ['gi_bleeding', 'made_up_flag']]) {
          const n: NarrativeInput = {
            ...input(),
            adherence: {
              overallPct: pct,
              days: 28,
              checkInCount: pct === null ? 0 : 3,
              expectedTotal: pct === null ? 0 : 10,
            },
            openFlagKeys: flags,
            domains: [
              { domain: 'liver', baselineStatus: 'restore', currentStatus: 'restore', change },
            ],
          };
          const r = validateNarrative(buildRulesNarrative(n), n);
          expect(r.ok).toBe(true);
        }
      }
    }
  });

  test('a domain with no evidence is said so, and is not counted as compared', () => {
    const n: NarrativeInput = {
      ...input(),
      domains: [
        {
          domain: 'liver',
          baselineStatus: null,
          currentStatus: 'insufficient_data',
          change: 'unknown',
        },
        { domain: 'gut', baselineStatus: 'restore', currentStatus: 'optimise', change: 'improved' },
      ],
    };
    const out = buildRulesNarrative(n);
    expect(out.domain_notes[0]?.text).toBe('liver: no evidence recorded yet.');
    expect(out.summary).toContain('1 improved of 1 compared domain.');
    expect(out.summary).not.toContain('no baseline yet');
    expect(validateNarrative(out, n).ok).toBe(true);
  });

  test('an unknown flag key is not echoed', () => {
    const n = buildRulesNarrative({ ...input(), openFlagKeys: ['zq_made_up_flag'] });
    expect(JSON.stringify(n)).not.toContain('zq_made_up');
    expect(n.summary).toContain('another red flag');
  });

  test('empty review: no domain comparison, still valid', () => {
    const n: NarrativeInput = {
      ...input(),
      domains: [],
      openFlagKeys: [],
      pendingReassessmentReasons: [],
    };
    const out = buildRulesNarrative(n);
    expect(out.summary).toContain('No domain has a baseline');
    expect(out.domain_notes).toEqual([]);
    expect(validateNarrative(out, n).ok).toBe(true);
  });

  test('the generator reports rules, no model, its label, and no tokens', async () => {
    const g = new RulesNarrativeGenerator();
    const r = await g.generate(input());
    expect(g.name).toBe('rules');
    expect(g.modelId).toBeNull();
    expect(g.promptVersion).toBe(RULES_NARRATIVE_PROMPT_VERSION);
    expect(r).toMatchObject({ refused: false, tokens: null });
  });
});

describe('validator', () => {
  const verdict = (raw: unknown) => validateNarrative(raw, input());

  test('accepts a well-formed narrative', () => {
    expect(verdict(goodReply())).toMatchObject({ ok: true });
  });

  test('shared diagnosis-claim patterns apply both ways (benign passes, claims refused)', () => {
    const benign = [
      'Bring any questions you have to the review.',
      'Tell the team any concerns you have.',
      'If you have questions, ask the clinician.',
    ];
    for (const text of benign) {
      const r = verdict(goodReply({ discussion_points: [text] }));
      expect(r).toMatchObject({ ok: true });
    }
    const claims = [
      'You have diabetes.',
      'You have prediabetes and need to act.',
      'You have a metabolic condition.',
      'Your results show you have fatty liver.',
      'You were diagnosed with hypertension.',
      'You have a thyroid disorder.',
    ];
    for (const text of claims) {
      const r = verdict(goodReply({ discussion_points: [text] }));
      expect(r).toMatchObject({ ok: false });
    }
    // the summary and a domain note are checked the same way
    expect(verdict(goodReply({ summary: 'You have diabetes.' }))).toMatchObject({ ok: false });
  });

  test('domain notes may be fewer than the domains, never more or unknown', () => {
    expect(verdict(goodReply({ domain_notes: [] })).ok).toBe(true);
    const liver = { domain: 'liver', change: 'improved', text: 'Liver looks better.' };
    expect(verdict(goodReply({ domain_notes: [liver] }))).toMatchObject({ ok: false });
    const dup = goodReply().domain_notes[0];
    expect(verdict(goodReply({ domain_notes: [dup, dup] }))).toMatchObject({ ok: false });
    const bogus = { domain: 'heart', change: 'improved', text: 'x' };
    expect(verdict(goodReply({ domain_notes: [bogus] }))).toMatchObject({ ok: false });
  });

  test('a change that disagrees with the review is rejected (no invented improvement)', () => {
    const lie = [
      { domain: 'cardiovascular', change: 'improved', text: 'Cardiovascular improved.' },
    ];
    const r = verdict(goodReply({ domain_notes: lie }));
    expect(r).toMatchObject({ ok: false, reason: 'invalid_output' });
    expect(r.ok ? '' : r.detail).toContain('does not match the review');
  });

  test('shape: contract, extra fields, missing parts and length caps', () => {
    const bad: unknown[] = [
      null,
      'text',
      goodReply({ contract: 'outcome-narrative-v2' }),
      goodReply({ extra: 1 }),
      goodReply({ summary: '' }),
      goodReply({ summary: 'x'.repeat(701) }),
      goodReply({ discussion_points: [] }),
      goodReply({ discussion_points: Array.from({ length: 7 }, () => 'Ask.') }),
      goodReply({ discussion_points: ['x'.repeat(261)] }),
      goodReply({
        domain_notes: [{ domain: 'metabolic', change: 'improved', text: 'x'.repeat(301) }],
      }),
      goodReply({ domain_notes: [{ domain: 'metabolic', change: 'better', text: 'x' }] }),
      goodReply({
        domain_notes: [{ domain: 'metabolic', change: 'improved', text: 'x', extra: 1 }],
      }),
    ];
    for (const raw of bad)
      expect(verdict(raw)).toMatchObject({ ok: false, reason: 'invalid_output' });
    // the caps are inclusive
    expect(
      verdict(
        goodReply({
          summary: 'x'.repeat(700),
          discussion_points: Array.from({ length: 6 }, () => 'y'.repeat(260)),
        }),
      ).ok,
    ).toBe(true);
  });

  test('wording: medicines, doses, diagnoses, decisions and markup are rejected in every field', () => {
    const phrases = [
      'Consider whether metformin is still needed.',
      'Ask about the 500 mg evening dose.',
      'Ask whether insulin should be reduced.',
      'The patient should stop taking medicines.',
      'You have diabetes and need follow-up.',
      'This confirms the diagnosis of fatty liver.',
      'The treatment cures the problem.',
      'The patient has been moved to restore.',
      'The patient should be discharged.',
      'We will approve the plan change.',
      'The plan was approved.',
      'See <b>this</b> link.',
      'More at https://example.org/x',
    ];
    const fields: ((p: string) => unknown)[] = [
      (p) => goodReply({ summary: p }),
      (p) => goodReply({ discussion_points: [p] }),
      (p) => goodReply({ domain_notes: [{ domain: 'metabolic', change: 'improved', text: p }] }),
    ];
    for (const phrase of phrases) {
      for (const f of fields) {
        expect(verdict(f(phrase))).toMatchObject({ ok: false });
      }
    }
  });

  test('ordinary clinical talk is not over-blocked', () => {
    const fine = [
      'Ask whether the evening walk is still realistic.',
      'Consider whether the suggested step back should be discussed at this review.',
      'Adherence fell to 55% over 28 days.',
      'Ask the lead physician to review medicines.',
    ];
    for (const p of fine) expect(verdict(goodReply({ discussion_points: [p] })).ok).toBe(true);
  });
});

describe('model request', () => {
  test('body: Anthropic messages format, temperature 0, the registered system prompt, capped output', () => {
    const body = JSON.parse(buildNarrativeRequestBody(input()));
    expect(body.anthropic_version).toBe('bedrock-2023-05-31');
    expect(body.temperature).toBe(0);
    expect(body.max_tokens).toBe(NARRATIVE_MAX_OUTPUT_TOKENS);
    expect(body.system).toBe(NARRATIVE_SYSTEM_PROMPT);
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].role).toBe('user');
    expect(body.messages[0].content[0].text).toBe(buildNarrativeUserPrompt(input()));
  });

  test('the prompt carries the figures and none of the private material', () => {
    const p = buildNarrativeUserPrompt(input());
    expect(p).toContain('<review_data>');
    expect(p).toContain('metabolic: reverse -> restore, improved');
    expect(p).toContain('sleep_recovery: no baseline -> optimise, unknown');
    expect(p).toContain('71.43%');
    expect(p).toContain('severe_hypertension');
    expect(p).toContain('adjust_plan');
    expect(p).not.toContain('zq-private-note');
    expect(p).not.toContain(REVIEW.profile_id as string);
    expect(NARRATIVE_SYSTEM_PROMPT).toContain('NEVER name a medicine');
    expect(NARRATIVE_SYSTEM_PROMPT).toContain('outcome-narrative-v1');
    expect(NARRATIVE_PROMPT_VERSION).toBe('outcome-narrative-1');
  });
});

describe('interpretNarrativeReply over recorded reply strings', () => {
  const rejectedDir = mkdtempSync(join(tmpdir(), 'narrative-rejected-'));
  afterEach(() => {
    Reflect.deleteProperty(process.env, REJECTED_REPLY_ENV);
  });
  const lines = () => {
    try {
      return readFileSync(join(rejectedDir, REJECTED_REPLY_FILE), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };

  test('a valid reply is a narrative', () => {
    const r = interpretNarrativeReply(modelReply(JSON.stringify(goodReply())), input());
    expect(r).toMatchObject({ refused: false });
    expect(r.refused ? null : r.narrative.contract).toBe('outcome-narrative-v1');
  });

  test('JSON inside a code fence or after a sentence is read; nothing is repaired', () => {
    const fenced = `Here is the briefing:\n\`\`\`json\n${JSON.stringify(goodReply())}\n\`\`\``;
    expect(interpretNarrativeReply(modelReply(fenced), input())).toMatchObject({ refused: false });
    const sloppy = JSON.stringify(
      goodReply({ domain_notes: [{ domain: 'metabolic', change: 'better', text: 'x' }] }),
    );
    expect(interpretNarrativeReply(modelReply(sloppy), input())).toMatchObject({
      refused: true,
      reason: 'invalid_output',
    });
  });

  test('refusals map to reasons the service falls back on', () => {
    const cases: [
      ReturnType<typeof modelReply> | { content?: never[]; stop_reason?: string },
      string,
    ][] = [
      [modelReply('', { stop_reason: 'refusal' }), 'model_refused'],
      [modelReply('{"contract":', { stop_reason: 'max_tokens' }), 'malformed_output'],
      [{ content: [] }, 'malformed_output'],
      [modelReply('I cannot help with that.'), 'malformed_output'],
      [modelReply('{ not json }'), 'malformed_output'],
      [
        modelReply(JSON.stringify(goodReply({ summary: 'Start metformin 500 mg daily.' }))),
        'invalid_output',
      ],
      [modelReply(JSON.stringify({ contract: 'outcome-narrative-v1' })), 'invalid_output'],
    ];
    for (const [reply, reason] of cases) {
      expect(interpretNarrativeReply(reply, input())).toMatchObject({ refused: true, reason });
    }
  });

  test('a refusal detail is short and holds none of the reply text', () => {
    const r = interpretNarrativeReply(
      modelReply(JSON.stringify(goodReply({ summary: 'Start metformin 500 mg zq-leak.' }))),
      input(),
    );
    expect(r.refused && r.detail.length <= 200).toBe(true);
    expect(JSON.stringify(r)).not.toContain('zq-leak');
  });

  test('rejected replies are captured only when REJECTED_REPLY_DIR is set', () => {
    const bad = modelReply(
      JSON.stringify(goodReply({ summary: 'Start metformin 500 mg zq-captured.' })),
    );
    interpretNarrativeReply(bad, input());
    expect(lines()).toHaveLength(0);
    process.env[REJECTED_REPLY_ENV] = rejectedDir;
    interpretNarrativeReply(bad, input());
    interpretNarrativeReply(modelReply('no json here'), input());
    interpretNarrativeReply(modelReply('{"a":', { stop_reason: 'max_tokens' }), input());
    interpretNarrativeReply(modelReply(JSON.stringify(goodReply())), input()); // valid: not captured
    const got = lines();
    expect(got.map((l) => l.purpose)).toEqual([
      'outcome_narrative',
      'outcome_narrative',
      'outcome_narrative',
    ]);
    expect(got[0].reason).toContain('invalid_output');
    expect(got[0].reply).toContain('zq-captured');
    expect(got[2].reason).toBe('max_tokens');
  });
});

describe('Bedrock generator', () => {
  test('a real unreachable model (SDK client, dead local port): refusal and one error row, nothing fabricated', async () => {
    const rows: NewAiUsageRow[] = [];
    setUsageSink(async (row) => {
      rows.push(row);
    });
    const g = new BedrockNarrativeGenerator({
      modelId: 'apac.anthropic.claude-3-5-sonnet-20241022-v2:0',
    });
    (g as unknown as { client: unknown }).client = new BedrockRuntimeClient({
      region: 'ap-south-1',
      endpoint: 'http://127.0.0.1:9',
      credentials: { accessKeyId: 'AKIAEXAMPLEDEADLOCAL', secretAccessKey: 'dead-local-secret' },
      maxAttempts: 1,
    });
    const r = await g.generate(input(), { profileId: 'p1', actorAuthId: 'a1' });
    setUsageSink(null);
    expect(r).toMatchObject({ refused: true, reason: 'model_unreachable' });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'model',
      provider: 'bedrock',
      purpose: 'outcome_narrative',
      prompt_version: NARRATIVE_PROMPT_VERSION,
      status: 'error',
      input_tokens: 0,
      output_tokens: 0,
      profile_id: 'p1',
      actor_auth_id: 'a1',
    });
    expect(rows[0]?.error_code).toBeTruthy();
    expect(rows[0]?.cost_usd).toBeNull();
  });

  test('constructing the generator creates no client and touches no AWS', () => {
    const g = new BedrockNarrativeGenerator();
    expect((g as unknown as { client: unknown }).client).toBeNull();
    expect(g.name).toBe('bedrock');
    expect(g.promptVersion).toBe(NARRATIVE_PROMPT_VERSION);
    expect(g.modelId.length).toBeGreaterThan(0);
  });
});
