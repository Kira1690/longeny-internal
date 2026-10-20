import { UnprocessableEntityError } from '@longeny/errors';
import { type DomainClassification, RRO_DOMAINS } from '@longeny/types';
import { and, desc, eq, inArray, isNotNull, ne } from 'drizzle-orm';
import { db } from '../../db/index.js';
import {
  biomarker_readings,
  documents,
  intake_submissions,
  marker_domain,
  report_sections,
  rro_classifications,
} from '../../db/schema.js';
import type { DraftInput, DraftSection } from './types.js';

/** Section types a plan draft reads: what to do, what comes next, what was flagged. */
const SECTION_TYPES = ['suggestion', 'next_step', 'flag'] as const;
const MAX_SECTIONS = 30;

export interface GatheredDraftInput {
  input: Omit<DraftInput, 'rroStage'>;
  sourceSectionIds: string[];
  classificationId: string;
}

/**
 * Read what a draft is written from, from this service's own tables.
 *
 * Domain evidence: the LATEST domain classification row (contract `domain-1`). It is not
 * recomputed here: a draft built on a fresh model run would spend without being asked.
 * When there is none, or the latest one is a stored refusal (`insufficient_data`), or no
 * domain scored, the draft is refused (422 `INSUFFICIENT_DATA`) rather than invented.
 *
 * Report sections: suggestion, next_step and flag sections whose marker has a CONFIRMED
 * reading (or that are report-wide), newest per type and marker, from reports that are not
 * deleted. Report-wide sections were written from the report's proposed and confirmed values
 * together; the confirmed gate applies to the marker-specific ones.
 */
export async function gatherDraftInput(profileId: string): Promise<GatheredDraftInput> {
  const [classification] = await db
    .select()
    .from(rro_classifications)
    .where(
      and(
        eq(rro_classifications.profile_id, profileId),
        eq(rro_classifications.contract_version, 'domain-1'),
        isNotNull(rro_classifications.domain_scores),
      ),
    )
    .orderBy(desc(rro_classifications.created_at))
    .limit(1);

  if (!classification?.domain_scores) {
    throw new UnprocessableEntityError(
      'There is no domain classification for this profile yet. Run it first; a draft is not written without evidence.',
      'INSUFFICIENT_DATA',
    );
  }
  if (classification.refused_reason) {
    throw new UnprocessableEntityError(
      'The latest domain classification had nothing to score. Add a report or intake and classify again; a draft is not written without evidence.',
      'INSUFFICIENT_DATA',
    );
  }
  const scores: DomainClassification = classification.domain_scores;
  const domains: DraftInput['domains'] = [];
  for (const domain of RRO_DOMAINS) {
    const d = scores.domains[domain];
    if (d && d.status !== 'insufficient_data') {
      domains.push({ domain, status: d.status, score: d.score });
    }
  }
  if (domains.length === 0) {
    throw new UnprocessableEntityError(
      'No domain has scored evidence; a draft is not written without evidence.',
      'INSUFFICIENT_DATA',
    );
  }

  const [intakeRow] = await db
    .select()
    .from(intake_submissions)
    .where(eq(intake_submissions.profile_id, profileId))
    .orderBy(desc(intake_submissions.version))
    .limit(1);

  const confirmedRows = await db
    .selectDistinct({ code: biomarker_readings.marker_code })
    .from(biomarker_readings)
    .where(
      and(eq(biomarker_readings.profile_id, profileId), eq(biomarker_readings.status, 'confirmed')),
    );
  const confirmed = new Set(confirmedRows.flatMap((r) => (r.code ? [r.code] : [])));

  const rows = await db
    .select({ s: report_sections })
    .from(report_sections)
    .innerJoin(documents, eq(documents.id, report_sections.document_id))
    .where(
      and(
        eq(report_sections.profile_id, profileId),
        inArray(report_sections.section_type, [...SECTION_TYPES]),
        ne(documents.status, 'deleted'),
      ),
    )
    .orderBy(desc(report_sections.created_at), report_sections.sort_order);

  const newest = new Map<string, DraftSection>();
  for (const { s } of rows) {
    if (s.marker_code !== null && !confirmed.has(s.marker_code)) continue;
    const key = `${s.section_type}|${s.marker_code ?? `title:${s.title}`}`;
    if (newest.has(key)) continue; // rows are newest first
    newest.set(key, {
      id: s.id,
      type: s.section_type as DraftSection['type'],
      markerCode: s.marker_code,
      severity: s.severity,
      title: s.title,
      body: s.body,
    });
    if (newest.size >= MAX_SECTIONS) break;
  }
  const sections = [...newest.values()];

  // The primary domain of each marker, so a rules line about flagged tests carries it.
  const codes = [...new Set(sections.flatMap((s) => (s.markerCode ? [s.markerCode] : [])))];
  if (codes.length > 0) {
    const mapped = await db
      .select({ code: marker_domain.marker_code, domain: marker_domain.domain })
      .from(marker_domain)
      .where(and(inArray(marker_domain.marker_code, codes), eq(marker_domain.is_primary, true)));
    const byCode = new Map(mapped.map((m) => [m.code, m.domain]));
    for (const s of sections)
      s.markerDomain = s.markerCode ? (byCode.get(s.markerCode) ?? null) : null;
  }

  return {
    input: {
      domains,
      sections,
      intake: intakeRow
        ? {
            symptoms: intakeRow.symptoms,
            goals: intakeRow.goals,
            conditions: intakeRow.conditions,
            medicationCount: intakeRow.medications.length,
          }
        : null,
    },
    sourceSectionIds: sections.map((s) => s.id),
    classificationId: classification.id,
  };
}
