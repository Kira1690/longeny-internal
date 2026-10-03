import { ConflictError, NotFoundError } from '@longeny/errors';
import type { AuditEntry } from '@longeny/middleware';
import type { RroState } from '@longeny/types';
import { createLogger } from '@longeny/utils';
import type { ExtractedReading } from '@longeny/validators';
import type { biomarker_readings } from '../../db/schema.js';
import type { ExtractionModel, ExtractionUsage } from './extraction-model.js';
import { parsePages } from './parser.js';
import { checkReading } from './shared-checks.js';
import {
  DEFAULT_EXTRACTION_POLICY,
  type ExtractionPolicy,
  type MarkerDictionary,
  type ReportPageInput,
} from './types.js';

const logger = createLogger('biomarker-extraction');

/**
 * Reads a report's stored pages into **proposed** readings.
 *
 *   parser (deterministic) ──► pages it understood
 *                         └──► pages it did not ──► model fallback
 *   every reading, either path ──► shared checks ──► one transaction
 *
 * A reading is a proposal until a clinician confirms it. If the model is needed
 * and cannot be reached, nothing at all is written and the caller gets the
 * model's 503: a half-extracted report would look complete.
 */

export type NewReading = typeof biomarker_readings.$inferInsert;

/** The report row as far as extraction needs it. Access has already been decided. */
export interface ReportRef {
  id: string;
  profile_id: string;
  processing_status: string;
  rro_state_at_upload: RroState | null;
}

export interface ExistingReading {
  marker_code: string | null;
  value: string;
  unit: string;
  page_number: number | null;
  source_snippet: string | null;
}

/** Persistence, so the logic above can be tested without a database. */
export interface ExtractionStore {
  loadPages(documentId: string): Promise<ReportPageInput[]>;
  /**
   * Decide and store in one step, serialised per document: `build` receives the
   * readings already stored (not rejected) and returns the rows to add. Two
   * extractions of one report at the same moment therefore cannot both store the
   * same value. All rows or none.
   */
  storeNew(documentId: string, build: (existing: ExistingReading[]) => NewReading[]): Promise<void>;
}

export interface ExtractionDeps {
  store: ExtractionStore;
  dictionary: MarkerDictionary;
  model: ExtractionModel;
  /**
   * Finds the report **and decides whether this caller may touch it** — the
   * API wires ReportService here, so "not yours" is the same 404 everywhere.
   */
  loadReport: (reportId: string) => Promise<ReportRef>;
  policy?: ExtractionPolicy;
  /** Durable audit sink; a failed write is logged, never fails the request. */
  audit: (entry: AuditEntry) => Promise<void>;
}

export interface ExtractInput {
  documentId: string;
  profileId: string;
  actorAuthId: string;
  actorType: string;
}

export interface ExtractionSummary {
  documentId: string;
  readingsProposed: number;
  /** Readings that were already stored and so not stored twice. */
  alreadyStored: number;
  byMethod: { parser: number; model: number };
  pagesParsed: number;
  pagesFallback: number;
  /** Printed names that are not in the marker dictionary. */
  unmapped: string[];
  /** Everything seen and not extracted, with why. */
  unreadable: string[];
  usage: ExtractionUsage;
}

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

export class ExtractionService {
  constructor(private readonly deps: ExtractionDeps) {}

  async extractReport(input: ExtractInput): Promise<ExtractionSummary> {
    const started = Date.now();
    let status = 200;
    let report: ReportRef | null = null;
    try {
      report = await this.deps.loadReport(input.documentId);
      return await this.run(input, report);
    } catch (error) {
      status = (error as { statusCode?: number }).statusCode ?? 500;
      throw error;
    } finally {
      await this.audit(input, report, status, Date.now() - started);
    }
  }

  private async run(input: ExtractInput, report: ReportRef): Promise<ExtractionSummary> {
    const { dictionary, model, store } = this.deps;
    const policy = this.deps.policy ?? DEFAULT_EXTRACTION_POLICY;

    // The caller's profile must be the report's. A mismatch answers 404 like a stranger's report.
    if (report.profile_id !== input.profileId) throw new NotFoundError('Report');
    if (report.processing_status !== 'read') {
      throw new ConflictError(
        `Report is ${report.processing_status}; values can only be read from a report that has been read`,
        'REPORT_STATE',
      );
    }

    const pages = await store.loadPages(report.id);
    const textOf = new Map(pages.map((p) => [p.pageNumber, p.text]));
    const unreadable: string[] = [];
    const unmapped: string[] = [];

    type Candidate = { reading: ExtractedReading; method: 'parser' | 'model' };
    const candidates: Candidate[] = [];

    // 1. Parser. A page whose parsed readings do not trace back to its own text is not trusted.
    const parsed = parsePages(pages, dictionary, policy);
    const fallbackPageNumbers = new Set<number>();
    for (const page of parsed.pages) {
      if (!page.readable) {
        fallbackPageNumbers.add(page.pageNumber);
        continue;
      }
      const text = textOf.get(page.pageNumber) ?? '';
      const checks = page.readings.map((r) => ({ r, result: checkReading(r, text) }));
      if (checks.some((c) => !c.result.ok)) {
        fallbackPageNumbers.add(page.pageNumber);
        continue;
      }
      for (const c of checks) candidates.push({ reading: c.r, method: 'parser' });
    }

    // 2. Fallback, only for the pages the parser could not read. Failure here writes nothing.
    const fallbackPages = pages.filter((p) => fallbackPageNumbers.has(p.pageNumber));
    const usage: ExtractionUsage = { inputTokens: 0, outputTokens: 0 };
    let modelInfo: { modelId: string; promptVersion: string } | null = null;

    if (fallbackPages.length > 0) {
      const result = await model.extract(fallbackPages, dictionary, {
        profileId: report.profile_id,
        documentId: report.id,
        actorAuthId: input.actorAuthId,
      });
      modelInfo = { modelId: result.modelId, promptVersion: result.promptVersion };
      usage.inputTokens += result.usage.inputTokens;
      usage.outputTokens += result.usage.outputTokens;

      const returnedPages = new Set<number>();
      for (const reading of result.output.readings) {
        const text = textOf.get(reading.page);
        if (!fallbackPageNumbers.has(reading.page) || text === undefined) {
          unreadable.push(`${reading.printedName}: page ${reading.page} was not one that was sent`);
          continue;
        }
        // The model's code is only trusted if it is on the list; otherwise the dictionary decides.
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
      unmapped.push(...result.output.unmapped);
      unreadable.push(...result.output.unreadable);
      for (const p of fallbackPages) {
        if (!returnedPages.has(p.pageNumber))
          unreadable.push(`page ${p.pageNumber}: no values could be read`);
      }
    }

    // 3. Store what is new. Nothing already stored is touched.
    const rows: NewReading[] = [];
    let alreadyStored = 0;
    const byMethod = { parser: 0, model: 0 };
    await store.storeNew(report.id, (existing) => {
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
          profile_id: report.profile_id,
          document_id: report.id,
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
          model_id: method === 'model' ? (modelInfo?.modelId ?? null) : null,
          prompt_version: method === 'model' ? (modelInfo?.promptVersion ?? null) : null,
          rro_state_at_reading: report.rro_state_at_upload,
          created_by_auth_id: input.actorAuthId,
        });
        byMethod[method]++;
      }
      return rows;
    });

    logger.info(
      {
        documentId: report.id,
        proposed: rows.length,
        byMethod,
        pagesFallback: fallbackPages.length,
        tokens: usage,
      },
      'Report values extracted',
    );

    return {
      documentId: report.id,
      readingsProposed: rows.length,
      alreadyStored,
      byMethod,
      pagesParsed: pages.length - fallbackPages.length,
      pagesFallback: fallbackPages.length,
      unmapped: [...new Set(unmapped)],
      unreadable,
      usage,
    };
  }

  private async audit(
    input: ExtractInput,
    report: ReportRef | null,
    statusCode: number,
    durationMs: number,
  ): Promise<void> {
    try {
      await this.deps.audit({
        action: 'biomarkers.extract',
        resourceType: 'report',
        purpose: 'extraction',
        actorId: input.actorAuthId,
        actorRole: input.actorType,
        // The report's own profile when it was found, so a refused attempt still names whose report was tried.
        profileId: report?.profile_id ?? input.profileId,
        resourceId: input.documentId,
        method: 'POST',
        path: `/reports/${input.documentId}/extract`,
        statusCode,
        success: statusCode < 400,
        durationMs,
        ip: '',
        userAgent: '',
        occurredAt: new Date(),
      });
    } catch (error) {
      logger.error({ error, documentId: input.documentId }, 'Extraction audit write failed');
    }
  }
}

export function createExtractionService(deps: ExtractionDeps): ExtractionService {
  return new ExtractionService(deps);
}
