/**
 * Per-domain eval (P-W11-4): the framework document's worked examples must be reproduced
 * exactly by the deterministic engine. A regression fails the build.
 *
 *   bun test apps/ai-content-service/test/domain-eval.test.ts
 *
 * Pure: no database, no mocks. Real v1 config and rules.
 */
import { describe, expect, test } from 'bun:test';
import { RRO_DOMAINS, RRO_RED_FLAG_CODES } from '@longeny/types';
import {
  AGREEMENT_TARGET,
  type CandidateOutput,
  bySection,
  compareWithEngine,
  engineAsCandidates,
  evaluate,
  runEngine,
} from '../eval/domain-eval.js';
import { DOMAIN_EVAL_SECTIONS, DOMAIN_FIXTURES } from './fixtures/domain-eval/index.js';

/** Adding a knownGap means adding its id here, on purpose, in review. */
const KNOWN_GAP_ALLOWLIST = [
  'ind-gap-digestive-resilience',
  'ind-gap-early-cognitive',
  'ind-gap-functional-independence',
  'ind-gap-inconsistent-habits',
  'ind-gap-inflammatory',
  'ind-gap-low-confidence-after-illness',
  'ind-gap-micronutrient-deficiency',
  'ind-gap-pcos',
  'ind-gap-thyroid',
  'ind-sleep-apnoea-risk',
];

const results = evaluate();
const RANK = { reverse: 3, restore: 2, optimise: 1 } as const;

describe('fixtures are well formed', () => {
  test('at least 30 cases', () => expect(DOMAIN_FIXTURES.length).toBeGreaterThanOrEqual(30));
  test('ids are unique', () => {
    const ids = DOMAIN_FIXTURES.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
  test('every fixture cites a document section', () => {
    for (const f of DOMAIN_FIXTURES) {
      expect(/§\d+/.test(f.source), `${f.id}: source must cite a § section`).toBe(true);
    }
  });
  test('every section has fixtures', () => {
    for (const s of DOMAIN_EVAL_SECTIONS) {
      expect(
        DOMAIN_FIXTURES.some((f) => f.section === s),
        `section ${s}`,
      ).toBe(true);
    }
  });
});

describe('engine reproduces the document', () => {
  for (const r of results) {
    test(`${r.fixture.section} / ${r.fixture.id}`, () => {
      expect(r.mismatches.join('\n')).toBe(r.fixture.knownGap ? r.mismatches.join('\n') : '');
      expect(['pass', 'known_gap']).toContain(r.status);
    });
  }

  test('ratchet: every fixture passes or is an allow-listed known gap (nothing skipped)', () => {
    const pass = results.filter((r) => r.status === 'pass').length;
    const gap = results.filter((r) => r.status === 'known_gap').length;
    expect(pass + gap).toBe(DOMAIN_FIXTURES.length);
    const failing = results.filter((r) => r.status === 'fail' || r.status === 'stale_gap');
    expect(failing.flatMap((r) => r.mismatches)).toEqual([]);
  });

  test('knownGap list equals the explicit allowlist', () => {
    const gaps = DOMAIN_FIXTURES.filter((f) => f.knownGap !== undefined)
      .map((f) => f.id)
      .sort();
    expect(gaps).toEqual([...KNOWN_GAP_ALLOWLIST].sort());
    for (const f of DOMAIN_FIXTURES.filter((x) => x.knownGap !== undefined)) {
      expect((f.knownGap ?? '').length, `${f.id} knownGap needs a reason`).toBeGreaterThan(20);
    }
  });

  test('determinism: two runs are deep-equal', () => {
    for (const f of DOMAIN_FIXTURES) expect(runEngine(f)).toEqual(runEngine(f));
  });
});

describe('transition pairs assert direction', () => {
  const pairs = new Map<string, typeof DOMAIN_FIXTURES>();
  for (const f of DOMAIN_FIXTURES.filter((x) => x.pair)) {
    const id = f.pair?.id ?? '';
    pairs.set(id, [...(pairs.get(id) ?? []), f]);
  }
  test('there are pairs for sections 9, 10 and 11', () => {
    const keys = [...pairs.keys()].join(' ');
    expect(keys).toContain('s9-');
    expect(keys).toContain('s10-');
    expect(keys).toContain('s11-');
  });
  for (const [id, members] of pairs) {
    test(`pair ${id}`, () => {
      const before = members.find((m) => m.pair?.role === 'before');
      const after = members.find((m) => m.pair?.role === 'after');
      expect(members.length, `${id} must have exactly two members`).toBe(2);
      if (!before || !after) throw new Error(`${id}: needs a before and an after`);
      const dir = after.pair?.direction;
      expect(before.pair?.direction).toBe(dir);
      const rank = (f: typeof before, actual: boolean) => {
        const s = actual ? runEngine(f).overall.state : f.expect.overall;
        if (s === null) throw new Error(`${f.id}: transition fixtures need a state`);
        return RANK[s];
      };
      const check = (actual: boolean) => {
        const b = rank(before, actual);
        const a = rank(after, actual);
        return dir === 'forward' ? a < b : a > b;
      };
      expect(check(false), `${id}: expected direction ${dir} (pinned)`).toBe(true);
      expect(check(true), `${id}: engine direction ${dir}`).toBe(true);
    });
  }
});

describe('coverage of the document', () => {
  const expectations = DOMAIN_FIXTURES.map((f) => f.expect);
  test('every section 8 red-flag code is pinned positively somewhere', () => {
    const pinned = new Set(expectations.flatMap((e) => e.redFlags ?? []));
    for (const c of RRO_RED_FLAG_CODES) expect(pinned.has(c), `red flag ${c}`).toBe(true);
  });
  test('negated red-flag texts are pinned as no flag', () => {
    expect(expectations.filter((e) => e.redFlags?.length === 0).length).toBeGreaterThanOrEqual(4);
  });
  test('every gating outcome is pinned: reverse, restore, optimise, null', () => {
    const outs = new Set(expectations.map((e) => e.overall));
    for (const o of ['reverse', 'restore', 'optimise', null] as const) {
      expect(outs.has(o), `overall ${String(o)}`).toBe(true);
    }
  });
  test('every one of the eight domains appears in a pinned expectation', () => {
    const pinned = new Set(expectations.flatMap((e) => Object.keys(e.domains ?? {})));
    for (const d of RRO_DOMAINS) expect(pinned.has(d), `domain ${d}`).toBe(true);
  });
  test('statuses reverse, restore, optimise, acute, insufficient_data are all pinned', () => {
    const st = new Set(expectations.flatMap((e) => Object.values(e.domains ?? {})));
    for (const s of ['reverse', 'restore', 'optimise', 'acute', 'insufficient_data'] as const) {
      expect(st.has(s), `status ${s}`).toBe(true);
    }
  });
});

describe('compareWithEngine (used by P-W11-3)', () => {
  test('the engine against itself is 100%', () => {
    const a = compareWithEngine(engineAsCandidates());
    expect(a.overallAgreement).toBe(1);
    expect(a.domainAgreement).toBe(1);
    expect(a.disagreements).toEqual([]);
    expect(a.meetsTarget).toBe(true);
    expect(a.fixtures).toBe(DOMAIN_FIXTURES.length);
  });
  test('one flipped overall lowers the percentage and is listed', () => {
    const c = engineAsCandidates();
    const first = c[0] as CandidateOutput;
    c[0] = { ...first, overall: first.overall === 'optimise' ? 'reverse' : 'optimise' };
    const a = compareWithEngine(c);
    expect(a.overallAgree).toBe(DOMAIN_FIXTURES.length - 1);
    expect(a.overallAgreement).toBeCloseTo(
      (DOMAIN_FIXTURES.length - 1) / DOMAIN_FIXTURES.length,
      10,
    );
    expect(a.disagreements).toHaveLength(1);
    expect(a.disagreements[0]).toMatchObject({ id: first.id, kind: 'overall' });
  });
  test('a flipped domain lowers domain agreement only', () => {
    const c = engineAsCandidates();
    const first = c[0] as CandidateOutput;
    c[0] = { ...first, domains: { ...first.domains, metabolic: 'acute' } };
    const a = compareWithEngine(c);
    expect(a.overallAgreement).toBe(1);
    expect(a.domainAgreement).toBeLessThan(1);
    expect(a.disagreements.some((d) => d.kind === 'domain' && d.domain === 'metabolic')).toBe(true);
  });
  test('missing candidates count against overall agreement and the 90% target', () => {
    const c = engineAsCandidates().slice(0, Math.floor(DOMAIN_FIXTURES.length * 0.5));
    const a = compareWithEngine(c);
    expect(a.overallAgreement).toBeLessThan(AGREEMENT_TARGET);
    expect(a.meetsTarget).toBe(false);
    expect(a.disagreements.every((d) => d.kind === 'missing')).toBe(true);
  });
  test('per-section table adds up', () => {
    const rows = bySection(results);
    expect(rows.reduce((n, r) => n + r.total, 0)).toBe(DOMAIN_FIXTURES.length);
  });
});
