import { and, asc, eq, ne } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { biomarker_readings, report_pages } from '../../db/schema.js';
import { writePhiAccessLog } from '../phi-audit.service.js';
import {
  type ExistingReading,
  type ExtractionDeps,
  type ExtractionService,
  type ExtractionStore,
  type NewReading,
  createExtractionService,
} from './extraction.service.js';
import type { ReportPageInput } from './types.js';

/** PostgreSQL behind the extraction service. */
export function createDbExtractionStore(database: typeof db = db): ExtractionStore {
  return {
    async loadPages(documentId): Promise<ReportPageInput[]> {
      const rows = await database
        .select({
          page_number: report_pages.page_number,
          method: report_pages.method,
          text: report_pages.text,
          tables: report_pages.tables,
          ocr_confidence: report_pages.ocr_confidence,
        })
        .from(report_pages)
        .where(eq(report_pages.document_id, documentId))
        .orderBy(asc(report_pages.page_number));
      return rows.map((r) => ({
        pageNumber: r.page_number,
        method: r.method === 'ocr' ? 'ocr' : 'text_layer',
        text: r.text,
        tables: (r.tables as { rows: string[][] }[]) ?? [],
        ocrConfidence: r.ocr_confidence === null ? null : Number(r.ocr_confidence),
      }));
    },

    async existingReadings(documentId): Promise<ExistingReading[]> {
      return database
        .select({
          marker_code: biomarker_readings.marker_code,
          value: biomarker_readings.value,
          unit: biomarker_readings.unit,
          page_number: biomarker_readings.page_number,
          source_snippet: biomarker_readings.source_snippet,
        })
        .from(biomarker_readings)
        .where(
          and(
            eq(biomarker_readings.document_id, documentId),
            ne(biomarker_readings.status, 'rejected'),
          ),
        );
    },

    async insertReadings(rows: NewReading[]): Promise<void> {
      await database.transaction(async (tx) => {
        await tx.insert(biomarker_readings).values(rows);
      });
    },
  };
}

/** The service wired to the database and the durable PHI audit trail. */
export function createDbExtractionService(
  deps: Omit<ExtractionDeps, 'store' | 'audit'> & Partial<Pick<ExtractionDeps, 'audit'>>,
): ExtractionService {
  return createExtractionService({
    ...deps,
    store: createDbExtractionStore(),
    audit: deps.audit ?? writePhiAccessLog,
  });
}
