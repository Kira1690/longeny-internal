/**
 * Report sections: the contract, the ordering, the deterministic writer and the
 * metering of the model writer. No database and no network: the usage sink and
 * the Bedrock client are stubbed at their boundaries.
 *
 *   set -a; source .env; set +a; bun test test/report-sections.test.ts
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { REPORT_SECTION_TYPES } from '@longeny/types';
import {
  REPORT_SECTIONS_CONTRACT,
  reportSectionsOutputSchema,
  reportSectionsQuerySchema,
} from '@longeny/validators';
import { orderSections } from '../src/services/report-sections.service.js';
import { BedrockSectionsWriter } from '../src/services/report-sections/bedrock-writer.js';
import { buildSectionsUserPrompt } from '../src/services/report-sections/prompt.js';
import {
  RULES_SECTIONS_MODEL,
  RulesSectionsWriter,
  writeDeterministicSections,
} from '../src/services/report-sections/rules-writer.js';
import type { SectionMarker } from '../src/services/report-sections/types.js';
import { setUsageSink } from '../src/services/usage/recorder.js';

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

afterEach(() => setUsageSink(null));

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
  const ctx = { profileId: crypto.randomUUID(), documentId: crypto.randomUUID() };

  function writerWith(send: (cmd: unknown) => Promise<unknown>) {
    const w = new BedrockSectionsWriter();
    (w as unknown as { client: unknown }).client = { send };
    return w;
  }
  const reply = (text: string, usage = { input_tokens: 500, output_tokens: 200 }) => ({
    body: new TextEncoder().encode(JSON.stringify({ content: [{ type: 'text', text }], usage })),
  });

  test('every call is metered under report_sections with the prompt version', async () => {
    const rows: Record<string, unknown>[] = [];
    setUsageSink(async (row) => void rows.push(row as never));
    const w = writerWith(async () =>
      reply('```json\n{"contract":"sections-v1","sections":[]}\n```'),
    );
    const out = await w.write({ markers: [marker()] }, ctx);
    expect(out).toEqual({ contract: 'sections-v1', sections: [] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'model',
      purpose: 'report_sections',
      status: 'ok',
      input_tokens: 500,
      output_tokens: 200,
      document_id: ctx.documentId,
      profile_id: ctx.profileId,
      prompt_version: w.promptVersion,
    });
  });

  test('a failed call is metered as an error and surfaces as 503, nothing fabricated', async () => {
    const rows: Record<string, unknown>[] = [];
    setUsageSink(async (row) => void rows.push(row as never));
    const w = writerWith(async () => {
      throw Object.assign(new Error('boom'), { name: 'ThrottlingException' });
    });
    await expect(w.write({ markers: [marker()] }, ctx)).rejects.toMatchObject({ statusCode: 503 });
    expect(rows[0]).toMatchObject({ purpose: 'report_sections', status: 'error' });
  });

  test('a reply with no JSON is a 502', async () => {
    setUsageSink(async () => {});
    const w = writerWith(async () => reply('I cannot help with that.'));
    await expect(w.write({ markers: [marker()] }, ctx)).rejects.toMatchObject({
      statusCode: 502,
      code: 'AI_INVALID_RESPONSE',
    });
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
