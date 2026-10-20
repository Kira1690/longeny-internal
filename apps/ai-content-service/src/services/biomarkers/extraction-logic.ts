import type { RroState } from '@longeny/types';
import type { ExtractedReading, ReadingExtractionOutput } from '@longeny/validators';
import type { biomarker_readings } from '../../db/schema.js';
import { parsePages } from './parser.js';
import { checkReading } from './shared-checks.js';
import {
  DEFAULT_EXTRACTION_POLICY,
  type ExtractionPolicy,
  type MarkerDictionary,
  type ReportPageInput,
} from './types.js';

/**
 * The decisions extraction makes, over plain data: no client, no database.
 *
 *   routePages          which pages the parser understood, which go to the model
 *   validateModelOutput what is kept of a model reply, and what is declared
 *   buildNewRows        which kept readings are new, and the rows to store
 *
 * The orchestrator (extraction.service.ts) only sequences these around the one
 * model call and the one store transaction, so every branch is tested here with
 * recorded replies and real parser output.
 */

export type NewReading = typeof biomarker_readings.$inferInsert;

export interface ExistingReading {
  marker_code: string | null;
  value: string;
  unit: string;
  page_number: number | null;
  source_snippet: string | null;
}

export type ExtractionMethod = 'parser' | 'model';

export interface Candidate {
  reading: ExtractedReading;
  method: ExtractionMethod;
}

export interface ModelProvenance {
  modelId: string;
  promptVersion: string;
}

// ── 1. Page routing ─────────────────────────────────────────────────────────

export interface PageRouting {
  /** Readings from pages the parser fully understood, every one traced to its page. */
  parserCandidates: Candidate[];
  /** Pages for the model: the parser did not understand them, or its readings do not trace to the text. */
  fallbackPageNumbers: Set<number>;
}

/**
 * A page the parser calls readable is still not trusted when any of its
 * readings fails the shared checks against that page's own text.
 */
export function routePages(
  pages: readonly ReportPageInput[],
  dictionary: MarkerDictionary,
  policy: ExtractionPolicy = DEFAULT_EXTRACTION_POLICY,
): PageRouting {
  const textOf = new Map(pages.map((p) => [p.pageNumber, p.text]));
  const parserCandidates: Candidate[] = [];
  const fallbackPageNumbers = new Set<number>();
  for (const page of parsePages(pages, dictionary, policy).pages) {
    if (!page.readable) {
      fallbackPageNumbers.add(page.pageNumber);
      continue;
    }
    const text = textOf.get(page.pageNumber) ?? '';
    const checks = page.readings.map((reading) => ({
      reading,
      result: checkReading(reading, text),
    }));
    if (checks.some((c) => !c.result.ok)) {
      fallbackPageNumbers.add(page.pageNumber);
      continue;
    }
    for (const c of checks) parserCandidates.push({ reading: c.reading, method: 'parser' });
  }
  return { parserCandidates, fallbackPageNumbers };
}

// ── 2. Validating a model reply ─────────────────────────────────────────────

export interface ValidatedModelOutput {
  candidates: Candidate[];
  /** The model's own list of printed names it could not map. */
  unmapped: string[];
  /** Everything dropped or declared unreadable, with why. */
  unreadable: string[];
}

/**
 * Keep only what the page itself supports. The model's code is trusted only if
 * the dictionary has it as a numeric marker; otherwise the dictionary decides
 * from the printed name, and a name it does not know is kept as unmapped.
 */
export function validateModelOutput(
  output: ReadingExtractionOutput,
  pages: readonly ReportPageInput[],
  fallbackPageNumbers: ReadonlySet<number>,
  dictionary: MarkerDictionary,
): ValidatedModelOutput {
  const textOf = new Map(pages.map((p) => [p.pageNumber, p.text]));
  const candidates: Candidate[] = [];
  const unreadable: string[] = [];
  const returnedPages = new Set<number>();

  for (const reading of output.readings) {
    const text = textOf.get(reading.page);
    if (!fallbackPageNumbers.has(reading.page) || text === undefined) {
      unreadable.push(`${reading.printedName}: page ${reading.page} was not one that was sent`);
      continue;
    }
    const byCode = reading.markerCode ? dictionary.get(reading.markerCode) : null;
    const resolved = byCode ?? dictionary.resolve(reading.printedName);
    const markerCode = resolved && resolved.kind === 'numeric' ? resolved.code : null;
    const checked: ExtractedReading = { ...reading, markerCode };
    const verdict = checkReading(checked, text);
    if (!verdict.ok) {
      unreadable.push(`${reading.printedName} (page ${reading.page}): ${verdict.reason}`);
      continue;
    }
    returnedPages.add(reading.page);
    candidates.push({ reading: checked, method: 'model' });
  }

  unreadable.push(...output.unreadable);
  for (const n of [...fallbackPageNumbers].sort((a, b) => a - b)) {
    if (!returnedPages.has(n) && textOf.has(n))
      unreadable.push(`page ${n}: no values could be read`);
  }
  return { candidates, unmapped: [...output.unmapped], unreadable };
}

// ── 3. New rows ─────────────────────────────────────────────────────────────

const keyOf = (r: {
  markerCode: string | null;
  value: number;
  unit: string;
  page: number | null;
  snippet: string | null;
}) =>
  [r.markerCode ?? '', r.value, r.unit, r.page ?? '', (r.snippet ?? '').replace(/\s+/g, ' ')].join(
    '|',
  );

export interface RowContext {
  profileId: string;
  documentId: string;
  rroStateAtUpload: RroState | null;
  actorAuthId: string;
  /** Present when any candidate came from the model. */
  model: ModelProvenance | null;
}

export interface BuiltRows {
  rows: NewReading[];
  /** Candidates that were already stored (or repeated in this batch's own stored set). */
  alreadyStored: number;
  byMethod: { parser: number; model: number };
  /** Printed names of new readings the dictionary has no code for. */
  unmapped: string[];
}

/**
 * Rows for the candidates not already stored. Nothing stored is touched; the
 * model's id and prompt version go on model rows only.
 */
export function buildNewRows(
  candidates: readonly Candidate[],
  existing: readonly ExistingReading[],
  ctx: RowContext,
  dictionary: MarkerDictionary,
): BuiltRows {
  const seen = new Set(
    existing.map((e) =>
      keyOf({
        markerCode: e.marker_code,
        value: Number(e.value),
        unit: e.unit,
        page: e.page_number,
        snippet: e.source_snippet,
      }),
    ),
  );
  const rows: NewReading[] = [];
  const unmapped: string[] = [];
  const byMethod = { parser: 0, model: 0 };
  let alreadyStored = 0;

  for (const { reading, method } of candidates) {
    const key = keyOf({
      markerCode: reading.markerCode,
      value: reading.value,
      unit: reading.unit,
      page: reading.page,
      snippet: reading.snippet,
    });
    if (seen.has(key)) {
      alreadyStored++;
      continue;
    }
    seen.add(key);

    const normalised = reading.markerCode
      ? dictionary.normalise(reading.markerCode, reading.value, reading.unit)
      : null;
    if (reading.markerCode === null) unmapped.push(reading.printedName);

    rows.push({
      profile_id: ctx.profileId,
      document_id: ctx.documentId,
      page_number: reading.page,
      source_snippet: reading.snippet,
      printed_name: reading.printedName,
      marker_code: reading.markerCode,
      raw_value: reading.rawValue,
      comparator: reading.comparator,
      value: String(reading.value),
      unit: reading.unit,
      normalised_value: normalised ? String(normalised.value) : null,
      normalised_unit: normalised ? normalised.unit : null,
      lab_range_low: reading.labRange?.low == null ? null : String(reading.labRange.low),
      lab_range_high: reading.labRange?.high == null ? null : String(reading.labRange.high),
      lab_range_text: reading.labRange?.text ?? null,
      measured_at: reading.measuredAt ? new Date(reading.measuredAt) : null,
      status: 'proposed',
      entry_method: 'extracted',
      extraction_method: method,
      confidence: reading.confidence.toFixed(3),
      uncertain: reading.uncertain,
      uncertain_reason: reading.uncertainReason,
      model_id: method === 'model' ? (ctx.model?.modelId ?? null) : null,
      prompt_version: method === 'model' ? (ctx.model?.promptVersion ?? null) : null,
      rro_state_at_reading: ctx.rroStateAtUpload,
      created_by_auth_id: ctx.actorAuthId,
    });
    byMethod[method]++;
  }
  return { rows, alreadyStored, byMethod, unmapped };
}
