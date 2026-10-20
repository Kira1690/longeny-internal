import { ForbiddenError, UnprocessableEntityError } from '@longeny/errors';
import { createLogger } from '@longeny/utils';
import { desc, eq } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { type OutcomeNarrativeLogRow, outcome_narratives_log } from '../../db/schema.js';
import { getProviderAccess } from '../care-plan-draft/user-provider-client.js';
import { selectNarrativeGenerator } from './index.js';
import { RulesNarrativeGenerator } from './rules-generator.js';
import {
  NARRATIVE_NOTICE,
  type Narrative,
  type NarrativeGenerator,
  type NarrativeInput,
  type NarrativeProviderName,
} from './types.js';
import { fetchOutcomeReview, toNarrativeInput } from './user-provider-client.js';
import { validateNarrative } from './validator.js';

const logger = createLogger('outcome-narrative');

export interface NarrativeCaller {
  userId: string;
  /** Permissions of the verified token. */
  permissions?: readonly string[];
}

/** Writing needs this permission on the token, unless the caller is the profile's lead. */
export const WRITE_PERMISSION = 'care_plan:write';

export interface NarrativeOutcome {
  id: string;
  profile_id: string;
  provider: NarrativeProviderName;
  modelId: string | null;
  promptVersion: string;
  fallbackFrom?: NarrativeProviderName;
  fallbackReason?: string;
  narrative: Narrative;
  notice: string;
  created_at: string;
}

export const toNarrativeView = (row: OutcomeNarrativeLogRow): NarrativeOutcome => ({
  id: row.id,
  profile_id: row.profile_id,
  provider: row.provider,
  modelId: row.model_id,
  promptVersion: row.prompt_version,
  ...(row.fallback_from
    ? {
        fallbackFrom: row.fallback_from as NarrativeProviderName,
        fallbackReason: row.fallback_reason ?? undefined,
      }
    : {}),
  narrative: row.narrative as unknown as Narrative,
  notice: NARRATIVE_NOTICE,
  created_at: row.created_at.toISOString(),
});

export const MAX_LIST = 50;

/**
 * Writing a narrative spends a model call and puts text in the record, so it is narrower than
 * reading: an ACTIVE care team seat on this profile that holds `care_plan:write`, or the
 * profile's lead (whatever the token holds). Reading the review already proved a seat or admin;
 * an admin with no seat is refused here. The seat is asked of user-provider's internal
 * provider-access read (HMAC, the one the care plan draft uses); an unanswerable question is a
 * refusal. Runs before anything is generated, stored or metered.
 */
async function assertMayWrite(caller: NarrativeCaller, profileId: string): Promise<void> {
  const access = await getProviderAccess(caller.userId, profileId);
  if (!access.hasAccess || access.basis !== 'membership' || !access.role) {
    throw new ForbiddenError('Only a care team member can write a narrative');
  }
  if (access.role === 'lead') return;
  if (!(caller.permissions ?? []).includes(WRITE_PERMISSION)) {
    throw new ForbiddenError(`Writing a narrative requires ${WRITE_PERMISSION} or the lead seat`);
  }
}

/**
 * The outcome-review narrative (P-W13-1, framework section 12 step 9, diagram "9 Review, adjust
 * and optimise"). A short plain-language briefing for the care team at a review point.
 *
 * It decides nothing and changes nothing: it reads the outcome review user-provider already
 * computed, writes about it, and stores the text. It never moves the stage, edits the plan or
 * records a review decision, and the account holder never sees it.
 *
 * Reading: user-provider's call (the review is read with the caller's own bearer): the care team
 * and admins. Writing: an active seat with care_plan:write, or the lead (`assertMayWrite`). Provider dispatch follows `RRO_AI_PROVIDER`; when the model cannot
 * deliver a valid narrative the rules narrative answers and the response says so.
 */
export class OutcomeNarrativeService {
  constructor(private readonly generator: NarrativeGenerator = selectNarrativeGenerator()) {}

  async generate(
    caller: NarrativeCaller,
    profileId: string,
    bearer: string,
  ): Promise<NarrativeOutcome> {
    const review = await fetchOutcomeReview(profileId, bearer);
    await assertMayWrite(caller, profileId);
    const input: NarrativeInput = toNarrativeInput(review);
    if (input.domains.length === 0) {
      throw new UnprocessableEntityError(
        'No domain has a status to review yet. Classify the profile first; a narrative is not written without evidence.',
        'INSUFFICIENT_DATA',
      );
    }
    const usage = { profileId, actorAuthId: caller.userId };

    let used: NarrativeGenerator = this.generator;
    let fallbackFrom: NarrativeProviderName | undefined;
    let fallbackReason: string | undefined;
    let outcome = await used.generate(input, usage);
    if (outcome.refused) {
      fallbackFrom = used.name;
      fallbackReason = `${outcome.reason}: ${outcome.detail}`.slice(0, 200);
      logger.warn(
        { profileId, provider: used.name, reason: outcome.reason },
        'narrative fell back to rules',
      );
      used = new RulesNarrativeGenerator();
      outcome = await used.generate(input, usage);
    }
    if (outcome.refused) throw new Error('the rules writer refused; it never should');

    // Held to the same validator whoever wrote it.
    const verdict = validateNarrative(outcome.narrative, input);
    if (!verdict.ok) throw new Error(`the rules writer broke its own rules: ${verdict.detail}`);

    const [row] = await db
      .insert(outcome_narratives_log)
      .values({
        profile_id: profileId,
        requested_by_auth_id: caller.userId,
        provider: used.name,
        model_id: used.modelId,
        prompt_version: used.promptVersion,
        fallback_from: fallbackFrom ?? null,
        fallback_reason: fallbackReason ?? null,
        narrative: verdict.narrative as unknown as Record<string, unknown>,
      })
      .returning();
    if (!row) throw new Error('narrative row was not stored');
    return toNarrativeView(row);
  }

  /**
   * Latest narratives for a profile, newest first. The same access check as generating: the
   * outcome review is read with the caller's bearer, so only people who may read the review
   * may read what was written about it.
   */
  async list(profileId: string, bearer: string, limit: number): Promise<NarrativeOutcome[]> {
    await fetchOutcomeReview(profileId, bearer);
    const rows = await db
      .select()
      .from(outcome_narratives_log)
      .where(eq(outcome_narratives_log.profile_id, profileId))
      .orderBy(desc(outcome_narratives_log.created_at), desc(outcome_narratives_log.id))
      .limit(Math.min(Math.max(limit, 1), MAX_LIST));
    return rows.map(toNarrativeView);
  }
}
