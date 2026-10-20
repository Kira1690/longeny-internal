import { ConflictError, NotFoundError } from '@longeny/errors';
import type { AuditEntry } from '@longeny/middleware';
import type { RroState } from '@longeny/types';
import { createLogger } from '@longeny/utils';
import {
  type BuiltRows,
  type Candidate,
  type ExistingReading,
  type ModelProvenance,
  type NewReading,
  buildNewRows,
  routePages,
  validateModelOutput,
} from './extraction-logic.js';
import type { ExtractionModel, ExtractionUsage } from './extraction-model.js';
import {
  DEFAULT_EXTRACTION_POLICY,
  type ExtractionPolicy,
  type MarkerDictionary,
  type ReportPageInput,
} from './types.js';

export type { ExistingReading, NewReading };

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

/** The report row as far as extraction needs it. Access has already been decided. */
export interface ReportRef {
  id: string;
  profile_id: string;
  processing_status: string;
  rro_state_at_upload: RroState | null;
}

/** Persistence behind the orchestrator. The decisions themselves are pure: extraction-logic.ts. */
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

    // 1. Parser. A page whose parsed readings do not trace back to its own text is not trusted.
    const { parserCandidates, fallbackPageNumbers } = routePages(pages, dictionary, policy);
    const candidates: Candidate[] = [...parserCandidates];
    const unreadable: string[] = [];
    const unmapped: string[] = [];

    // 2. Fallback, only for the pages the parser could not read. Failure here writes nothing.
    const fallbackPages = pages.filter((p) => fallbackPageNumbers.has(p.pageNumber));
    const usage: ExtractionUsage = { inputTokens: 0, outputTokens: 0 };
    let modelInfo: ModelProvenance | null = null;

    if (fallbackPages.length > 0) {
      const result = await model.extract(fallbackPages, dictionary, {
        profileId: report.profile_id,
        documentId: report.id,
        actorAuthId: input.actorAuthId,
      });
      modelInfo = { modelId: result.modelId, promptVersion: result.promptVersion };
      usage.inputTokens += result.usage.inputTokens;
      usage.outputTokens += result.usage.outputTokens;

      const validated = validateModelOutput(result.output, pages, fallbackPageNumbers, dictionary);
      candidates.push(...validated.candidates);
      unmapped.push(...validated.unmapped);
      unreadable.push(...validated.unreadable);
    }

    // 3. Store what is new. Nothing already stored is touched.
    let built: BuiltRows = {
      rows: [],
      alreadyStored: 0,
      byMethod: { parser: 0, model: 0 },
      unmapped: [],
    };
    await store.storeNew(report.id, (existing) => {
      built = buildNewRows(
        candidates,
        existing,
        {
          profileId: report.profile_id,
          documentId: report.id,
          rroStateAtUpload: report.rro_state_at_upload,
          actorAuthId: input.actorAuthId,
          model: modelInfo,
        },
        dictionary,
      );
      return built.rows;
    });
    const { rows, alreadyStored, byMethod } = built;
    unmapped.push(...built.unmapped);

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
