/**
 * The model fallback's prompt and the handling of its reply, without calling
 * the model: a canned reply for a page the parser hands over (value and unit
 * run together) goes through the same parsing, contract and shared checks as a
 * live reply.
 *
 *   bun test apps/ai-content-service/test/extraction-prompt.test.ts
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readingExtractionOutputSchema } from '@longeny/validators';
import { getDictionary } from '../src/services/biomarkers/dictionary.js';
import {
  createFakeExtractionModel,
  parseJsonObject,
} from '../src/services/biomarkers/extraction-model.js';
import {
  EXTRACTION_PROMPT_VERSION,
  buildSystemPrompt,
} from '../src/services/biomarkers/extraction-prompt.js';
import { createExtractionService } from '../src/services/biomarkers/extraction.service.js';
import type { ExistingReading, NewReading } from '../src/services/biomarkers/extraction.service.js';
import { checkReading } from '../src/services/biomarkers/shared-checks.js';
import type { ReportPageInput } from '../src/services/biomarkers/types.js';

const dictionary = getDictionary();
const GOLD = join(import.meta.dir, 'fixtures', 'gold', 'slices');
const pagesOf = (name: string): ReportPageInput[] =>
  (
    JSON.parse(readFileSync(join(GOLD, `${name}.pages.json`), 'utf8')) as {
      pages: { pageNumber: number; text: string }[];
    }
  ).pages.map((p) => ({ ...p, method: 'text_layer', tables: [], ocrConfidence: null }));

describe('prompt', () => {
  const system = buildSystemPrompt(dictionary);

  test('is versioned past the first prompt', () => {
    expect(EXTRACTION_PROMPT_VERSION).toBe('extract-2026-10-07.1');
  });

  test('states the rules the parser-hard pages need', () => {
    expect(system).toMatch(/ONE JSON object and nothing else/);
    expect(system).toMatch(/NEVER invent, infer or recall a range/);
    expect(system).toMatch(/"labRange" is null/);
    expect(system).toMatch(/character for character/);
    expect(system).toMatch(/Declare everything/);
    expect(system).toMatch(/"unmapped"/);
    expect(system).toMatch(/"unreadable"/);
    expect(system).toMatch(/run together|printed as one token/);
    expect(system).toMatch(/0 and O, 1 and l/);
  });

  test('lists the marker codes the model may use', () => {
    expect(system).toContain('- hba1c:');
    expect(system).toContain('- total_cholesterol:');
  });
});

describe('a canned reply for a page with value and unit run together', () => {
  const [page] = pagesOf('drlogy-hba1c--merged-value-unit') as [ReportPageInput];
  const line = 'GLYCOSYLATED HEMOGLOBIN, HbA1c 8.90%  High  < 5.70';
  const reply = {
    contract: 'extract-v1',
    readings: [
      {
        markerCode: 'hba1c',
        printedName: 'GLYCOSYLATED HEMOGLOBIN, HbA1c',
        rawValue: '8.90',
        value: 8.9,
        comparator: '=',
        unit: '%',
        labRange: { low: null, high: 5.7, text: '< 5.70' },
        measuredAt: null,
        page: 1,
        snippet: line,
        confidence: 0.97,
        uncertain: false,
        uncertainReason: null,
      },
    ],
    unmapped: [],
    unreadable: ['Reference Group grid (interpretation, not a result)'],
  };

  test('the line used in the reply is on the page', () => {
    expect(page.text).toContain(line);
  });

  test('a code-fenced reply is recovered and meets the contract', () => {
    const fenced = `\`\`\`json\n${JSON.stringify(reply)}\n\`\`\``;
    const parsed = readingExtractionOutputSchema.safeParse(parseJsonObject(fenced));
    expect(parsed.success).toBe(true);
  });

  test('the reading passes the shared checks against the page', () => {
    const parsed = readingExtractionOutputSchema.parse(parseJsonObject(JSON.stringify(reply)));
    expect(checkReading(parsed.readings[0] as never, page.text)).toEqual({ ok: true });
  });

  test('prose around the object, or a non-JSON reply, is refused', () => {
    expect(() => parseJsonObject('Here are the values: none')).toThrow();
    expect(() => parseJsonObject('{ "contract": ')).toThrow();
  });

  test('a reply that invents a range or edits the snippet is dropped and declared', async () => {
    const bad = {
      ...reply,
      readings: [{ ...reply.readings[0], snippet: 'GLYCOSYLATED HEMOGLOBIN, HbA1c 8.90 %  High' }],
    };
    const rows: NewReading[] = [];
    const service = createExtractionService({
      store: {
        loadPages: async () => [page],
        storeNew: async (_id, build) => {
          rows.push(...build([] as ExistingReading[]));
        },
      },
      dictionary,
      model: createFakeExtractionModel({ answer: () => bad as never }),
      loadReport: async () => ({
        id: 'r1',
        profile_id: 'p1',
        processing_status: 'read',
        rro_state_at_upload: null,
      }),
      audit: async () => {},
    });
    const s = await service.extractReport({
      documentId: 'r1',
      profileId: 'p1',
      actorAuthId: 'a1',
      actorType: 'system',
    });
    expect(s.pagesFallback).toBe(1);
    expect(rows.length).toBe(0);
    expect(s.unreadable.join(' ')).toContain('snippet is not in the page text');
  });
});
