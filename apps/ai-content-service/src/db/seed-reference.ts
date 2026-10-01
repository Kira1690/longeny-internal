// ─────────────────────────────────────────────────────────────
// Client reference tiers → biomarker_reference
// ─────────────────────────────────────────────────────────────
// Idempotent: a row is keyed by (source, source_row_id), so running this again
// updates in place and never duplicates. Reads the shipped seed JSON only; the
// client's original sheet is not needed on the server.
//
//   bun run db:seed-reference
// ─────────────────────────────────────────────────────────────

import { sql } from 'drizzle-orm';
import type { ReferenceSeedRow, RejectedRow } from '../services/biomarkers/reference-import.js';
import seed from './reference-data/biomarker-reference.seed.json';
import { db } from './index.js';
import { biomarker_reference } from './schema.js';

const rows = seed.rows as ReferenceSeedRow[];
const rejected = seed.rejected as RejectedRow[];

async function main() {
  for (const r of rows) {
    const values = {
      panel_name: r.panelName,
      marker_code: r.markerCode,
      marker_name: r.markerName,
      unit: r.unit,
      sex: r.sex,
      age_min_years: r.ageMinYears,
      age_max_years: r.ageMaxYears,
      time_context: r.timeContext,
      lab_reference: r.labReference,
      kind: r.kind,
      tiers: r.tiers,
      qualitative_labels: r.qualitativeLabels,
      review_status: r.reviewStatus,
      review_note: r.reviewNote,
      source: r.source,
      source_row_id: r.sourceRowId,
      raw_labels: r.rawLabels,
      raw_ranges: r.rawRanges,
    };
    await db
      .insert(biomarker_reference)
      .values(values)
      .onConflictDoUpdate({
        target: [biomarker_reference.source, biomarker_reference.source_row_id],
        set: values,
      });
  }

  const [counts] = await db
    .select({
      total: sql<number>`count(*)::int`,
      ok: sql<number>`count(*) filter (where review_status = 'ok')::int`,
      needs_review: sql<number>`count(*) filter (where review_status = 'needs_review')::int`,
      qualitative: sql<number>`count(*) filter (where kind = 'qualitative')::int`,
    })
    .from(biomarker_reference);

  console.log(`seeded ${rows.length} rows from ${seed.source}`);
  console.log(
    `table now: ${counts?.total} rows (ok ${counts?.ok}, needs_review ${counts?.needs_review}, qualitative ${counts?.qualitative})`,
  );
  if (rejected.length) {
    console.log(`not seeded (${rejected.length} rejected):`);
    for (const x of rejected) console.log(`  #${x.sourceRowId} ${x.markerName}: ${x.reason}`);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error('Reference seed error:', e);
  process.exit(1);
});
