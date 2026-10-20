import { NotFoundError } from '@longeny/errors';
import { and, desc, eq, isNotNull, isNull } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { rro_classifications } from '../../db/schema.js';
import { getActiveDomainConfig } from '../rro-domain-config.service.js';

/**
 * One stored classification, for the lead's confirm in user-provider. The caller names the
 * profile it is acting on; a row that belongs to another profile answers exactly like a row
 * that does not exist (404), so a classification id never works across tenants.
 */
export async function getClassificationForProfile(id: string, profileId: string) {
  const [row] = await db
    .select()
    .from(rro_classifications)
    .where(and(eq(rro_classifications.id, id), eq(rro_classifications.profile_id, profileId)))
    .limit(1);
  if (!row) throw new NotFoundError('Classification');
  return {
    ...row,
    confidence: row.confidence === null ? null : Number(row.confidence),
  };
}

/**
 * A profile's recent domain classifications, newest first, trimmed to what the transition
 * review reads (V-W12-6): per domain the score, the status and the scored evidence's input and
 * score. Also the active config's observation period and critical domains, so user-provider has
 * one source for them. Refusals (no overall state) carry no evidence and are skipped.
 */
export async function listDomainClassificationsForReview(profileId: string, limit: number) {
  const rows = await db
    .select({
      id: rro_classifications.id,
      created_at: rro_classifications.created_at,
      config_version: rro_classifications.config_version,
      suggested_state: rro_classifications.suggested_state,
      domain_scores: rro_classifications.domain_scores,
    })
    .from(rro_classifications)
    .where(
      and(
        eq(rro_classifications.profile_id, profileId),
        isNotNull(rro_classifications.domain_scores),
        isNull(rro_classifications.refused_reason),
      ),
    )
    .orderBy(desc(rro_classifications.created_at), desc(rro_classifications.id))
    .limit(limit);

  const { version, config } = await getActiveDomainConfig();
  return {
    config: {
      version,
      observation_period_days: config.observation_period_days,
      critical_domains: Object.entries(config.domains)
        .filter(([, d]) => d.critical)
        .map(([domain]) => domain),
    },
    classifications: rows.map((r) => ({
      id: r.id,
      created_at: r.created_at.toISOString(),
      config_version: r.config_version,
      suggested_state: r.suggested_state,
      domains: Object.fromEntries(
        Object.entries(r.domain_scores?.domains ?? {}).map(([domain, d]) => [
          domain,
          {
            score: d.score,
            status: d.status,
            evidence: d.basis
              .filter((e) => e.score !== null)
              .map((e) => ({ input: e.input, score: e.score })),
          },
        ]),
      ),
    })),
  };
}
