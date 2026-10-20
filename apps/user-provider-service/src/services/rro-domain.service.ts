import type { RroDomain, RroDomainScore, RroDomainStatus } from '@longeny/types';
import { and, asc, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { rro_domain_state, rro_domain_transition } from '../db/schema.js';
import type { DbTx, ProfileService } from './profile.service.js';

export type RroDomainStateRow = typeof rro_domain_state.$inferSelect;

export interface UpsertDomainStateInput {
  /** 0-4, or null when the domain has no evidence yet. */
  score: RroDomainScore | null;
  status: RroDomainStatus;
  /** Same vocabulary as rro_transition.source. The confirm gate writes 'clinician'. */
  source: string;
  reason?: string;
  basis?: unknown;
  baselineStatus?: RroDomainStatus | null;
  status90d?: RroDomainStatus | null;
  goalStatus?: RroDomainStatus | null;
}

/**
 * Stored per-domain RRO status. Reads work for any profile, including a
 * deactivated one (the history stays readable). Writes go through the active
 * profile guard, so a deactivated profile refuses them.
 */
export class RroDomainService {
  constructor(private readonly profileService: ProfileService) {}

  async getDomainStates(profileId: string): Promise<RroDomainStateRow[]> {
    return db
      .select()
      .from(rro_domain_state)
      .where(eq(rro_domain_state.profile_id, profileId))
      .orderBy(asc(rro_domain_state.domain));
  }

  /**
   * Create or update one domain's row. A transition row is appended in the same
   * transaction when the status or score changes (or on first write); an
   * identical write only refreshes nothing and records nothing.
   */
  async upsertDomainState(
    profileId: string,
    domain: RroDomain,
    input: UpsertDomainStateInput,
    /** Run inside the caller's transaction (the physician confirm), otherwise on its own. */
    outer?: DbTx,
  ): Promise<RroDomainStateRow> {
    await this.profileService.assertActiveProfileForService(profileId);

    const work = async (tx: DbTx) => {
      const [existing] = await tx
        .select()
        .from(rro_domain_state)
        .where(and(eq(rro_domain_state.profile_id, profileId), eq(rro_domain_state.domain, domain)))
        .for('update')
        .limit(1);

      const unchanged =
        existing && existing.status === input.status && existing.score === input.score;
      if (unchanged) return existing;

      const now = new Date();
      const values = {
        score: input.score,
        status: input.status,
        basis: input.basis ?? existing?.basis ?? null,
        baseline_status:
          input.baselineStatus === undefined
            ? (existing?.baseline_status ?? null)
            : input.baselineStatus,
        status_90d:
          input.status90d === undefined ? (existing?.status_90d ?? null) : input.status90d,
        goal_status:
          input.goalStatus === undefined ? (existing?.goal_status ?? null) : input.goalStatus,
        set_by: input.source,
        set_at: now,
        updated_at: now,
      };

      let row: RroDomainStateRow;
      if (existing) {
        [row] = await tx
          .update(rro_domain_state)
          .set(values)
          .where(eq(rro_domain_state.id, existing.id))
          .returning();
      } else {
        // A concurrent first write loses on the unique key and the caller retries.
        [row] = await tx
          .insert(rro_domain_state)
          .values({ profile_id: profileId, domain, ...values })
          .returning();
      }

      await tx.insert(rro_domain_transition).values({
        profile_id: profileId,
        domain,
        from_status: existing?.status ?? null,
        to_status: input.status,
        from_score: existing?.score ?? null,
        to_score: input.score,
        reason: input.reason ?? null,
        source: input.source,
      });

      return row;
    };
    return outer ? work(outer) : db.transaction(work);
  }
}
