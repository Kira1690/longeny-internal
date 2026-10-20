import { ConflictError, ForbiddenError, NotFoundError } from '@longeny/errors';
import { createLogger } from '@longeny/utils';
import { db } from '../../db/index.js';
import { care_plan_drafts_log } from '../../db/schema.js';
import { gatherDraftInput } from './gather.js';
import { selectDraftGenerator } from './index.js';
import { RulesDraftGenerator } from './rules-generator.js';
import type { DraftGenerator, DraftItem, DraftProviderName } from './types.js';
import {
  type StoredDraft,
  getConfirmedStage,
  getProviderAccess,
  hasOpenDraft,
  storeDraft,
} from './user-provider-client.js';
import { validateDraftItems, withPrescriptionPlaceholder } from './validator.js';

const logger = createLogger('care-plan-draft');

/** Roles that may draft; the same list user-provider enforces on the plan routes. */
const DRAFTING_ROLES = ['lead', 'doctor', 'physiotherapist'];

export interface DraftCaller {
  userId: string;
  userRole?: string;
  userRoles?: string[];
}

export interface DraftOutcome {
  care_plan_id: string;
  plan_status: StoredDraft['plan_status'];
  version: StoredDraft['version'];
  provider: DraftProviderName;
  modelId: string | null;
  promptVersion: string;
  sourceSectionIds: string[];
  domainClassificationId: string;
  fallbackFrom?: DraftProviderName;
  fallbackReason?: string;
  logId: string;
}

/**
 * Generate a DRAFT care plan version for a profile (P-W11-2, framework section 12 step 6).
 *
 * It creates a draft in user-provider and nothing else: it never approves, it creates no
 * tasks, and the account holder never sees it (drafts stay on the provider side). The lead
 * clinician edits and approves through the existing plan routes.
 *
 * Who may ask: a provider with an ACTIVE care team membership on the profile, in a role that
 * may draft. A booking-only provider, a provider with no engagement, an admin and the
 * account holder are refused; user-provider checks the membership again when it stores.
 *
 * Provider dispatch follows `RRO_AI_PROVIDER`. When the model cannot deliver a valid draft
 * the rules drafter answers and the response and log row say so. There is no mock fallback.
 */
export class CarePlanDraftService {
  constructor(private readonly generator: DraftGenerator = selectDraftGenerator()) {}

  async generate(caller: DraftCaller, profileId: string): Promise<DraftOutcome> {
    const isProvider =
      caller.userRole === 'provider' || (caller.userRoles ?? []).includes('provider');
    if (!isProvider) {
      throw new ForbiddenError('Only a care team clinician can generate a care plan draft');
    }
    const access = await getProviderAccess(caller.userId, profileId);
    // Membership only: an engagement booking is not a seat on the care team. 404, like a stranger.
    if (!access.hasAccess || access.basis !== 'membership') throw new NotFoundError('Profile');
    if (!access.role || !DRAFTING_ROLES.includes(access.role)) {
      throw new ForbiddenError('Your role on this care team cannot draft care plans');
    }

    // Refuse before spending anything on a model.
    if (await hasOpenDraft(profileId)) {
      throw new ConflictError(
        'This plan already has a draft — the lead edits that draft instead',
        'CARE_PLAN_DRAFT_EXISTS',
      );
    }

    const gathered = await gatherDraftInput(profileId);
    const rroStage = await getConfirmedStage(profileId);
    const input = { ...gathered.input, rroStage };
    const usage = { profileId, actorAuthId: caller.userId };

    let used: DraftGenerator = this.generator;
    let fallbackFrom: DraftProviderName | undefined;
    let fallbackReason: string | undefined;
    let outcome = await used.generate(input, usage);
    if (outcome.refused) {
      fallbackFrom = used.name;
      fallbackReason = `${outcome.reason}: ${outcome.detail}`.slice(0, 200);
      logger.warn(
        { profileId, provider: used.name, reason: outcome.reason },
        'draft fell back to rules',
      );
      used = new RulesDraftGenerator();
      outcome = await used.generate(input, usage);
    }
    if (outcome.refused) throw new Error('the rules drafter refused; it never should');

    // Held to the same validator whoever wrote it; the rules templates are tested against it too.
    const generated = validateDraftItems(outcome.items);
    if (!generated.ok)
      throw new Error(`the rules drafter broke its own rules: ${generated.detail}`);
    const items: DraftItem[] = withPrescriptionPlaceholder(generated.items);
    const final = validateDraftItems(items, { allowPlaceholder: true });
    if (!final.ok) throw new Error(`final draft invalid: ${final.detail}`);

    const generatedBy = {
      provider: used.name,
      model: used.modelId,
      promptVersion: used.promptVersion,
      sourceIds: [gathered.classificationId, ...gathered.sourceSectionIds],
      ...(fallbackFrom ? { fallbackFrom: 'bedrock' as const, fallbackReason } : {}),
    };

    let stored: StoredDraft | null = null;
    let logId = '';
    try {
      stored = await storeDraft(profileId, {
        title: outcome.title,
        summary: outcome.summary,
        items,
        generatedBy,
        requestedByAuthId: caller.userId,
      });
    } finally {
      // A generation that was paid for is recorded even when storing it failed.
      const [log] = await db
        .insert(care_plan_drafts_log)
        .values({
          profile_id: profileId,
          requested_by_auth_id: caller.userId,
          provider: used.name,
          model_id: used.modelId,
          prompt_version: used.promptVersion,
          source_section_ids: gathered.sourceSectionIds,
          domain_classification_id: gathered.classificationId,
          plan_version_id: stored?.version.id ?? null,
          items_count: items.length,
          fallback_from: fallbackFrom ?? null,
          fallback_reason: fallbackReason ?? null,
        })
        .returning({ id: care_plan_drafts_log.id });
      logId = log?.id ?? '';
    }
    return {
      care_plan_id: stored.care_plan_id,
      plan_status: stored.plan_status,
      version: stored.version,
      provider: used.name,
      modelId: used.modelId,
      promptVersion: used.promptVersion,
      sourceSectionIds: gathered.sourceSectionIds,
      domainClassificationId: gathered.classificationId,
      ...(fallbackFrom ? { fallbackFrom, fallbackReason } : {}),
      logId,
    };
  }
}
