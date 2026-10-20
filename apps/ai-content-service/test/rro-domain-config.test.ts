/**
 * The RRO domain configuration against the client's framework (section 5-8) and the
 * marker -> domain map against the biomarker dictionary. Pure: no database.
 *
 *   bun test apps/ai-content-service/test/rro-domain-config.test.ts
 */
import { describe, expect, test } from 'bun:test';
import { RRO_DOMAINS, RRO_RED_FLAG_CODES } from '@longeny/types';
import { parseRroDomainConfig } from '@longeny/validators';
import dictionary from '../src/db/reference-data/biomarker-reference.seed.json';
import markerSeed from '../src/db/reference-data/marker-domain.seed.json';
import { RRO_DOMAIN_CONFIG_V1 } from '../src/db/reference-data/rro-domain-config.v1.js';

const clone = () => structuredClone(RRO_DOMAIN_CONFIG_V1) as any;

describe('config v1 shape', () => {
  test('parses', () => {
    const cfg = parseRroDomainConfig(RRO_DOMAIN_CONFIG_V1);
    expect(cfg.version).toBe('v1');
  });

  test('eight domains, all critical (F1 default)', () => {
    expect(Object.keys(RRO_DOMAIN_CONFIG_V1.domains).sort()).toEqual([...RRO_DOMAINS].sort());
    for (const d of RRO_DOMAINS) expect(RRO_DOMAIN_CONFIG_V1.domains[d].critical).toBe(true);
  });

  test('indicator text matches framework section 5', () => {
    const d = RRO_DOMAIN_CONFIG_V1.domains;
    expect(d.metabolic.indicators.reverse).toEqual([
      'Diabetes',
      'prediabetes',
      'insulin resistance',
      'obesity',
    ]);
    expect(d.metabolic.indicators.restore).toEqual([
      'Stable glucose but poor metabolic capacity/body composition',
    ]);
    expect(d.metabolic.indicators.acute).toEqual(['Outside lifestyle state']);
    expect(d.cardiovascular.indicators.reverse).toContain('high ApoB');
    expect(d.cardiovascular.indicators.optimise).toEqual([
      'Controlled risk plus strong cardiovascular fitness',
    ]);
    expect(d.liver.indicators.reverse).toEqual(['Fatty liver', 'abnormal liver markers']);
    expect(d.gut.indicators.reverse).toContain('IBS-type dysfunction');
    expect(d.muscle_function.indicators.reverse).toContain('Sarcopenia');
    expect(d.brain_mental.indicators.restore).toContain('Brain fog');
    expect(d.sleep_recovery.indicators.reverse).toContain('sleep-apnoea risk');
    expect(d.nutrition_lifestyle.indicators.optimise).toEqual([
      'Precision nutrition and sustainable habits',
    ]);
  });

  test('inputs A-D (section 6)', () => {
    expect(RRO_DOMAIN_CONFIG_V1.inputs.map((i) => i.id)).toEqual(['A', 'B', 'C', 'D']);
    const byId = Object.fromEntries(RRO_DOMAIN_CONFIG_V1.inputs.map((i) => [i.id, i.items]));
    expect(byId.A).toContain('cardiovascular risk');
    expect(byId.B).toContain('brain fog');
    expect(byId.C).toContain('grip strength');
    expect(byId.D).toContain('social support');
  });

  test('scores 0-4 and gating rules as data (section 7)', () => {
    expect(RRO_DOMAIN_CONFIG_V1.scoring.scores.map((s) => s.score)).toEqual([0, 1, 2, 3, 4]);
    expect(RRO_DOMAIN_CONFIG_V1.scoring.scores[2]?.label).toBe('Restore-level deficit');
    const g = RRO_DOMAIN_CONFIG_V1.gating;
    expect(g.model).toBe('gating');
    expect(g.overall_reverse_if).toContainEqual({
      rule: 'any_critical_domain_score_gte',
      value: 3,
    });
    expect(g.overall_reverse_if).toContainEqual({ rule: 'red_flag' });
    expect(g.overall_restore_if).toContainEqual({ rule: 'any_domain_score_eq', value: 2 });
    expect(g.acute_score_forces_review).toBe(true);
  });

  test('nine red flags, each with keywords, action clinical review (section 8)', () => {
    expect(RRO_DOMAIN_CONFIG_V1.red_flags).toHaveLength(9);
    expect(RRO_DOMAIN_CONFIG_V1.red_flags.map((f) => f.code).sort()).toEqual(
      [...RRO_RED_FLAG_CODES].sort(),
    );
    const all = RRO_DOMAIN_CONFIG_V1.red_flags.flatMap((f) => f.keywords);
    expect(all).toContain('suicid');
    expect(all).toContain('gi bleeding');
    expect(all).toContain('unexplained weight loss');
    expect(RRO_DOMAIN_CONFIG_V1.red_flag_handling.action).toBe('clinical_review_required');
  });

  test('medication layer is proposed and never a domain; observation period 90', () => {
    const m = RRO_DOMAIN_CONFIG_V1.medication_layer;
    expect(m.status).toBe('proposed');
    expect(m.creates_domain).toBe(false);
    expect(m.rule.flag).toBe('layer_raised');
    expect(m.rule.polypharmacy_min_regular_medications).toBe(5);
    expect(Object.keys(RRO_DOMAIN_CONFIG_V1.domains)).not.toContain('medication');
    expect(RRO_DOMAIN_CONFIG_V1.observation_period_days).toBe(90);
  });

  test('carries no numeric lab thresholds', () => {
    const text = JSON.stringify(RRO_DOMAIN_CONFIG_V1.domains);
    expect(/\d/.test(text)).toBe(false);
  });
});

describe('config validator refuses a bad config', () => {
  test('missing domain', () => {
    const c = clone();
    c.domains.gut = undefined;
    expect(() => parseRroDomainConfig(c)).toThrow();
  });
  test('ninth domain', () => {
    const c = clone();
    c.domains.medication = c.domains.gut;
    expect(() => parseRroDomainConfig(c)).toThrow();
  });
  test('red flag without keywords', () => {
    const c = clone();
    c.red_flags[0].keywords = [];
    expect(() => parseRroDomainConfig(c)).toThrow();
  });
  test('duplicate red flag', () => {
    const c = clone();
    c.red_flags[1] = c.red_flags[0];
    expect(() => parseRroDomainConfig(c)).toThrow();
  });
  test('unknown gating rule', () => {
    const c = clone();
    c.gating.overall_reverse_if.push({ rule: 'average_score_gte', value: 2 });
    expect(() => parseRroDomainConfig(c)).toThrow();
  });
  test('score out of range', () => {
    const c = clone();
    c.gating.overall_reverse_if[0].value = 5;
    expect(() => parseRroDomainConfig(c)).toThrow();
  });
  test('medication layer that creates a domain', () => {
    const c = clone();
    c.medication_layer.creates_domain = true;
    expect(() => parseRroDomainConfig(c)).toThrow();
  });
});

describe('marker -> domain map', () => {
  const dictCodes = [...new Set(dictionary.rows.map((r) => r.markerCode))];
  const byMarker = new Map<string, typeof markerSeed.mappings>();
  for (const m of markerSeed.mappings) {
    byMarker.set(m.marker_code, [...(byMarker.get(m.marker_code) ?? []), m]);
  }

  test('every dictionary marker is mapped (test plan 1.3)', () => {
    const missing = dictCodes.filter((c) => !byMarker.has(c));
    expect(missing).toEqual([]);
  });

  test('no mapping for a marker outside the dictionary', () => {
    const extra = [...byMarker.keys()].filter((c) => !dictCodes.includes(c));
    expect(extra).toEqual([]);
  });

  test('domains valid, one primary per marker, no duplicate pair, rationale given', () => {
    const seen = new Set<string>();
    for (const [code, rows] of byMarker) {
      expect(rows.filter((r) => r.is_primary)).toHaveLength(1);
      for (const r of rows) {
        expect((RRO_DOMAINS as readonly string[]).includes(r.domain)).toBe(true);
        expect(r.rationale.length).toBeGreaterThan(5);
        const key = `${code}:${r.domain}`;
        expect(seen.has(key)).toBe(false);
        seen.add(key);
      }
    }
  });

  test('ApoB maps to cardiovascular (primary) and metabolic', () => {
    const rows = byMarker.get('apolipoprotein_b') ?? [];
    expect(rows.find((r) => r.is_primary)?.domain).toBe('cardiovascular');
    expect(rows.map((r) => r.domain).sort()).toEqual(['cardiovascular', 'metabolic']);
  });
});
