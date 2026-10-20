import { ConflictError, ForbiddenError, NotFoundError } from '@longeny/errors';
import { requestCtx } from '@longeny/middleware';
import { UserRole } from '@longeny/types';
import type {
  BenchmarksQuery,
  CorrectReading,
  ReadingsQuery,
  ReferenceQuery,
  RejectReading,
} from '@longeny/validators';
import { and, asc, desc, eq, exists, inArray, isNull, ne, notExists, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  type BiomarkerReadingRow,
  type BiomarkerReferenceRow,
  biomarker_readings,
  biomarker_reference,
  documents,
} from '../db/schema.js';
import { benchmark } from './biomarkers/engine.js';
import type {
  BenchmarkResult,
  BenchmarkSubject,
  MarkerDictionary,
  ReferenceInput,
} from './biomarkers/types.js';
import type { ProfileAccessService } from './profile-access.service.js';
import type { Caller, ReportService } from './report.service.js';

type Subject = BenchmarkSubject;

const isProvider = (caller: Caller) =>
  caller.userRole === UserRole.PROVIDER || (caller.userRoles ?? []).includes(UserRole.PROVIDER);

const num = (v: string | null): number | null => (v === null ? null : Number(v));

/** Reference rows → engine input. Pure. */
export function toReferenceInput(row: BiomarkerReferenceRow): ReferenceInput {
  return {
    id: row.id,
    markerCode: row.marker_code,
    markerName: row.marker_name,
    panelName: row.panel_name,
    unit: row.unit,
    sex: row.sex,
    ageMinYears: row.age_min_years,
    ageMaxYears: row.age_max_years,
    timeContext: row.time_context,
    kind: row.kind,
    tiers: row.tiers,
    reviewStatus: row.review_status,
  };
}

/** What the API says about a benchmark result. */
export function toBenchmark(r: BenchmarkResult) {
  return {
    tier: r.tier,
    reason: r.reason,
    source: r.source,
    compared_value: r.comparedValue,
    compared_unit: r.comparedUnit,
    distance_to_optimal: r.distanceToOptimal,
    optimal_band: r.optimalBand,
    reference_id: r.referenceId,
    lab_range: r.labRange,
  };
}

/**
 * Readings read out of reports, and what they mean against the client's tiers.
 *
 * Access follows the report it came from:
 *  - read    — the owning account, or a provider with an active booking;
 *  - extract — the owning account (it spends model money on its own report);
 *  - decide  — confirm, reject, correct: a provider with an active booking
 *              only. This is a clinical decision. The owner is refused with 403
 *              (their own record, so nothing is hidden); a stranger gets 404.
 *              Proper care-team assignment replaces "active booking" later.
 *
 * Benchmarks are computed on read from stored inputs, never stored, and never
 * touch a profile's RRO stage.
 */
export class ReadingsService {
  constructor(
    private readonly profileAccess: ProfileAccessService,
    private readonly reports: ReportService,
    private readonly dictionary: MarkerDictionary,
  ) {}

  // ── Shaping ──

  private async referencesFor(codes: string[]): Promise<ReferenceInput[]> {
    return ReadingsService.referencesFor(codes);
  }

  private static async referencesFor(codes: string[]): Promise<ReferenceInput[]> {
    if (codes.length === 0) return [];
    const rows = await db
      .select()
      .from(biomarker_reference)
      .where(
        and(
          inArray(biomarker_reference.marker_code, codes),
          isNull(biomarker_reference.retired_at),
        ),
      );
    return rows.map(toReferenceInput);
  }

  private benchmarkOf(
    row: BiomarkerReadingRow,
    refs: readonly ReferenceInput[],
    subject: Subject,
  ): BenchmarkResult {
    return ReadingsService.benchmarkRow(row, refs, subject, this.dictionary);
  }

  private static benchmarkRow(
    row: BiomarkerReadingRow,
    refs: readonly ReferenceInput[],
    subject: Subject,
    dictionary: MarkerDictionary,
  ): BenchmarkResult {
    return benchmark(
      {
        markerCode: row.marker_code,
        value: Number(row.value),
        unit: row.unit,
        labRange:
          row.lab_range_low !== null || row.lab_range_high !== null
            ? {
                low: num(row.lab_range_low),
                high: num(row.lab_range_high),
                text: row.lab_range_text ?? '',
              }
            : null,
      },
      refs,
      subject,
      (code, value, unit) => dictionary.normalise(code, value, unit),
    );
  }

  /**
   * Newest first. Ties on the effective time (`measured_at`, undated last) are broken
   * deterministically: a CONFIRMED reading before a proposed one (the reviewer's
   * decision), then the later `created_at`, then the larger `id` as the final tiebreak.
   * A strictly newer proposed reading still outranks an older confirmed one.
   */
  static readonly newestFirst = [
    sql`${biomarker_readings.measured_at} DESC NULLS LAST`,
    sql`(${biomarker_readings.status} = 'confirmed') DESC`,
    desc(biomarker_readings.created_at),
    desc(biomarker_readings.id),
  ] as const;

  /** The reading each marker is tiered on (first row of `newestFirst`), plus unmapped rows. */
  static async latestPerMarker(profileId: string) {
    const rows = await db
      .select()
      .from(biomarker_readings)
      .where(
        and(
          eq(biomarker_readings.profile_id, profileId),
          ReadingsService.current,
          ReadingsService.reportKept,
          ne(biomarker_readings.status, 'rejected'),
        ),
      )
      .orderBy(...ReadingsService.newestFirst);
    const latest = new Map<string, BiomarkerReadingRow>();
    const unmapped: BiomarkerReadingRow[] = [];
    for (const r of rows) {
      if (!r.marker_code) {
        unmapped.push(r);
        continue;
      }
      if (!latest.has(r.marker_code)) latest.set(r.marker_code, r);
    }
    return { latest, unmapped };
  }

  /**
   * Every CONFIRMED, current reading of a profile with its benchmark, no access check: the
   * caller (the domain engine wrapper) has already scoped the profile. Same row filters and
   * same `benchmark()` call as `benchmarks()`: a superseded reading and one on a removed
   * report never appear. Proposed and rejected readings are left out; only a clinician's
   * confirmation lets a value feed a score.
   */
  static async confirmedWithBenchmarks(
    profileId: string,
    subject: Subject,
    dictionary: MarkerDictionary,
  ): Promise<{ row: BiomarkerReadingRow; benchmark: BenchmarkResult }[]> {
    const rows = await db
      .select()
      .from(biomarker_readings)
      .where(
        and(
          eq(biomarker_readings.profile_id, profileId),
          eq(biomarker_readings.status, 'confirmed'),
          ReadingsService.current,
          ReadingsService.reportKept,
        ),
      )
      .orderBy(...ReadingsService.newestFirst);
    const refs = await ReadingsService.referencesFor([
      ...new Set(rows.map((r) => r.marker_code).filter((c): c is string => c !== null)),
    ]);
    return rows.map((row) => ({
      row,
      benchmark: ReadingsService.benchmarkRow(row, refs, subject, dictionary),
    }));
  }

  private shape(row: BiomarkerReadingRow, refs: readonly ReferenceInput[], subject: Subject) {
    const def = row.marker_code ? this.dictionary.get(row.marker_code) : null;
    return {
      id: row.id,
      profile_id: row.profile_id,
      report_id: row.document_id,
      page_number: row.page_number,
      source_snippet: row.source_snippet,
      printed_name: row.printed_name,
      marker_code: row.marker_code,
      marker_name: def?.name ?? null,
      panel: def?.panel ?? null,
      raw_value: row.raw_value,
      comparator: row.comparator,
      value: Number(row.value),
      unit: row.unit,
      normalised_value: num(row.normalised_value),
      normalised_unit: row.normalised_unit,
      lab_range: {
        low: num(row.lab_range_low),
        high: num(row.lab_range_high),
        text: row.lab_range_text,
      },
      measured_at: row.measured_at,
      status: row.status,
      entry_method: row.entry_method,
      extraction_method: row.extraction_method,
      confidence: num(row.confidence),
      uncertain: row.uncertain,
      uncertain_reason: row.uncertain_reason,
      rro_state_at_reading: row.rro_state_at_reading,
      reviewed_at: row.reviewed_at,
      supersedes_id: row.supersedes_id,
      created_at: row.created_at,
      /** True until a clinician confirms it. */
      provisional: row.status !== 'confirmed',
      benchmark: toBenchmark(this.benchmarkOf(row, refs, subject)),
    };
  }

  /** A reading whose report has not been removed. A removed report's values are kept for the record and shown nowhere. */
  private static readonly reportKept = exists(
    db
      .select({ one: sql`1` })
      .from(documents)
      .where(
        and(eq(documents.id, biomarker_readings.document_id), ne(documents.status, 'deleted')),
      ),
  );

  /** A reading that nothing supersedes. */
  private static readonly current = notExists(
    db
      .select({ one: sql`1` })
      .from(sql`biomarker_readings AS newer`)
      .where(sql`newer.supersedes_id = ${biomarker_readings.id}`),
  );

  // ── Reads ──

  async forReport(caller: Caller, reportId: string) {
    await this.reports.forRead(caller, reportId);
    return this.shapedForReport(reportId);
  }

  /**
   * A report's current readings with their benchmarks, no access check: the
   * caller has already been through `ReportService.forRead`. `excludeRejected`
   * leaves what a clinician threw out, so only confirmed and proposed remain.
   */
  async shapedForReport(reportId: string, opts: { excludeRejected?: boolean } = {}) {
    const rows = await db
      .select()
      .from(biomarker_readings)
      .where(
        and(
          eq(biomarker_readings.document_id, reportId),
          ReadingsService.current,
          opts.excludeRejected ? ne(biomarker_readings.status, 'rejected') : undefined,
        ),
      )
      .orderBy(asc(biomarker_readings.page_number), asc(biomarker_readings.created_at));
    const refs = await this.referencesFor([
      ...new Set(rows.map((r) => r.marker_code).filter((c): c is string => c !== null)),
    ]);
    return rows.map((r) => this.shape(r, refs, {}));
  }

  async history(caller: Caller, profileId: string, q: ReadingsQuery) {
    await this.profileAccess.assertCanRead(caller, profileId);
    if (caller.request) requestCtx(caller.request).auditProfileId = profileId;

    const where = and(
      eq(biomarker_readings.profile_id, profileId),
      ReadingsService.current,
      ReadingsService.reportKept,
      q.marker ? eq(biomarker_readings.marker_code, q.marker) : undefined,
      q.status
        ? eq(biomarker_readings.status, q.status)
        : ne(biomarker_readings.status, 'rejected'),
    );
    const [{ total } = { total: 0 }] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(biomarker_readings)
      .where(where);
    const rows = await db
      .select()
      .from(biomarker_readings)
      .where(where)
      .orderBy(...ReadingsService.newestFirst)
      .limit(q.limit)
      .offset((q.page - 1) * q.limit);

    const subject: Subject = { sex: q.sex, ageYears: q.age };
    const refs = await this.referencesFor([
      ...new Set(rows.map((r) => r.marker_code).filter((c): c is string => c !== null)),
    ]);
    return { readings: rows.map((r) => this.shape(r, refs, subject)), total };
  }

  /**
   * The table API: the latest value per marker, grouped by panel. A rejected
   * reading never appears; a proposed one does, marked `provisional`.
   */
  async benchmarks(caller: Caller, profileId: string, q: BenchmarksQuery) {
    const resolved = await this.profileAccess.assertCanRead(caller, profileId);
    if (caller.request) requestCtx(caller.request).auditProfileId = profileId;

    const { latest, unmapped } = await ReadingsService.latestPerMarker(profileId);

    const subject: Subject = { sex: q.sex, ageYears: q.age };
    const refs = await this.referencesFor([...latest.keys()]);

    const panels = new Map<string, ReturnType<ReadingsService['shape']>[]>();
    for (const r of latest.values()) {
      const shaped = this.shape(r, refs, subject);
      const panel = shaped.panel ?? 'Other';
      if (q.panel && panel.toLowerCase() !== q.panel.toLowerCase()) continue;
      panels.set(panel, [...(panels.get(panel) ?? []), shaped]);
    }

    return {
      profile_id: profileId,
      // V-W13-4: the account holder's own readings stay open while consent is pending, and say so.
      // A provider reaches this only once consent is verified, and reads no label.
      consent_status: resolved?.consentStatus ?? null,
      subject: { sex: q.sex ?? null, age: q.age ?? null },
      panels: [...panels.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([panel, markers]) => ({
          panel,
          markers: markers.sort((a, b) => (a.marker_name ?? '').localeCompare(b.marker_name ?? '')),
        })),
      unmapped: q.panel ? [] : unmapped.map((r) => this.shape(r, [], subject)),
    };
  }

  // ── Reference data (not patient data) ──

  async panels() {
    const rows = await db
      .select({
        panel: biomarker_reference.panel_name,
        markers: sql<number>`count(*)::int`,
        needs_review: sql<number>`count(*) FILTER (WHERE ${biomarker_reference.review_status} = 'needs_review')::int`,
      })
      .from(biomarker_reference)
      .where(isNull(biomarker_reference.retired_at))
      .groupBy(biomarker_reference.panel_name)
      .orderBy(asc(biomarker_reference.panel_name));
    return rows;
  }

  async reference(q: ReferenceQuery) {
    const rows = await db
      .select()
      .from(biomarker_reference)
      .where(
        and(
          isNull(biomarker_reference.retired_at),
          q.panel ? sql`lower(${biomarker_reference.panel_name}) = lower(${q.panel})` : undefined,
        ),
      )
      .orderBy(asc(biomarker_reference.panel_name), asc(biomarker_reference.marker_name));
    return rows.map((r) => ({
      id: r.id,
      panel: r.panel_name,
      marker_code: r.marker_code,
      marker_name: r.marker_name,
      unit: r.unit,
      sex: r.sex,
      age_min_years: r.age_min_years,
      age_max_years: r.age_max_years,
      time_context: r.time_context,
      lab_reference: r.lab_reference,
      kind: r.kind,
      tiers: r.tiers,
      qualitative_labels: r.qualitative_labels,
      review_status: r.review_status,
      review_note: r.review_note,
    }));
  }

  // ── Clinical decisions ──

  /** The reading, if this caller may decide on it. */
  private async forDecision(caller: Caller, readingId: string): Promise<BiomarkerReadingRow> {
    const [row] = await db
      .select()
      .from(biomarker_readings)
      .where(
        and(
          eq(biomarker_readings.id, readingId),
          ReadingsService.current,
          ReadingsService.reportKept,
        ),
      )
      .limit(1);
    if (!row) throw new NotFoundError('Reading');
    if (caller.request) requestCtx(caller.request).auditProfileId = row.profile_id;

    if (isProvider(caller)) {
      if (!(await this.profileAccess.providerHasAccess(caller.userId, row.profile_id))) {
        throw new NotFoundError('Reading');
      }
      return row;
    }
    try {
      await this.profileAccess.assertOwns(caller.userId, row.profile_id);
    } catch (error) {
      if (error instanceof NotFoundError) throw new NotFoundError('Reading');
      throw error;
    }
    throw new ForbiddenError('Only the treating clinician can decide on a reading');
  }

  private async decide(
    caller: Caller,
    readingId: string,
    status: 'confirmed' | 'rejected',
  ): Promise<BiomarkerReadingRow> {
    const row = await this.forDecision(caller, readingId);
    if (row.status !== 'proposed') {
      throw new ConflictError(`Reading is already ${row.status}`, 'READING_STATE');
    }
    if (status === 'confirmed' && row.marker_code === null) {
      throw new ConflictError(
        'The marker is not recognised — correct the reading to name its marker before confirming',
        'UNMAPPED_MARKER',
      );
    }
    const [updated] = await db
      .update(biomarker_readings)
      .set({ status, reviewed_by_auth_id: caller.userId, reviewed_at: new Date() })
      .where(and(eq(biomarker_readings.id, readingId), eq(biomarker_readings.status, 'proposed')))
      .returning();
    if (!updated)
      throw new ConflictError('Reading changed — reload and try again', 'READING_STATE');
    return updated;
  }

  async confirm(caller: Caller, readingId: string) {
    const row = await this.decide(caller, readingId, 'confirmed');
    const refs = await this.referencesFor(row.marker_code ? [row.marker_code] : []);
    return this.shape(row, refs, {});
  }

  async reject(caller: Caller, readingId: string, _body: RejectReading) {
    const row = await this.decide(caller, readingId, 'rejected');
    return this.shape(row, [], {});
  }

  /**
   * Correct a value, unit or marker. The original is never edited: a new reading
   * is written that supersedes it, already confirmed by the clinician who made it.
   */
  async correct(caller: Caller, readingId: string, body: CorrectReading) {
    const old = await this.forDecision(caller, readingId);
    if (old.status === 'rejected') {
      throw new ConflictError('A rejected reading cannot be corrected', 'READING_STATE');
    }
    const markerCode = body.markerCode ?? old.marker_code;
    if (markerCode === null) {
      throw new ConflictError('Name the marker to confirm this reading', 'UNMAPPED_MARKER');
    }
    const def = this.dictionary.get(markerCode);
    if (!def) throw new ConflictError(`Unknown marker ${markerCode}`, 'UNKNOWN_MARKER');

    const value = body.value ?? Number(old.value);
    const unit = body.unit ?? old.unit;
    const normalised = this.dictionary.normalise(markerCode, value, unit);
    const now = new Date();

    const created = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(biomarker_readings)
        .values({
          profile_id: old.profile_id,
          document_id: old.document_id,
          page_number: old.page_number,
          source_snippet: old.source_snippet,
          printed_name: old.printed_name,
          marker_code: markerCode,
          raw_value: String(value),
          comparator: '=',
          value: String(value),
          unit,
          normalised_value: normalised ? String(normalised.value) : null,
          normalised_unit: normalised?.unit ?? null,
          lab_range_low: old.lab_range_low,
          lab_range_high: old.lab_range_high,
          lab_range_text: old.lab_range_text,
          measured_at: old.measured_at,
          status: 'confirmed',
          entry_method: 'manual',
          uncertain: false,
          uncertain_reason: body.note ?? null,
          rro_state_at_reading: old.rro_state_at_reading,
          created_by_auth_id: caller.userId,
          reviewed_by_auth_id: caller.userId,
          reviewed_at: now,
          supersedes_id: old.id,
        })
        .returning();
      return row as BiomarkerReadingRow;
    });
    const refs = await this.referencesFor([markerCode]);
    return this.shape(created, refs, {});
  }
}
