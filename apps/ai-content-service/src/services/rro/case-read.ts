import { NotFoundError } from '@longeny/errors';
import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { rro_classifications } from '../../db/schema.js';
import { IntakeService } from '../intake.service.js';

/**
 * Reads for the clinician workspace in user-provider (V-W12-1 queue, V-W12-2 case detail).
 *
 * Both are service-to-service: user-provider has already decided that the caller is an active
 * member of the profile's care team, and names the profile. Neither writes anything.
 */

const intake = new IntakeService();

/** The profile's latest intake (every version stays in the table) or null when it never submitted one. */
async function latestIntake(profileId: string) {
  try {
    return await intake.get(profileId);
  } catch (error) {
    if (error instanceof NotFoundError) return null;
    throw error;
  }
}

/**
 * The profile's latest domain classification, in full (scores, status and the evidence behind
 * each), or null. Refusals and the legacy overall-only rows carry no domain scores and are
 * skipped, like the transition review's own read.
 */
async function latestDomainClassification(profileId: string) {
  const [row] = await db
    .select()
    .from(rro_classifications)
    .where(
      and(
        eq(rro_classifications.profile_id, profileId),
        isNotNull(rro_classifications.domain_scores),
        isNull(rro_classifications.refused_reason),
      ),
    )
    .orderBy(desc(rro_classifications.created_at), desc(rro_classifications.id))
    .limit(1);
  if (!row?.domain_scores) return null;
  return {
    id: row.id,
    created_at: row.created_at.toISOString(),
    provider: row.provider,
    intake_version: row.intake_version,
    config_version: row.config_version,
    rules_version: row.rules_version,
    suggested_state: row.suggested_state,
    overall: row.domain_scores.overall,
    review_required: row.domain_scores.reviewRequired,
    review_reason: row.domain_scores.reviewReason,
    domains: row.domain_scores.domains,
  };
}

/** Intake and the latest domain classification of one profile. */
export async function readCaseForProvider(profileId: string) {
  const [latest_intake, latest_classification] = await Promise.all([
    latestIntake(profileId),
    latestDomainClassification(profileId),
  ]);
  return { intake: latest_intake, latest_classification };
}

/** When each profile was last domain-classified; profiles never classified are omitted. */
export async function latestClassificationDates(profileIds: string[]) {
  if (profileIds.length === 0) return [];
  const rows = await db
    .select({
      profile_id: rro_classifications.profile_id,
      last: sql<Date>`max(${rro_classifications.created_at})`,
    })
    .from(rro_classifications)
    .where(
      and(
        inArray(rro_classifications.profile_id, profileIds),
        isNotNull(rro_classifications.domain_scores),
        isNull(rro_classifications.refused_reason),
      ),
    )
    .groupBy(rro_classifications.profile_id);
  return rows.map((r) => ({
    profile_id: r.profile_id,
    last_classification_at: new Date(r.last).toISOString(),
  }));
}
