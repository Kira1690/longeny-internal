// ─────────────────────────────────────────────────────────────
// RRO domain model seed: marker_domain + rro_domain_config v1
// ─────────────────────────────────────────────────────────────
// Idempotent. marker_domain rows are keyed by (marker_code, domain) and updated in
// place; the config is keyed by version. Config v1 becomes active only when no
// other version is active, so re-running never swaps a live config.
//
//   bun run db:seed-rro-domain
// ─────────────────────────────────────────────────────────────

import { parseRroDomainConfig } from '@longeny/validators';
import { eq, sql } from 'drizzle-orm';
import { db } from './index.js';
import markerSeed from './reference-data/marker-domain.seed.json';
import {
  RRO_DOMAIN_CONFIG_SOURCE,
  RRO_DOMAIN_CONFIG_V1,
} from './reference-data/rro-domain-config.v1.js';
import { marker_domain, rro_domain_config } from './schema.js';

type Database = typeof db;

export async function seedRroDomain(database: Database = db) {
  const mappings = markerSeed.mappings;
  await database.transaction(async (tx) => {
    for (const m of mappings) {
      const values = {
        marker_code: m.marker_code,
        domain: m.domain as (typeof marker_domain.$inferInsert)['domain'],
        is_primary: m.is_primary,
        rationale: m.rationale,
        needs_review: m.needs_review,
        mapping_version: markerSeed.mapping_version,
      };
      // A changed primary must release the old one first, or the one-primary index trips.
      if (m.is_primary) {
        await tx
          .update(marker_domain)
          .set({ is_primary: false })
          .where(
            sql`${marker_domain.marker_code} = ${m.marker_code} AND ${marker_domain.domain} <> ${m.domain} AND ${marker_domain.is_primary}`,
          );
      }
      await tx
        .insert(marker_domain)
        .values(values)
        .onConflictDoUpdate({
          target: [marker_domain.marker_code, marker_domain.domain],
          set: values,
        });
    }

    const config = parseRroDomainConfig(RRO_DOMAIN_CONFIG_V1);
    const [active] = await tx
      .select({ version: rro_domain_config.version })
      .from(rro_domain_config)
      .where(eq(rro_domain_config.status, 'active'))
      .limit(1);
    const [existing] = await tx
      .select({ id: rro_domain_config.id })
      .from(rro_domain_config)
      .where(eq(rro_domain_config.version, config.version))
      .limit(1);

    if (existing) {
      await tx
        .update(rro_domain_config)
        .set({ config, source: RRO_DOMAIN_CONFIG_SOURCE })
        .where(eq(rro_domain_config.id, existing.id));
    } else {
      const makeActive = !active;
      await tx.insert(rro_domain_config).values({
        version: config.version,
        status: makeActive ? 'active' : 'draft',
        config,
        source: RRO_DOMAIN_CONFIG_SOURCE,
        activated_at: makeActive ? new Date() : null,
      });
    }
  });

  const [counts] = await database
    .select({
      rows: sql<number>`count(*)::int`,
      markers: sql<number>`count(distinct marker_code)::int`,
      needs_review: sql<number>`count(*) filter (where needs_review)::int`,
    })
    .from(marker_domain);
  return counts;
}

if (import.meta.main) {
  seedRroDomain()
    .then((c) => {
      console.log(
        `marker_domain: ${c?.rows} rows over ${c?.markers} markers (${c?.needs_review} flagged for clinician review)`,
      );
      process.exit(0);
    })
    .catch((e) => {
      console.error('RRO domain seed error:', e);
      process.exit(1);
    });
}
