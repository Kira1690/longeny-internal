import { NotFoundError } from '@longeny/errors';
import { and, eq } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { rro_classifications } from '../../db/schema.js';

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
