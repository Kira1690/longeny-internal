import { ForbiddenError } from '@longeny/errors';
import { createLogger, createServiceClient } from '@longeny/utils';
import type { ProviderQueueQuery } from '@longeny/validators';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { config } from '../config/index.js';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';
import { consentStatesFor } from './consent-state.js';
import {
  type QueueRawRow,
  type QueueRow,
  buildQueuePage,
  deriveQueueRow,
  utcDay,
  withoutClinicalData,
} from './provider-queue.js';

const logger = createLogger('provider-queue');
const AI_CONTENT_TIMEOUT_MS = 3_000;

export interface QueueAiClient {
  post<T>(path: string, body: unknown): Promise<T>;
}

const datesSchema = z.array(
  z.object({ profile_id: z.string().uuid(), last_classification_at: z.string() }),
);

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/**
 * ProviderQueueService — a clinician's worklist (V-W12-1, week-08 section 8.1, framework section
 * 12 step 5 "clinical review").
 *
 * The queue is the caller's own ACTIVE care team seats on ACTIVE profiles, nothing else: a
 * pending-consent seat, a removed one and a deactivated profile are not listed, and there is no
 * ambient provider access. The caller must hold the `provider` role; an account holder, and
 * deliberately an admin (who has no seats), get 403.
 *
 * One aggregated query set per request, whatever the caseload: the memberships with their
 * patient, stage and open-flag, reassessment, check-in, plan and activity aggregates in one
 * statement, then ONE call to ai-content for the page's last-classification dates. Filtering,
 * ordering and paging are pure functions (provider-queue.ts). ai-content being down degrades
 * only `last_classification_at` (null, and `meta.classification_dates` says `unavailable`).
 */
export class ProviderQueueService {
  constructor(
    private readonly aiContent: QueueAiClient = createServiceClient(
      'user-provider-service',
      config.AI_CONTENT_SERVICE_URL,
      config.HMAC_SECRET,
    ),
  ) {}

  async list(
    caller: { authId: string; roles: readonly string[] },
    query: ProviderQueueQuery,
    now: Date = new Date(),
  ) {
    if (!caller.roles.includes('provider')) {
      throw new ForbiddenError('The patient queue is for providers');
    }

    const [account] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.auth_id, caller.authId))
      .limit(1);
    const empty = {
      data: [] as QueueRow[],
      meta: {
        total: 0,
        limit: query.limit,
        offset: query.offset,
        classification_dates: 'ok' as 'ok' | 'unavailable',
      },
    };
    if (!account) return empty;

    const aggregated = await this.aggregate(account.id);
    // V-W13-4: a patient whose consent is not verified stays on the list, flagged, with no clinical data.
    const states = await consentStatesFor(aggregated.map((r) => r.profile_id));
    const raw = aggregated.map((r) => {
      const state = states.get(r.profile_id);
      const labelled = {
        ...r,
        consent_status: state?.status ?? 'not_requested',
        consent_blocked: state?.blocks ?? false,
      };
      return state?.blocks ? withoutClinicalData(labelled) : labelled;
    });
    const rows = raw.map((r) => deriveQueueRow(r, utcDay(now), config.CHECKIN_REMINDER_AFTER_DAYS));
    const { page, total } = buildQueuePage(rows, query);

    let classificationDates: 'ok' | 'unavailable' = 'ok';
    const classifiable = page.filter((r) => !r.consent_pending);
    if (classifiable.length > 0) {
      try {
        const res = await withTimeout(
          this.aiContent.post<{ data: unknown }>('/internal/classifications/latest-dates', {
            profileIds: classifiable.map((r) => r.profile_id),
          }),
          AI_CONTENT_TIMEOUT_MS,
        );
        const parsed = datesSchema.parse(res.data);
        const byProfile = new Map(parsed.map((d) => [d.profile_id, d.last_classification_at]));
        for (const row of classifiable)
          row.last_classification_at = byProfile.get(row.profile_id) ?? null;
      } catch (error) {
        classificationDates = 'unavailable';
        logger.warn({ error }, 'Queue built without ai-content classification dates');
      }
    }

    return {
      data: page,
      meta: {
        total,
        limit: query.limit,
        offset: query.offset,
        classification_dates: classificationDates,
      },
    };
  }

  /**
   * Every active seat of the provider on an active profile, with the aggregates, in ONE statement.
   * Each aggregate is grouped by profile over the provider's own profiles, so the cost follows the
   * caseload, not the table sizes.
   */
  private async aggregate(providerUserId: string): Promise<QueueRawRow[]> {
    const result = await db.execute(sql`
      WITH mine AS (
        SELECT m.id AS membership_id, m.profile_id, m.role, m.is_lead, m.created_at AS added_at
          FROM care_team_member m
          JOIN profiles p ON p.id = m.profile_id
         WHERE m.provider_user_id = ${providerUserId}
           AND m.status = 'active'
           AND p.status = 'active'
      ),
      flags AS (
        SELECT f.profile_id,
               count(*)::int AS open_flags,
               bool_or(f.flag_key = 'acute') AS acute_flag
          FROM profile_red_flags f
         WHERE f.status = 'open' AND f.profile_id IN (SELECT profile_id FROM mine)
         GROUP BY f.profile_id
      ),
      acute_domains AS (
        SELECT DISTINCT d.profile_id
          FROM rro_domain_state d
         WHERE d.status = 'acute' AND d.profile_id IN (SELECT profile_id FROM mine)
      ),
      reassess AS (
        SELECT r.profile_id, count(*)::int AS pending
          FROM reassessment_trigger r
         WHERE r.status = 'pending' AND r.profile_id IN (SELECT profile_id FROM mine)
         GROUP BY r.profile_id
      ),
      checkins AS (
        SELECT c.profile_id, max(c.check_in_date)::text AS last_date, max(c.created_at) AS last_at
          FROM care_plan_check_in c
         WHERE c.profile_id IN (SELECT profile_id FROM mine)
         GROUP BY c.profile_id
      ),
      tasks AS (
        SELECT t.profile_id, min(t.active_from) AS since
          FROM care_plan_task t
         WHERE t.status = 'active' AND t.profile_id IN (SELECT profile_id FROM mine)
         GROUP BY t.profile_id
      ),
      notes AS (
        SELECT n.profile_id, max(n.created_at) AS last_at
          FROM clinician_note n
         WHERE n.profile_id IN (SELECT profile_id FROM mine)
         GROUP BY n.profile_id
      )
      SELECT mine.membership_id, mine.profile_id, mine.role, mine.is_lead, mine.added_at,
             p.first_name, p.last_name, p.relation, p.is_self, p.gender,
             s.current_state, s.goal, s.entered_at, s.review_required,
             COALESCE(flags.open_flags, 0) AS open_flags,
             COALESCE(flags.acute_flag, false) AS acute_flag,
             (acute_domains.profile_id IS NOT NULL) AS acute_domain,
             COALESCE(reassess.pending, 0) AS pending_reassessments,
             checkins.last_date AS last_check_in_date,
             tasks.since AS tasks_since,
             pl.status AS plan_status,
             pl.current_version AS plan_current_version,
             pl.latest_status AS plan_latest_version_status,
             COALESCE(pl.pending_items, 0) AS plan_pending_clinician_items,
             GREATEST(mine.added_at, s.updated_at, checkins.last_at, notes.last_at) AS last_activity_at
        FROM mine
        JOIN profiles p ON p.id = mine.profile_id
        LEFT JOIN rro_state s ON s.profile_id = mine.profile_id
        LEFT JOIN flags ON flags.profile_id = mine.profile_id
        LEFT JOIN acute_domains ON acute_domains.profile_id = mine.profile_id
        LEFT JOIN reassess ON reassess.profile_id = mine.profile_id
        LEFT JOIN checkins ON checkins.profile_id = mine.profile_id
        LEFT JOIN tasks ON tasks.profile_id = mine.profile_id
        LEFT JOIN notes ON notes.profile_id = mine.profile_id
        LEFT JOIN LATERAL (
          SELECT cp.status, cp.current_version, v.status AS latest_status,
                 CASE WHEN v.status = 'draft'
                      THEN (SELECT count(*)::int FROM jsonb_array_elements(v.items) e
                             WHERE e->>'clinician_to_complete' = 'true')
                      ELSE 0 END AS pending_items
            FROM care_plans cp
            LEFT JOIN LATERAL (
              SELECT cv.status, cv.items FROM care_plan_versions cv
               WHERE cv.care_plan_id = cp.id ORDER BY cv.version DESC LIMIT 1
            ) v ON true
           WHERE cp.profile_id = mine.profile_id AND cp.status <> 'archived'
           ORDER BY (cp.status = 'active') DESC, cp.created_at DESC
           LIMIT 1
        ) pl ON true
    `);

    return (result as unknown as Array<Record<string, unknown>>).map((r) => ({
      membership_id: r.membership_id as string,
      profile_id: r.profile_id as string,
      role: r.role as string,
      is_lead: r.is_lead as boolean,
      added_at: toDate(r.added_at),
      first_name: r.first_name as string,
      last_name: (r.last_name as string | null) ?? null,
      relation: r.relation as string,
      is_self: r.is_self as boolean,
      gender: (r.gender as string | null) ?? null,
      current_state: (r.current_state as string | null) ?? null,
      goal: (r.goal as string | null) ?? null,
      entered_at: r.entered_at ? toDate(r.entered_at) : null,
      review_required: (r.review_required as boolean | null) ?? null,
      open_flags: Number(r.open_flags),
      acute_flag: Boolean(r.acute_flag),
      acute_domain: Boolean(r.acute_domain),
      pending_reassessments: Number(r.pending_reassessments),
      last_check_in_date: (r.last_check_in_date as string | null) ?? null,
      tasks_since: r.tasks_since ? toDate(r.tasks_since) : null,
      plan_status: (r.plan_status as string | null) ?? null,
      plan_current_version: r.plan_current_version === null ? null : Number(r.plan_current_version),
      plan_latest_version_status: (r.plan_latest_version_status as string | null) ?? null,
      plan_pending_clinician_items: Number(r.plan_pending_clinician_items ?? 0),
      last_activity_at: toDate(r.last_activity_at),
    }));
  }
}
