/**
 * Report sections: the contract, the ordering, the deterministic writer and the model
 * writer's prompt and reply handling. Pure functions over hand-written reply text: no
 * database, no network, no AWS, no client object, no stub.
 *
 * Metering of a model answer needs a model that answers: see plan/rro/real-pipeline.md.
 * The outage path is report-sections.e2e.ts / usage-metering.test.ts (real SDK, dead port).
 *
 *   set -a; source .env; set +a; bun test test/report-sections.test.ts
 */
import { describe, expect, test } from 'bun:test';
import type { REPORT_SECTION_TYPES } from '@longeny/types';
import {
  REPORT_SECTIONS_CONTRACT,
  reportSectionsOutputSchema,
  reportSectionsQuerySchema,
} from '@longeny/validators';
import { orderSections } from '../src/services/report-sections.service.js';
import {
  BedrockSectionsWriter,
  sectionsFromReply,
} from '../src/services/report-sections/bedrock-writer.js';
import { buildSectionsUserPrompt } from '../src/services/report-sections/prompt.js';
import {
  RULES_SECTIONS_MODEL,
  RulesSectionsWriter,
  writeDeterministicSections,
} from '../src/services/report-sections/rules-writer.js';
import type { SectionMarker } from '../src/services/report-sections/types.js';

const marker = (over: Partial<SectionMarker> = {}): SectionMarker => ({
  markerCode: 'hba1c',
  name: 'HbA1c',
  panel: 'Diabetes',
  value: 6.2,
  unit: '%',
  comparator: '=',
  tier: 'high',
  noTierReason: null,
  optimalBand: { min: 5.2, max: 5.4, unit: '%' },
  provisional: true,
  ...over,
});

const draft = (type: (typeof REPORT_SECTION_TYPES)[number], title: string, extra = {}) => ({
  type,
  markerCode: null,
  title,
  body: 'text',
  severity: null,
  ...extra,
});

describe('contract', () => {
  const valid = {
    contract: REPORT_SECTIONS_CONTRACT,
    sections: [draft('summary', 'Overall'), draft('flag', 'High', { severity: 'attention' })],
  };

  test('a well-formed reply parses, with nulls defaulted', () => {
    const parsed = reportSectionsOutputSchema.parse({
      contract: REPORT_SECTIONS_CONTRACT,
      sections: [{ type: 'summary', title: 'Overall', body: 'Fine.' }],
    });
    expect(parsed.sections[0]?.markerCode).toBeNull();
    expect(parsed.sections[0]?.severity).toBeNull();
    expect(reportSectionsOutputSchema.safeParse(valid).success).toBe(true);
  });

  test.each([
    ['wrong contract', { ...valid, contract: 'sections-v0' }],
    ['no sections', { ...valid, sections: [] }],
    ['unknown type', { ...valid, sections: [draft('diagnosis' as never, 'x')] }],
    ['unknown severity', { ...valid, sections: [draft('flag', 'x', { severity: 'fatal' })] }],
    ['a flag with no severity', { ...valid, sections: [draft('flag', 'x')] }],
    ['a red flag with no severity', { ...valid, sections: [draft('red_flag', 'x')] }],
    ['a marker card with no marker', { ...valid, sections: [draft('marker_card', 'x')] }],
    ['an empty body', { ...valid, sections: [draft('summary', 'x', { body: '  ' })] }],
    [
      'a bad marker code',
      { ...valid, sections: [draft('flag', 'x', { markerCode: 'HbA1c', severity: 'info' })] },
    ],
    ['two summaries', { ...valid, sections: [draft('summary', 'a'), draft('summary', 'b')] }],
    [
      'too many sections',
      { ...valid, sections: Array.from({ length: 61 }, (_, i) => draft('suggestion', `s${i}`)) },
    ],
  ])('rejects %s', (_name, body) => {
    expect(reportSectionsOutputSchema.safeParse(body).success).toBe(false);
  });

  test('the query accepts a known type and refuses an unknown one', () => {
    expect(reportSectionsQuerySchema.parse({ type: 'flag' }).type).toBe('flag');
    expect(reportSectionsQuerySchema.parse({}).type).toBeUndefined();
    expect(reportSectionsQuerySchema.safeParse({ type: 'nope' }).success).toBe(false);
  });
});

describe('ordering', () => {
  test('type order first, the writer’s own order within a type, numbered from 0', () => {
    const ordered = orderSections([
      draft('next_step', 'n1'),
      draft('flag', 'f1', { severity: 'info' }),
      draft('summary', 's'),
      draft('flag', 'f2', { severity: 'info' }),
      draft('red_flag', 'r', { severity: 'critical' }),
      draft('suggestion', 'g'),
      draft('marker_card', 'm', { markerCode: 'hba1c' }),
    ]);
    expect(ordered.map((s) => s.title)).toEqual(['s', 'r', 'f1', 'f2', 'm', 'g', 'n1']);
    expect(ordered.map((s) => s.sortOrder)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  test('does not reorder an input that is already in order', () => {
    const input = [draft('summary', 'a'), draft('suggestion', 'b'), draft('suggestion', 'c')];
    expect(orderSections(input).map((s) => s.title)).toEqual(['a', 'b', 'c']);
  });
});

describe('deterministic writer', () => {
  const markers = [
    marker(),
    marker({
      markerCode: 'fbs',
      name: 'Fasting glucose',
      value: 90,
      unit: 'mg/dL',
      tier: 'optimal',
      optimalBand: null,
      provisional: false,
    }),
    marker({ markerCode: 'ldl', name: 'LDL', tier: 'sub_optimal', value: 120 }),
    marker({ markerCode: 'x', name: 'X', tier: null, noTierReason: 'needs_review' as never }),
    marker({ markerCode: null, name: null, tier: null, provisional: true }),
  ];

  test('its own output satisfies the contract', () => {
    expect(
      reportSectionsOutputSchema.safeParse(writeDeterministicSections({ markers })).success,
    ).toBe(true);
  });

  test('writes a summary, a flag for a high value, and a card for each recognised marker', () => {
    const { sections } = writeDeterministicSections({ markers });
    expect(sections.filter((s) => s.type === 'summary')).toHaveLength(1);
    expect(sections.filter((s) => s.type === 'flag').map((s) => s.markerCode)).toEqual(['hba1c']);
    expect(sections.filter((s) => s.type === 'marker_card')).toHaveLength(4);
  });

  test('never writes a red flag: that is a clinician’s call', () => {
    const { sections } = writeDeterministicSections({ markers });
    expect(sections.some((s) => s.type === 'red_flag')).toBe(false);
  });

  test('says a value is unconfirmed, and never invents a tier for an unplaced one', () => {
    const { sections } = writeDeterministicSections({ markers });
    expect(sections.find((s) => s.type === 'flag')?.body).toContain('not been confirmed');
    const card = sections.find((s) => s.type === 'marker_card' && s.markerCode === 'x');
    expect(card?.body).toContain('could not be placed');
  });

  test('is repeatable', () => {
    expect(writeDeterministicSections({ markers })).toEqual(
      writeDeterministicSections({ markers }),
    );
  });

  test('the writer object identifies itself as deterministic', async () => {
    const w = new RulesSectionsWriter();
    expect(w.modelId).toBe(RULES_SECTIONS_MODEL);
    expect(reportSectionsOutputSchema.safeParse(await w.write({ markers })).success).toBe(true);
  });
});

describe('model writer', () => {
  const reply = (text: string) => ({ content: [{ type: 'text', text }] });

  test('constructing it creates no AWS client; it names itself and its prompt version', () => {
    const w = new BedrockSectionsWriter();
    expect((w as unknown as { client: unknown }).client).toBeNull();
    expect(w.name).toBe('bedrock');
    expect(w.promptVersion).toBeTruthy();
  });

  test('a fenced JSON reply yields the object, untouched', () => {
    expect(
      sectionsFromReply(reply('```json\n{"contract":"sections-v1","sections":[]}\n```')),
    ).toEqual({ contract: 'sections-v1', sections: [] });
    expect(sectionsFromReply(reply('Here: {"contract":"sections-v1","sections":[]} done'))).toEqual(
      { contract: 'sections-v1', sections: [] },
    );
  });

  test.each([
    ['a reply with no JSON', reply('I cannot help with that.')],
    ['broken JSON', reply('{"contract": ')],
    ['no text part', { content: [] }],
    ['no content', {}],
  ])('%s is a 502 AI_INVALID_RESPONSE, nothing fabricated', (_n, r) => {
    expect(() => sectionsFromReply(r)).toThrow(
      expect.objectContaining({ statusCode: 502, code: 'AI_INVALID_RESPONSE' }),
    );
  });

  test('the prompt carries values and tiers, no free text from the report', () => {
    const prompt = buildSectionsUserPrompt({
      markers: [marker(), marker({ markerCode: null, name: null })],
    });
    expect(prompt).toContain('"markerCode":"hba1c"');
    expect(prompt).toContain('<values>');
    expect(prompt).not.toMatch(/printed|snippet/i);
  });
});
