/**
 * Report → proposed readings: the checks every reading passes, and the
 * orchestrator that sends only unreadable pages to the model. In-memory store,
 * fake model, no network.
 *
 *   bun test apps/ai-content-service/test/biomarker-extraction.test.ts
 */
import { describe, expect, test } from 'bun:test';
import { NotFoundError, ServiceUnavailableError } from '@longeny/errors';
import type { AuditEntry } from '@longeny/middleware';
import type { ExtractedReading, ReadingExtractionOutput } from '@longeny/validators';
import { createFakeExtractionModel } from '../src/services/biomarkers/extraction-model.js';
import { EXTRACTION_PROMPT_VERSION } from '../src/services/biomarkers/extraction-prompt.js';
import {
  type ExistingReading,
  type ExtractionStore,
  type NewReading,
  type ReportRef,
  createExtractionService,
} from '../src/services/biomarkers/extraction.service.js';
import { checkReading } from '../src/services/biomarkers/shared-checks.js';
import type { ReportPageInput } from '../src/services/biomarkers/types.js';
import { CLEAN_PAGE, page } from './fixtures/biomarkers/pages.js';
import { stubDictionary } from './fixtures/biomarkers/stub-dictionary.js';

const reading = (over: Partial<ExtractedReading> = {}): ExtractedReading => ({
  markerCode: 'hba1c',
  printedName: 'HbA1c',
  rawValue: '5.8',
  value: 5.8,
  comparator: '=',
  unit: '%',
  labRange: { low: 4, high: 5.6, text: '4.0 - 5.6' },
  measuredAt: null,
  page: 1,
  snippet: 'HbA1c 5.8 % 4.0 - 5.6',
  confidence: 0.9,
  uncertain: false,
  uncertainReason: null,
  ...over,
});

describe('shared checks', () => {
  const text = 'Lab\nHbA1c   5.8 %\n4.0 - 5.6\nTotal Cholesterol 1,200 mg/dL';

  test('a traceable reading passes, even across a line break and extra spaces', () => {
    expect(checkReading(reading({ snippet: 'HbA1c 5.8 % 4.0 - 5.6' }), text)).toEqual({ ok: true });
  });

  test('a snippet that is not in the page text is dropped', () => {
    const r = checkReading(reading({ snippet: 'HbA1c 5.8 % 3.0 - 9.9' }), text);
    expect(r).toEqual({ ok: false, reason: 'snippet is not in the page text' });
  });

  test('a value that is not in its snippet is dropped', () => {
    const r = checkReading(reading({ rawValue: '7.2', value: 7.2 }), text);
    expect(r.ok).toBe(false);
  });

  test('a value that disagrees with its printed text is dropped', () => {
    const r = checkReading(reading({ rawValue: '5.8', value: 5.9 }), text);
    expect(r).toEqual({ ok: false, reason: 'value does not match the printed value' });
  });

  test('a number that is only part of a longer one does not count', () => {
    const r = checkReading(
      reading({ rawValue: '5', value: 5, snippet: 'HbA1c 5.8 % 4.0 - 5.6' }),
      text,
    );
    expect(r.ok).toBe(false);
  });

  test('comparator and thousands separators', () => {
    const lt = checkReading(
      reading({ rawValue: '<0.5', value: 0.5, comparator: '<', snippet: 'Troponin < 0.5 pg/mL' }),
      'Troponin < 0.5 pg/mL',
    );
    expect(lt).toEqual({ ok: true });
    const big = checkReading(
      reading({
        rawValue: '1200',
        value: 1200,
        unit: 'mg/dL',
        snippet: 'Total Cholesterol 1,200 mg/dL',
      }),
      text,
    );
    expect(big).toEqual({ ok: true });
  });

  test('schema violations are dropped', () => {
    expect(checkReading(reading({ unit: '' }), text).ok).toBe(false);
    expect(checkReading(reading({ confidence: 4 }), text).ok).toBe(false);
    expect(checkReading(reading({ page: 0 }), text).ok).toBe(false);
  });
});

// ── Orchestrator ────────────────────────────────────────────────────────────

const DOC = '11111111-1111-4111-8111-111111111111';
const PROFILE = '22222222-2222-4222-8222-222222222222';
const ACTOR = '33333333-3333-4333-8333-333333333333';

function memoryStore(pages: ReportPageInput[], existing: ExistingReading[] = []) {
  const rows: NewReading[] = [];
  let inserts = 0;
  const store: ExtractionStore = {
    loadPages: async () => pages,
    storeNew: async (_documentId, build) => {
      const batch = build([
        ...existing,
        ...rows.map((r) => ({
          marker_code: r.marker_code ?? null,
          value: r.value,
          unit: r.unit,
          page_number: r.page_number ?? null,
          source_snippet: r.source_snippet ?? null,
        })),
      ]);
      if (batch.length === 0) return;
      inserts++;
      rows.push(...batch);
    },
  };
  return { store, rows, inserts: () => inserts };
}

const READ: ReportRef = {
  id: DOC,
  profile_id: PROFILE,
  processing_status: 'read',
  rro_state_at_upload: 'reverse',
};

function setup(opts: {
  pages: ReportPageInput[];
  report?: ReportRef | Error;
  answer?: (pages: ReportPageInput[]) => ReadingExtractionOutput;
  failWith?: Error;
  existing?: ExistingReading[];
}) {
  const mem = memoryStore(opts.pages, opts.existing);
  const model = createFakeExtractionModel({ answer: opts.answer, failWith: opts.failWith });
  const audits: AuditEntry[] = [];
  const service = createExtractionService({
    store: mem.store,
    dictionary: stubDictionary,
    model,
    loadReport: async () => {
      if (opts.report instanceof Error) throw opts.report;
      return opts.report ?? READ;
    },
    audit: async (e) => {
      audits.push(e);
    },
  });
  const run = () =>
    service.extractReport({
      documentId: DOC,
      profileId: PROFILE,
      actorAuthId: ACTOR,
      actorType: 'user',
    });
  return { ...mem, model, audits, run };
}

const out = (
  readings: ExtractedReading[],
  extra: Partial<ReadingExtractionOutput> = {},
): ReadingExtractionOutput => ({
  contract: 'extract-v1',
  readings,
  unmapped: [],
  unreadable: [],
  ...extra,
});

describe('extraction orchestrator', () => {
  test('parser reads everything: the model is never called', async () => {
    const t = setup({ pages: [page(1, CLEAN_PAGE)] });
    const s = await t.run();

    expect(t.model.calls).toEqual([]);
    expect(s).toMatchObject({
      readingsProposed: 5,
      byMethod: { parser: 5, model: 0 },
      pagesParsed: 1,
      pagesFallback: 0,
      usage: { inputTokens: 0, outputTokens: 0 },
    });
    const hba1c = t.rows.find((r) => r.marker_code === 'hba1c');
    expect(hba1c).toMatchObject({
      profile_id: PROFILE,
      document_id: DOC,
      status: 'proposed',
      entry_method: 'extracted',
      extraction_method: 'parser',
      model_id: null,
      prompt_version: null,
      rro_state_at_reading: 'reverse',
      created_by_auth_id: ACTOR,
      page_number: 1,
      raw_value: '5.8',
      unit: '%',
      normalised_value: '5.8',
      normalised_unit: '%',
      lab_range_low: '4',
      lab_range_high: '5.6',
      lab_range_text: '4.0 - 5.6',
      uncertain: false,
    });
    expect(hba1c?.source_snippet).toBe('HbA1c (Glycosylated Haemoglobin) 5.8 % 4.0 - 5.6');
  });

  test('only the page the parser could not read goes to the model; both paths store their method', async () => {
    const scan = 'HbA1c  five point eight percent\nFBS  one oh four';
    const t = setup({
      pages: [
        page(1, CLEAN_PAGE),
        page(2, scan),
        page(3, 'Triglycerides 150 mg/dL < 150\nHDL Cholesterol 38 mg/dL > 40'),
      ],
      answer: () =>
        out([
          reading({
            markerCode: 'fasting_blood_sugar',
            printedName: 'FBS',
            rawValue: '104',
            value: 104,
            unit: 'mg/dL',
            labRange: null,
            page: 2,
            snippet: 'FBS one oh four',
          }),
        ]),
    });
    // Page 2 has no numeric tokens: "no readings found".
    const s = await t.run();

    expect(t.model.calls).toEqual([[2]]);
    expect(s).toMatchObject({
      pagesParsed: 2,
      pagesFallback: 1,
      byMethod: { parser: 7, model: 0 },
    });
    // "one oh four" is not the printed number 104: the check rejects it.
    expect(s.unreadable.some((u) => u.includes('FBS'))).toBe(true);
    expect(t.rows.filter((r) => r.page_number === 2)).toHaveLength(0);
  });

  test('a model reading that traces to the page text is stored with model, version and tokens', async () => {
    const scan = 'Lab\nFBS    104   mg/dL\nHbA1c    five point eight';
    const t = setup({
      pages: [page(1, CLEAN_PAGE), page(2, scan, { method: 'ocr', ocrConfidence: 40 })],
      answer: () =>
        out([
          reading({
            markerCode: 'fasting_blood_sugar',
            printedName: 'FBS',
            rawValue: '104',
            value: 104,
            unit: 'mg/dL',
            labRange: null,
            page: 2,
            snippet: 'FBS 104 mg/dL',
            confidence: 0.7,
          }),
        ]),
    });
    const s = await t.run();

    expect(t.model.calls).toEqual([[2]]);
    expect(s.byMethod).toEqual({ parser: 5, model: 1 });
    expect(s.usage).toEqual({ inputTokens: 100, outputTokens: 10 });
    const row = t.rows.find((r) => r.extraction_method === 'model');
    expect(row).toMatchObject({
      marker_code: 'fasting_blood_sugar',
      status: 'proposed',
      model_id: 'fake.extraction-model',
      prompt_version: EXTRACTION_PROMPT_VERSION,
      confidence: '0.700',
      page_number: 2,
    });
  });

  test('fabricated model output is dropped and declared, never saved', async () => {
    const t = setup({
      pages: [page(1, 'Lab report\nHbA1c five point eight\nNo digits at all here')],
      answer: () =>
        out(
          [
            // snippet not in the page
            reading({ snippet: 'HbA1c 5.8 % 4.0 - 5.6' }),
            // value not in its snippet
            reading({ rawValue: '9.9', value: 9.9, snippet: 'HbA1c five point eight' }),
            // a page that was not sent
            reading({ page: 7 }),
          ],
          { unreadable: ['the footer'] },
        ),
    });
    const s = await t.run();

    expect(s.readingsProposed).toBe(0);
    expect(t.inserts()).toBe(0);
    expect(s.unreadable.length).toBeGreaterThanOrEqual(4);
    expect(s.unreadable).toContain('the footer');
    expect(s.unreadable.some((u) => u.includes('page 7 was not one that was sent'))).toBe(true);
    expect(s.unreadable).toContain('page 1: no values could be read');
  });

  test('a code the model invents is not trusted: the dictionary decides from the printed name', async () => {
    const t = setup({
      pages: [page(1, 'Lab\nGlycated Hemoglobin = 5.8 percent')],
      answer: () =>
        out([
          reading({
            markerCode: 'made_up_marker',
            printedName: 'Glycated Hemoglobin',
            snippet: 'Glycated Hemoglobin = 5.8 percent',
            unit: 'percent',
            labRange: null,
          }),
          reading({
            markerCode: 'urinary_glucose',
            printedName: 'Urinary Glucose',
            rawValue: '5.8',
            value: 5.8,
            snippet: 'Glycated Hemoglobin = 5.8 percent',
            unit: 'percent',
            labRange: null,
          }),
        ]),
    });
    const s = await t.run();
    const byName = new Map(t.rows.map((r) => [r.printed_name, r.marker_code]));
    expect(byName.get('Glycated Hemoglobin')).toBe('hba1c');
    // A qualitative marker is never stored as a numeric reading under its code.
    expect(byName.get('Urinary Glucose')).toBeNull();
    expect(s.unmapped).toContain('Urinary Glucose');
  });

  test('a parsed page whose snippets do not trace to its text is sent to the model instead', async () => {
    // The row exists only in the table; the page text does not carry it.
    const p = page(1, 'Diabetes Panel', {
      tables: [
        {
          rows: [
            ['Test', 'Result', 'Unit', 'Reference'],
            ['HbA1c', '5.8', '%', '4.0 - 5.6'],
          ],
        },
      ],
    });
    const t = setup({ pages: [p] });
    const s = await t.run();
    expect(t.model.calls).toEqual([[1]]);
    expect(s.pagesFallback).toBe(1);
    expect(s.readingsProposed).toBe(0);
  });

  test('unmapped printed names are reported', async () => {
    const t = setup({ pages: [page(1, 'HbA1c 5.8 % 4.0 - 5.6\nZorblax Index 12.5 mg/dL 1 - 20')] });
    const s = await t.run();
    expect(s.unmapped).toEqual(['Zorblax Index']);
    expect(t.rows.find((r) => r.printed_name === 'Zorblax Index')).toMatchObject({
      marker_code: null,
      uncertain: true,
      normalised_value: null,
    });
  });

  test('model unreachable: 503, nothing written, the audit row says it failed', async () => {
    const t = setup({
      pages: [page(1, CLEAN_PAGE), page(2, 'no numbers on this page')],
      failWith: new ServiceUnavailableError('bedrock'),
    });
    await expect(t.run()).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(t.inserts()).toBe(0);
    expect(t.rows).toHaveLength(0);
    expect(t.audits).toHaveLength(1);
    expect(t.audits[0]).toMatchObject({
      statusCode: 503,
      success: false,
      action: 'biomarkers.extract',
    });
  });

  test('re-running is safe: nothing is stored twice and nothing stored is touched', async () => {
    const t = setup({ pages: [page(1, CLEAN_PAGE)] });
    const first = await t.run();
    const before = structuredClone(t.rows);
    const second = await t.run();

    expect(first.readingsProposed).toBe(5);
    expect(second).toMatchObject({ readingsProposed: 0, alreadyStored: 5 });
    expect(t.rows).toEqual(before);
    expect(t.inserts()).toBe(1);
  });

  test('a reading already stored (even confirmed) is skipped, a new one is added', async () => {
    const t = setup({
      pages: [page(1, 'HbA1c 5.8 % 4.0 - 5.6\nFasting Blood Sugar 104 mg/dL 70 - 99')],
      existing: [
        {
          marker_code: 'hba1c',
          value: '5.8000',
          unit: '%',
          page_number: 1,
          source_snippet: 'HbA1c 5.8 % 4.0 - 5.6',
        },
      ],
    });
    const s = await t.run();
    expect(s).toMatchObject({ readingsProposed: 1, alreadyStored: 1 });
    expect(t.rows[0]?.marker_code).toBe('fasting_blood_sugar');
  });

  test('a report that has not been read is a 409, nothing is attempted, the attempt is audited', async () => {
    const t = setup({
      pages: [page(1, CLEAN_PAGE)],
      report: { ...READ, processing_status: 'reading' },
    });
    await expect(t.run()).rejects.toMatchObject({ statusCode: 409, code: 'REPORT_STATE' });
    expect(t.model.calls).toEqual([]);
    expect(t.inserts()).toBe(0);
    expect(t.audits[0]).toMatchObject({ statusCode: 409, success: false, profileId: PROFILE });
  });

  test('another profile’s report is a 404, same as a stranger’s', async () => {
    const t = setup({ pages: [page(1, CLEAN_PAGE)], report: { ...READ, profile_id: ACTOR } });
    await expect(t.run()).rejects.toBeInstanceOf(NotFoundError);
    expect(t.inserts()).toBe(0);
    // The audit row names the report's own profile, so the refused attempt shows whose report was tried.
    expect(t.audits[0]).toMatchObject({ statusCode: 404, success: false, profileId: ACTOR });
  });

  test('access refused by the caller’s loader: 404, audited, nothing read', async () => {
    const t = setup({ pages: [page(1, CLEAN_PAGE)], report: new NotFoundError('Report') });
    await expect(t.run()).rejects.toBeInstanceOf(NotFoundError);
    expect(t.inserts()).toBe(0);
    expect(t.audits[0]).toMatchObject({ statusCode: 404, success: false, resourceId: DOC });
  });

  test('a successful extraction writes one audit row', async () => {
    const t = setup({ pages: [page(1, CLEAN_PAGE)] });
    await t.run();
    expect(t.audits).toHaveLength(1);
    expect(t.audits[0]).toMatchObject({
      statusCode: 200,
      success: true,
      profileId: PROFILE,
      resourceId: DOC,
      actorId: ACTOR,
      purpose: 'extraction',
    });
  });
});

describe('with the real dictionary', () => {
  test('a report in the client’s own marker names is read by the parser, mapped and normalised', async () => {
    const { getDictionary } = await import('../src/services/biomarkers/dictionary.js');
    const mem = memoryStore([
      page(
        1,
        [
          'City Diagnostics Laboratory',
          'Test Result Unit Reference Range',
          'HbA1c 5.8 % 4.0 - 5.6',
          'Fasting Blood Sugar 104 mg/dL 70 - 99',
          'Triglycerides 150 mg/dL < 150',
        ].join('\n'),
      ),
    ]);
    const service = createExtractionService({
      store: mem.store,
      dictionary: getDictionary(),
      model: createFakeExtractionModel({}),
      loadReport: async () => READ,
      audit: async () => {},
    });
    const s = await service.extractReport({
      documentId: DOC,
      profileId: PROFILE,
      actorAuthId: ACTOR,
      actorType: 'user',
    });
    expect(s).toMatchObject({
      readingsProposed: 3,
      byMethod: { parser: 3, model: 0 },
      unmapped: [],
    });
    for (const r of mem.rows) {
      expect(r.marker_code).not.toBeNull();
      expect(r.normalised_unit).not.toBeNull();
    }
  });
});
