/**
 * Report → proposed readings: the checks every reading passes, and the pure
 * decisions of the extraction orchestrator (page routing, validating a model
 * reply, which rows are new). No client, no database, no stub: the inputs are
 * the REAL dictionary, REAL parser output from the real fixture PDFs, and
 * hand-written model replies (test data: a recorded reply is not a stub of a system).
 *
 * The database half (real store, real service, real Bedrock client on a dead port)
 * is test/extraction-store.test.ts.
 *
 *   bun test apps/ai-content-service/test/biomarker-extraction.test.ts
 *
 * COVERAGE MAP, the 14 orchestrator tests that ran on a fake model, an in-memory
 * store, a stub dictionary and fake callbacks -> where each is proved now.
 * (P = this file, S = test/extraction-store.test.ts, PAID = real-pipeline.e2e only)
 *
 *  1  parser reads everything, model never called
 *       P 'routing: the five real PDFs ...' (no fallback page => no model call is possible)
 *       S 'parser-only run ...' (the service runs on the dead-port Bedrock model and succeeds,
 *         and ai_usage has no row for the document: the model was never called)
 *  2  only the unreadable page goes to the model; both paths store their method
 *       P 'routing: old-order pages ...', P 'rows: provenance ...'
 *       S 'a model-path reading ... through the real store'
 *       PAID  the model ANSWERING for those pages: real-pipeline.e2e fallback stage
 *  3  model reading traced to the page text is stored with model, version and tokens
 *       P 'validate: a reading that is on the page is kept', P 'rows: provenance ...'
 *       S 'a model-path reading ... through the real store' (model_id + prompt_version, CHECKs)
 *       PAID  tokens, cost and the ai_usage row of an ANSWERED call (see plan/rro/real-pipeline.md)
 *  4  fabricated model output is dropped and declared    P 'validate: fabricated ...'
 *  5  invented code not trusted, dictionary decides      P 'validate: a code ...'
 *  6  parsed page whose snippets do not trace -> model   P 'routing: a parsed page ...'
 *  7  unmapped printed names reported                    P 'rows: unmapped ...', S 'parser-only run'
 *  8  model unreachable: 503, nothing written, audit     S 'model unreachable ...'
 *  9  re-running is safe                                 P 'rows: a second pass ...', S 'rerun ...'
 * 10  already-stored reading skipped, new one added      P 'rows: already stored ...', S 'rerun ...'
 * 11  report not read: 409, audited                      S 'refusals ...'
 * 12  another profile's report: 404, audited             S 'refusals ...'
 * 13  loader refuses: 404, audited                       S 'refusals ...'
 * 14  success writes one audit row                       S 'parser-only run'
 * 'with the real dictionary' (kept; its in-memory store is gone) -> P 'with the real dictionary'
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtractedReading, ReadingExtractionOutput } from '@longeny/validators';
import { getDictionary } from '../src/services/biomarkers/dictionary.js';
import {
  type Candidate,
  type ExistingReading,
  buildNewRows,
  routePages,
  validateModelOutput,
} from '../src/services/biomarkers/extraction-logic.js';
import { EXTRACTION_PROMPT_VERSION } from '../src/services/biomarkers/extraction-prompt.js';
import { checkReading } from '../src/services/biomarkers/shared-checks.js';
import type { ReportPageInput } from '../src/services/biomarkers/types.js';
import { readTextLayer } from '../src/services/report-reader/pdf.js';
import { CLEAN_PAGE, page } from './fixtures/biomarkers/pages.js';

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

// ── Pure decisions of the orchestrator ──────────────────────────────────────

const dictionary = getDictionary();
const LAYOUTS = join(import.meta.dir, 'fixtures', 'real-layouts');
const PDFS = [
  'drlogy-fbs',
  'drlogy-fpg-abnormal',
  'drlogy-hba1c',
  'drlogy-lipid-normal',
  'drlogy-lipid',
];

async function pdfPage(name: string): Promise<ReportPageInput> {
  const layer = await readTextLayer(new Uint8Array(readFileSync(join(LAYOUTS, `${name}.pdf`))));
  return page(1, layer.pages[0] as string);
}

/** The text the old extractor stored (content-stream order): the parser hands page 1 over fully, pages 2-5 to the model. */
const oldOrderPages = (): ReportPageInput[] =>
  (
    JSON.parse(readFileSync(join(LAYOUTS, 'drlogy-sample-pages.json'), 'utf8')) as {
      text: string;
    }[]
  ).map((p, i) => page(i + 1, p.text));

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

/** A recorded model reply for page 4 of the old-order pages (lipid): the line is really on that page. */
const LIPID_LINE = 'Spectrophotometry 150.00 Normal < 200.00 mg/dL';
const lipidReading = (over: Partial<ExtractedReading> = {}): ExtractedReading =>
  reading({
    markerCode: 'total_cholesterol',
    printedName: 'Cholesterol Total',
    rawValue: '150.00',
    value: 150,
    unit: 'mg/dL',
    labRange: { low: null, high: 200, text: '< 200.00' },
    page: 4,
    snippet: LIPID_LINE,
    confidence: 0.82,
    ...over,
  });

const ctx = {
  profileId: '22222222-2222-4222-8222-222222222222',
  documentId: '11111111-1111-4111-8111-111111111111',
  rroStateAtUpload: 'reverse' as const,
  actorAuthId: '33333333-3333-4333-8333-333333333333',
  model: null,
};
const MODEL = { modelId: 'recorded.reply-model', promptVersion: EXTRACTION_PROMPT_VERSION };

describe('routing: which pages the parser keeps and which go to the model', () => {
  test('the five real PDFs are read by the parser alone: 15 readings, no page for the model', async () => {
    let total = 0;
    for (const name of PDFS) {
      const r = routePages([await pdfPage(name)], dictionary);
      expect(r.fallbackPageNumbers.size).toBe(0);
      expect(r.parserCandidates.every((c) => c.method === 'parser')).toBe(true);
      total += r.parserCandidates.length;
    }
    expect(total).toBe(15);
  });

  test('old-order pages: only the pages the parser did not understand are for the model', () => {
    const r = routePages(oldOrderPages(), dictionary);
    expect([...r.fallbackPageNumbers].sort()).toEqual([2, 3, 4, 5]);
    // The page it did read is kept, with its own readings.
    expect(r.parserCandidates.length).toBeGreaterThan(0);
    expect(r.parserCandidates.every((c) => c.reading.page === 1)).toBe(true);
  });

  test('a parsed page whose snippets do not trace to its text is sent to the model instead', () => {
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
    const r = routePages([p], dictionary);
    expect([...r.fallbackPageNumbers]).toEqual([1]);
    expect(r.parserCandidates).toHaveLength(0);
  });

  test('a page of words with no numbers goes to the model', () => {
    const r = routePages([page(2, 'no numbers on this page')], dictionary);
    expect([...r.fallbackPageNumbers]).toEqual([2]);
  });
});

describe('validate: what is kept of a model reply', () => {
  const pages = oldOrderPages();
  const sent = new Set([2, 3, 4, 5]);

  test('a reading that is on the page is kept, with the dictionary code', () => {
    const v = validateModelOutput(out([lipidReading()]), pages, sent, dictionary);
    expect(v.candidates).toHaveLength(1);
    expect(v.candidates[0]).toMatchObject({
      method: 'model',
      reading: { markerCode: 'total_cholesterol', page: 4, value: 150 },
    });
    // The pages the model said nothing about are declared, not silently empty.
    expect(v.unreadable).toContain('page 2: no values could be read');
    expect(v.unreadable).not.toContain('page 4: no values could be read');
  });

  test('fabricated output is dropped and declared, never kept', () => {
    const v = validateModelOutput(
      out(
        [
          // snippet not on the page
          lipidReading({ snippet: 'Spectrophotometry 150.00 Normal < 999.00 mg/dL' }),
          // value not in its snippet
          lipidReading({ rawValue: '9.9', value: 9.9 }),
          // a page that was not sent (page 1 was read by the parser)
          lipidReading({ page: 1 }),
          // a page that does not exist
          lipidReading({ page: 7 }),
        ],
        { unreadable: ['the footer'] },
      ),
      pages,
      sent,
      dictionary,
    );
    expect(v.candidates).toHaveLength(0);
    expect(v.unreadable).toContain('the footer');
    expect(v.unreadable.some((u) => u.includes('page 7 was not one that was sent'))).toBe(true);
    expect(v.unreadable.some((u) => u.includes('page 1 was not one that was sent'))).toBe(true);
    expect(v.unreadable.some((u) => u.includes('snippet is not in the page text'))).toBe(true);
    for (const n of sent) expect(v.unreadable).toContain(`page ${n}: no values could be read`);
  });

  test('a code the model invents is not trusted: the dictionary decides from the printed name', () => {
    const v = validateModelOutput(
      out([lipidReading({ markerCode: 'made_up_marker' })]),
      pages,
      sent,
      dictionary,
    );
    expect(v.candidates[0]?.reading.markerCode).toBe('total_cholesterol');
  });

  test('a name the dictionary does not know is kept as unmapped (code null), not guessed', () => {
    const v = validateModelOutput(
      out([lipidReading({ markerCode: 'made_up_marker', printedName: 'Zorblax Index' })]),
      pages,
      sent,
      dictionary,
    );
    expect(v.candidates[0]?.reading.markerCode).toBeNull();
  });

  test('a qualitative marker is never kept as a numeric reading under its code', () => {
    const v = validateModelOutput(
      out([lipidReading({ markerCode: 'urinary_glucose', printedName: 'Urinary Glucose' })]),
      pages,
      sent,
      dictionary,
    );
    expect(v.candidates[0]?.reading.markerCode).toBeNull();
  });

  test('the model’s own unmapped list is passed on', () => {
    const v = validateModelOutput(
      out([], { unmapped: ['Mystery Panel'] }),
      pages,
      sent,
      dictionary,
    );
    expect(v.unmapped).toEqual(['Mystery Panel']);
  });
});

describe('rows: new readings, provenance, nothing stored twice', () => {
  const parserCandidates = async (): Promise<Candidate[]> =>
    routePages([page(1, CLEAN_PAGE)], dictionary).parserCandidates;

  test('provenance: parser rows carry no model; model rows carry model id and prompt version', async () => {
    const modelCandidate: Candidate = { reading: lipidReading(), method: 'model' };
    const built = buildNewRows(
      [...(await parserCandidates()), modelCandidate],
      [],
      { ...ctx, model: MODEL },
      dictionary,
    );
    expect(built.byMethod).toEqual({ parser: 5, model: 1 });
    const hba1c = built.rows.find((r) => r.marker_code === 'hba1c');
    expect(hba1c).toMatchObject({
      profile_id: ctx.profileId,
      document_id: ctx.documentId,
      status: 'proposed',
      entry_method: 'extracted',
      extraction_method: 'parser',
      model_id: null,
      prompt_version: null,
      rro_state_at_reading: 'reverse',
      created_by_auth_id: ctx.actorAuthId,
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
    const m = built.rows.find((r) => r.extraction_method === 'model');
    expect(m).toMatchObject({
      marker_code: 'total_cholesterol',
      status: 'proposed',
      entry_method: 'extracted',
      model_id: 'recorded.reply-model',
      prompt_version: EXTRACTION_PROMPT_VERSION,
      confidence: '0.820',
      page_number: 4,
      source_snippet: LIPID_LINE,
    });
    // Every extracted row has what the DB CHECKs demand.
    for (const r of built.rows) {
      expect(r.page_number).not.toBeNull();
      expect(r.source_snippet).toBeTruthy();
      if (r.extraction_method === 'model') {
        expect(r.model_id).toBeTruthy();
        expect(r.prompt_version).toBeTruthy();
      }
    }
  });

  test('unmapped printed names are reported and stored with no code and no normalisation', () => {
    const { parserCandidates: c } = routePages(
      [page(1, 'HbA1c 5.8 % 4.0 - 5.6\nZorblax Index 12.5 mg/dL 1 - 20')],
      dictionary,
    );
    const built = buildNewRows(c, [], ctx, dictionary);
    expect(built.unmapped).toEqual(['Zorblax Index']);
    expect(built.rows.find((r) => r.printed_name === 'Zorblax Index')).toMatchObject({
      marker_code: null,
      uncertain: true,
      normalised_value: null,
    });
  });

  test('already stored (any status, numeric text from the DB, spacing aside) is skipped; a new one is added', () => {
    const { parserCandidates: c } = routePages(
      [page(1, 'HbA1c 5.8 % 4.0 - 5.6\nFasting Blood Sugar 104 mg/dL 70 - 99')],
      dictionary,
    );
    const existing: ExistingReading[] = [
      {
        marker_code: 'hba1c',
        value: '5.8000',
        unit: '%',
        page_number: 1,
        source_snippet: 'HbA1c  5.8 %   4.0 - 5.6',
      },
    ];
    const built = buildNewRows(c, existing, ctx, dictionary);
    expect(built).toMatchObject({ alreadyStored: 1 });
    expect(built.rows).toHaveLength(1);
    expect(built.rows[0]?.marker_code).toBe('fasting_blood_sugar');
  });

  test('a second pass over what the first stored adds nothing and changes nothing', async () => {
    const c = await parserCandidates();
    const first = buildNewRows(c, [], ctx, dictionary);
    const stored: ExistingReading[] = first.rows.map((r) => ({
      marker_code: r.marker_code ?? null,
      value: r.value,
      unit: r.unit,
      page_number: r.page_number ?? null,
      source_snippet: r.source_snippet ?? null,
    }));
    const before = structuredClone(first.rows);
    const second = buildNewRows(c, stored, ctx, dictionary);
    expect(first.rows).toHaveLength(5);
    expect(second).toMatchObject({ rows: [], alreadyStored: 5 });
    expect(first.rows).toEqual(before);
  });

  test('the same reading twice in one pass is stored once', async () => {
    const [one] = await parserCandidates();
    const built = buildNewRows([one as Candidate, one as Candidate], [], ctx, dictionary);
    expect(built.rows).toHaveLength(1);
  });
});

describe('with the real dictionary', () => {
  test('a report in the client’s own marker names is read by the parser, mapped and normalised', () => {
    const r = routePages(
      [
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
      ],
      dictionary,
    );
    expect(r.fallbackPageNumbers.size).toBe(0);
    const built = buildNewRows(r.parserCandidates, [], ctx, dictionary);
    expect(built).toMatchObject({ byMethod: { parser: 3, model: 0 }, unmapped: [] });
    expect(built.rows).toHaveLength(3);
    for (const row of built.rows) {
      expect(row.marker_code).not.toBeNull();
      expect(row.normalised_unit).not.toBeNull();
    }
  });
});
