import { AppError, ConflictError } from '@longeny/errors';
import { REPORT_SECTION_TYPES } from '@longeny/types';
import { createLogger } from '@longeny/utils';
import {
  type ReportSectionDraft,
  type ReportSectionsQuery,
  reportSectionsOutputSchema,
} from '@longeny/validators';
import { and, asc, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { type ReportSectionRow, report_sections } from '../db/schema.js';
import { assertAiAnalysisAllowed } from './consent-gate.js';
import type { ReadingsService } from './readings.service.js';
import type { ReportSectionsWriter, SectionMarker } from './report-sections/types.js';
import type { Caller, ReportService } from './report.service.js';

const logger = createLogger('report-sections');

const TYPE_RANK = new Map<string, number>(REPORT_SECTION_TYPES.map((t, i) => [t, i]));

/**
 * Put sections in reading order and number them. Reading order is the type
 * order (summary first, next steps last); within a type the writer's own order
 * is kept. `sort_order` is the position in the whole report, 0-based.
 */
export function orderSections(drafts: readonly ReportSectionDraft[]) {
  return drafts
    .map((draft, i) => ({ draft, i }))
    .sort(
      (a, b) =>
        (TYPE_RANK.get(a.draft.type) ?? 0) - (TYPE_RANK.get(b.draft.type) ?? 0) || a.i - b.i,
    )
    .map(({ draft }, sortOrder) => ({ ...draft, sortOrder }));
}

/** What the API says about a section. */
export function toSection(row: ReportSectionRow) {
  return {
    id: row.id,
    report_id: row.document_id,
    profile_id: row.profile_id,
    section_type: row.section_type,
    sort_order: row.sort_order,
    marker_code: row.marker_code,
    title: row.title,
    body: row.body,
    severity: row.severity,
    model: row.model,
    prompt_version: row.prompt_version,
    created_at: row.created_at,
  };
}

/**
 * The written narrative of a report, stored as rows.
 *
 * Access is the report's: the owning account, or a provider with an active
 * booking (`ReportService.forRead`); anyone else gets 404. The narrative is
 * written from the report's confirmed and proposed readings and the tiers the
 * benchmark engine already gave them. Generating again replaces the report's
 * rows in one transaction, so a reader never sees half of two narratives.
 */
export class ReportSectionsService {
  constructor(
    private readonly reports: ReportService,
    private readonly readings: ReadingsService,
    private readonly writer: ReportSectionsWriter,
  ) {}

  async generate(caller: Caller, reportId: string) {
    const report = await this.reports.forRead(caller, reportId);
    if (report.processing_status !== 'read') {
      throw new ConflictError(
        `Report is ${report.processing_status}; a narrative needs a report that has been read`,
        'REPORT_STATE',
      );
    }
    const profileId = report.profile_id as string;
    // V-W13-4: writing a narrative about the readings is AI analysis; it waits for verified consent.
    await assertAiAnalysisAllowed(profileId);

    const shaped = await this.readings.shapedForReport(report.id, { excludeRejected: true });
    if (shaped.length === 0) {
      throw new ConflictError(
        'No values have been read from this report yet; extract them first',
        'NO_READINGS',
      );
    }
    const markers: SectionMarker[] = shaped.map((r) => ({
      markerCode: r.marker_code,
      name: r.marker_name,
      panel: r.panel,
      value: r.value,
      unit: r.unit,
      comparator: r.comparator as SectionMarker['comparator'],
      tier: r.benchmark.tier,
      noTierReason: r.benchmark.reason,
      optimalBand: r.benchmark.optimal_band,
      provisional: r.provisional,
    }));

    const raw = await this.writer.write(
      { markers },
      { profileId, documentId: report.id, actorAuthId: caller.userId },
    );

    const parsed = reportSectionsOutputSchema.safeParse(raw);
    if (!parsed.success) {
      logger.warn(
        { reportId: report.id, writer: this.writer.name, issues: parsed.error.issues.slice(0, 3) },
        'Narrative failed the contract',
      );
      throw new AppError('Narrative did not match the contract', 502, 'AI_INVALID_RESPONSE');
    }
    // A marker the report does not have is a made-up marker.
    const known = new Set(markers.map((m) => m.markerCode).filter((c): c is string => c !== null));
    const stray = parsed.data.sections.find(
      (s) => s.markerCode !== null && !known.has(s.markerCode),
    );
    if (stray) {
      logger.warn(
        { reportId: report.id, writer: this.writer.name, markerCode: stray.markerCode },
        'Narrative named a marker the report does not have',
      );
      throw new AppError('Narrative named a marker not in the report', 502, 'AI_INVALID_RESPONSE');
    }

    const ordered = orderSections(parsed.data.sections);
    const rows = await db.transaction(async (tx) => {
      await tx.delete(report_sections).where(eq(report_sections.document_id, report.id));
      return tx
        .insert(report_sections)
        .values(
          ordered.map((s) => ({
            document_id: report.id,
            profile_id: profileId,
            section_type: s.type,
            sort_order: s.sortOrder,
            marker_code: s.markerCode,
            title: s.title,
            body: s.body,
            severity: s.severity,
            model: this.writer.modelId,
            prompt_version: this.writer.promptVersion,
          })),
        )
        .returning();
    });
    return rows.sort((a, b) => a.sort_order - b.sort_order).map(toSection);
  }

  async list(caller: Caller, reportId: string, q: ReportSectionsQuery) {
    const report = await this.reports.forRead(caller, reportId);
    const rows = await db
      .select()
      .from(report_sections)
      .where(
        and(
          eq(report_sections.document_id, report.id),
          q.type ? eq(report_sections.section_type, q.type) : undefined,
        ),
      )
      .orderBy(asc(report_sections.sort_order));
    return rows.map(toSection);
  }
}
