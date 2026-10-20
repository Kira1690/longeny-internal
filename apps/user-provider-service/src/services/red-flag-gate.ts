import { AppError, NotFoundError } from '@longeny/errors';
import { type ClassifierRedFlagInput, type RroDomain, isValidRroTransition } from '@longeny/types';
import { createLogger } from '@longeny/utils';
import { and, asc, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { care_team_audit, care_team_member, profile_red_flags, rro_state } from '../db/schema.js';

/**
 * The red-flag gate (framework section 8, V-W12-5): while a profile has an open red flag it is
 * in "clinical review required", and routine RRO management is refused with 409
 * CLINICAL_REVIEW_REQUIRED until a lead clinician clears every flag. This module is the one
 * place that rule, and the state it keeps on `rro_state`, are written; the care plan, confirm
 * and transition code only call `assertNoOpenRedFlags`.
 */

const logger = createLogger('red-flag-gate');

export type RedFlagRow = typeof profile_red_flags.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** A query handle: the pool or a transaction. */
type Q = typeof db | Tx;

/** Actor placeholder in `care_team_audit` for rows written by a service, not a person. */
export const SYSTEM_ACTOR_ID = '00000000-0000-0000-0000-000000000000';

/** What the refused operation was, recorded in the audit row. */
export type BlockedOperation = 'care_plan_approve' | 'rro_confirm' | 'rro_transition';

/** The open flags, oldest first. */
export async function openRedFlags(q: Q, profileId: string): Promise<RedFlagRow[]> {
  return q
    .select()
    .from(profile_red_flags)
    .where(and(eq(profile_red_flags.profile_id, profileId), eq(profile_red_flags.status, 'open')))
    .orderBy(asc(profile_red_flags.raised_at), asc(profile_red_flags.id));
}

export function isClinicalReviewRequired(error: unknown): error is AppError {
  return error instanceof AppError && error.code === 'CLINICAL_REVIEW_REQUIRED';
}

/** The shape of one flag inside a 409 body: enough to know what blocks, and who must clear it. */
function blockingView(f: RedFlagRow) {
  return {
    id: f.id,
    flag_key: f.flag_key,
    source: f.source,
    raised_at: f.raised_at,
    note: f.note,
  };
}

/**
 * Refuse routine RRO management while a flag is open. The caller must hold the `rro_state`
 * lock (FOR UPDATE / FOR SHARE) so a flag raised in parallel is either seen here or waits
 * for the caller to finish.
 */
export async function assertNoOpenRedFlags(q: Q, profileId: string): Promise<void> {
  const open = await openRedFlags(q, profileId);
  if (open.length === 0) return;
  throw new AppError(
    'Clinical review is required: a red flag is open on this profile. The lead clinician must clear it first.',
    409,
    'CLINICAL_REVIEW_REQUIRED',
    true,
    { openFlags: open.map(blockingView) },
  );
}

/** Take the profile's `rro_state` lock. FOR UPDATE for writers of flags, FOR SHARE for the gated operations. */
export async function lockRroState(q: Q, profileId: string, mode: 'update' | 'share' = 'update') {
  const [row] = await q
    .select()
    .from(rro_state)
    .where(eq(rro_state.profile_id, profileId))
    .for(mode)
    .limit(1);
  if (!row) throw new NotFoundError('RRO state');
  return row;
}

/** The lead's seat, if any; the audit rows of service-raised flags are filed under it. */
export async function activeLeadSeat(q: Q, profileId: string) {
  const [seat] = await q
    .select()
    .from(care_team_member)
    .where(
      and(
        eq(care_team_member.profile_id, profileId),
        eq(care_team_member.status, 'active'),
        eq(care_team_member.is_lead, true),
      ),
    )
    .limit(1);
  return seat ?? null;
}

/**
 * A refused attempt leaves a row of its own. Written OUTSIDE the refused transaction (which
 * rolled back), best effort: a failed audit write must not turn a 409 into a 500.
 */
export async function recordBlockedAttempt(input: {
  profileId: string;
  operation: BlockedOperation;
  membershipId?: string | null;
  actorUserId?: string | null;
  error: AppError;
}) {
  try {
    const openFlags = (input.error.metadata?.openFlags ?? []) as Array<{ id: string }>;
    await db.insert(care_team_audit).values({
      membership_id: input.membershipId ?? SYSTEM_ACTOR_ID,
      profile_id: input.profileId,
      action: 'red_flag_blocked',
      actor_user_id: input.actorUserId ?? SYSTEM_ACTOR_ID,
      metadata: { operation: input.operation, open_flag_ids: openFlags.map((f) => f.id) },
    });
  } catch (error) {
    logger.error({ error, profileId: input.profileId }, 'Blocked-attempt audit write failed');
  }
}

/**
 * Recompute `review_required` / `review_reason` from the open flags and, while any is open,
 * make Reverse the pending suggestion (section 7: a red flag is Reverse). The stage itself
 * never moves here: only the lead's confirm moves it. Call inside the transaction that
 * changed a flag, with the `rro_state` row already locked.
 *
 * Reverse is only suggested where the taxonomy can reach it (a profile in `optimise` falls
 * back one step at a time); `review_required` is set either way.
 */
export async function syncReviewState(
  tx: Tx,
  profileId: string,
  options: { classificationId?: string | null } = {},
) {
  const state = await lockRroState(tx, profileId);
  const open = await openRedFlags(tx, profileId);
  const now = new Date();

  if (open.length === 0) {
    if (state.review_required || state.review_reason !== null) {
      await tx
        .update(rro_state)
        .set({ review_required: false, review_reason: null, updated_at: now })
        .where(eq(rro_state.profile_id, profileId));
    }
    return { reviewRequired: false, openCount: 0 };
  }

  const keys = [...new Set(open.map((f) => f.flag_key))];
  const set: Partial<typeof rro_state.$inferInsert> = {
    review_required: true,
    review_reason: reviewReason(open.map((f) => f.flag_key)),
    updated_at: now,
  };
  if (
    state.current_state !== 'reverse' &&
    state.suggested_state !== 'reverse' &&
    // D19: an open flag makes Reverse reachable from optimise in one step.
    isValidRroTransition(state.current_state, 'reverse', { openRedFlag: true })
  ) {
    set.suggested_state = 'reverse';
    set.suggested_by = 'rules';
    set.suggested_at = now;
    set.suggested_classification_id = options.classificationId ?? null;
    set.suggested_rationale = `Red flag override (framework section 8): ${keys.join(', ')}`;
  }
  await tx.update(rro_state).set(set).where(eq(rro_state.profile_id, profileId));
  return { reviewRequired: true, openCount: open.length };
}

/** The `review_reason` text for the open flags' keys: how many, and which. */
export function reviewReason(flagKeys: readonly string[]): string {
  // Sorted: flags raised in one transaction share a timestamp, and the text must not depend on row order.
  const keys = [...new Set(flagKeys)].sort();
  return `Open red flag${flagKeys.length === 1 ? '' : 's'} (${flagKeys.length}): ${keys.join(', ')}`;
}

/**
 * The flags a classification asks for, one per key: each detected section 8 code (first match
 * text wins, repeats collapse) and a single `acute` flag naming every domain scored 4.
 */
export function classifierFlagSet(input: {
  redFlags?: ClassifierRedFlagInput[];
  acuteDomains?: RroDomain[];
}): Array<{ flagKey: string; note: string }> {
  const wanted = new Map<string, string>();
  for (const f of input.redFlags ?? []) {
    if (!wanted.has(f.code)) wanted.set(f.code, f.matched.trim() || f.code);
  }
  if ((input.acuteDomains ?? []).length > 0) {
    wanted.set('acute', `Domain scored 4 (acute): ${[...new Set(input.acuteDomains)].join(', ')}`);
  }
  return [...wanted].map(([flagKey, note]) => ({ flagKey, note: note.slice(0, 2000) }));
}

export interface ClassifierFlagOutcome {
  created: RedFlagRow[];
  /** Flags the classification carried that were already recorded. */
  duplicates: number;
  openCount: number;
  reviewRequired: boolean;
}

/**
 * Raise the flags a classification found. Idempotent: the same classification and flag is one
 * row however often it is delivered, and a flag still open from an earlier classification is
 * not stacked a second time. Runs inside the caller's transaction.
 */
export async function raiseClassifierFlags(
  tx: Tx,
  profileId: string,
  input: {
    classificationId: string;
    redFlags?: ClassifierRedFlagInput[];
    acuteDomains?: RroDomain[];
  },
): Promise<ClassifierFlagOutcome> {
  await lockRroState(tx, profileId);

  const lead = await activeLeadSeat(tx, profileId);
  const created: RedFlagRow[] = [];
  let duplicates = 0;
  for (const { flagKey, note } of classifierFlagSet(input)) {
    const [row] = await tx
      .insert(profile_red_flags)
      .values({
        profile_id: profileId,
        flag_key: flagKey,
        source: 'classifier',
        note,
        classification_id: input.classificationId,
      })
      .onConflictDoNothing()
      .returning();
    if (!row) {
      duplicates++;
      continue;
    }
    created.push(row);
    await tx.insert(care_team_audit).values({
      membership_id: lead?.id ?? SYSTEM_ACTOR_ID,
      profile_id: profileId,
      action: 'red_flag_raised',
      actor_user_id: SYSTEM_ACTOR_ID,
      metadata: {
        flag_id: row.id,
        flag_key: flagKey,
        source: 'classifier',
        classification_id: input.classificationId,
      },
    });
  }

  const { reviewRequired, openCount } = await syncReviewState(tx, profileId, {
    classificationId: input.classificationId,
  });
  return { created, duplicates, openCount, reviewRequired };
}
