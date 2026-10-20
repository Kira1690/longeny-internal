import { ForbiddenError } from '@longeny/errors';
import { buildPaginationMeta } from '@longeny/utils';
import { desc, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { clinician_note } from '../db/schema.js';
import { type Caller, type ProfileActor, resolveProfileActor } from './profile-actor.js';

type NoteRow = typeof clinician_note.$inferSelect;

export function toNoteView(row: NoteRow) {
  return {
    id: row.id,
    profile_id: row.profile_id,
    author_user_id: row.author_user_id,
    author_role: row.author_role,
    body: row.body,
    created_at: row.created_at,
  };
}

/**
 * ClinicianNoteService — free-text clinical notes on a patient, written and read
 * by the active care team only. The account holder and admins are refused (403):
 * a note is a clinician's working record, not something shown to the family, and
 * an admin has an account-management role, not a place on the team. A caller
 * with no relationship to the profile at all is a 404, like everywhere else.
 *
 * Notes are append-only. There is no edit and no delete, in the API or, through
 * a trigger, in the database.
 */
export class ClinicianNoteService {
  private requireTeam(actor: ProfileActor) {
    if (!actor.membership) {
      throw new ForbiddenError('Only the active care team of this profile can use clinician notes');
    }
    return actor.membership;
  }

  async addNote(caller: Caller, profileId: string, body: string) {
    const actor = await resolveProfileActor(caller, profileId);
    const member = this.requireTeam(actor);

    const [row] = await db
      .insert(clinician_note)
      .values({
        profile_id: profileId,
        author_user_id: member.provider_user_id,
        author_role: member.role,
        body,
      })
      .returning();
    return toNoteView(row);
  }

  async listNotes(caller: Caller, profileId: string, page: number, limit: number) {
    const actor = await resolveProfileActor(caller, profileId);
    this.requireTeam(actor);

    const [{ total }] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(clinician_note)
      .where(eq(clinician_note.profile_id, profileId));
    const rows = await db
      .select()
      .from(clinician_note)
      .where(eq(clinician_note.profile_id, profileId))
      .orderBy(desc(clinician_note.created_at), desc(clinician_note.id))
      .limit(limit)
      .offset((page - 1) * limit);
    return { data: rows.map(toNoteView), pagination: buildPaginationMeta(total, page, limit) };
  }
}
