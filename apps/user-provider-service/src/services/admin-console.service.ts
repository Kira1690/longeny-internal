import {
  CONSOLE_NOTIFICATION_CHANNELS,
  CONSOLE_RECENT_DAYS,
  type ConsoleAuditType,
  RRO_STATES,
  SMALL_CELL_MASK,
  SMALL_CELL_THRESHOLD,
} from '@longeny/types';
import { createLogger } from '@longeny/utils';
import type {
  ConsoleAuditQuery,
  ConsoleProvidersQuery,
  ConsoleSummaryQuery,
} from '@longeny/validators';
import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { adminActionTypeEnum, phi_access_log, providerStatusEnum } from '../db/schema.js';
import { resolveReportRange, suppress, suppressAll } from './outcomes-reporting.js';

const logger = createLogger('admin-console');

/** What the audit row needs from the HTTP request. */
export interface ConsoleRequestInfo {
  path: string;
  ip: string | null;
  userAgent: string | null;
  correlationId: string | null;
}

export interface ConsoleCaller {
  authId: string;
  roles: readonly string[];
}

const rowsOf = (result: unknown) => result as unknown as Array<Record<string, unknown>>;

const toIso = (value: unknown): string => new Date(value as string | number | Date).toISOString();

/** Counts keyed by `k`, every expected key present (0 when absent), unknown keys ignored. */
function fill<K extends string>(keys: readonly K[], rows: unknown): Record<K, number> {
  const counts = Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
  for (const r of rowsOf(rows)) if ((r.k as string) in counts) counts[r.k as K] = Number(r.n);
  return counts;
}

/**
 * Admin console read models (V-W13-3), for the console cards of the pilot-ops screen.
 *
 *  - `summary`: AGGREGATES ONLY. Every number is suppressed like docs/30 (a count of 1..4 is the
 *    string '<5', 0 stays 0) and no total is published next to a breakdown, so a masked cell cannot
 *    be recovered by subtraction. No profile id, name or row leaves it.
 *  - `providers`: the verification queue. Per-provider operational data (the name the provider
 *    registered, the state, when it was submitted); no email, no patient data.
 *  - `audit`: a page of the security-relevant audit rows: admin actions (admin_actions) and the
 *    access log's denials and admin reads (phi_access_log). Actor ids, actions and outcomes only:
 *    never a payload, a path, a profile id or a patient name.
 *
 * Every read is written to phi_access_log (the success row here, with counts and no data; the
 * denials by the audit middleware).
 */
export class AdminConsoleService {
  // ── GET /admin/console/summary ──

  async summary(
    caller: ConsoleCaller,
    _query: ConsoleSummaryQuery,
    request: ConsoleRequestInfo,
    now: Date = new Date(),
  ) {
    const startedAt = Date.now();
    const since = new Date(now.getTime() - CONSOLE_RECENT_DAYS * 86_400_000).toISOString();
    const providerStates = providerStatusEnum.enumValues;
    const actionTypes = adminActionTypeEnum.enumValues;

    const [accounts, stages, providers, flags, reassessments, proposals, notifs, actions, denied] =
      await Promise.all([
        db.execute(sql`SELECT count(*)::int AS n FROM users`),
        db.execute(sql`
          SELECT s.current_state AS k, count(*)::int AS n
            FROM rro_state s JOIN profiles p ON p.id = s.profile_id
           WHERE p.status = 'active'
           GROUP BY 1`),
        db.execute(sql`SELECT status::text AS k, count(*)::int AS n FROM providers GROUP BY 1`),
        db.execute(sql`
          SELECT count(*)::int AS n
            FROM profile_red_flags f JOIN profiles p ON p.id = f.profile_id
           WHERE f.status = 'open' AND p.status = 'active'`),
        db.execute(sql`
          SELECT count(*)::int AS n
            FROM reassessment_trigger r JOIN profiles p ON p.id = r.profile_id
           WHERE r.status = 'pending' AND p.status = 'active'`),
        db.execute(sql`
          SELECT count(*)::int AS n
            FROM care_team_member m JOIN profiles p ON p.id = m.profile_id
           WHERE m.status = 'pending_consent' AND p.status = 'active'`),
        db.execute(sql`
          SELECT channel::text AS k, count(*)::int AS n
            FROM notification_log
           WHERE status = 'failed' AND created_at >= ${since}::timestamptz
           GROUP BY 1`),
        db.execute(sql`
          SELECT action_type::text AS k, count(*)::int AS n
            FROM admin_actions
           WHERE created_at >= ${since}::timestamptz
           GROUP BY 1`),
        db.execute(sql`
          SELECT count(*)::int AS n
            FROM phi_access_log
           WHERE success = false AND occurred_at >= ${since}::timestamptz`),
      ]);

    const single = (rows: unknown) => suppress(Number(rowsOf(rows)[0]?.n ?? 0));

    const data = {
      generated_at: now.toISOString(),
      suppression: {
        rule: `A count from 1 to ${SMALL_CELL_THRESHOLD - 1} is returned as '${SMALL_CELL_MASK}'; 0 stays 0. No total is published next to a breakdown.`,
        threshold: SMALL_CELL_THRESHOLD,
        mask: SMALL_CELL_MASK,
      },
      accounts: single(accounts),
      profiles_by_stage: suppressAll(fill(RRO_STATES, stages)),
      providers_by_state: suppressAll(fill(providerStates, providers)),
      open_red_flags: single(flags),
      pending_reassessments: single(reassessments),
      pending_care_team_proposals: single(proposals),
      notification_failures_last_7d: suppressAll(fill(CONSOLE_NOTIFICATION_CHANNELS, notifs)),
      sensitive_events_last_7d: {
        since: since,
        admin_actions_by_type: suppressAll(fill(actionTypes, actions)),
        access_denied: single(denied),
      },
    };

    await this.audit(caller, request, startedAt, 'admin.console.summary.read', {
      report: 'summary',
      aggregates_only: true,
    });
    return { data };
  }

  // ── GET /admin/console/providers ──

  async providers(
    caller: ConsoleCaller,
    query: ConsoleProvidersQuery,
    request: ConsoleRequestInfo,
  ) {
    const startedAt = Date.now();
    const [rows, total] = await Promise.all([
      db.execute(sql`
        SELECT p.id, p.business_name, p.display_name, p.status::text AS state,
               p.created_at AS registered_at,
               (SELECT min(v.created_at) FROM provider_verification v WHERE v.provider_id = p.id) AS submitted_at,
               (SELECT max(v.reviewed_at) FROM provider_verification v WHERE v.provider_id = p.id) AS last_reviewed_at,
               (SELECT count(*)::int FROM provider_verification v WHERE v.provider_id = p.id AND v.status = 'pending') AS docs_pending,
               (SELECT count(*)::int FROM provider_verification v WHERE v.provider_id = p.id AND v.status = 'approved') AS docs_approved,
               (SELECT count(*)::int FROM provider_verification v WHERE v.provider_id = p.id AND v.status = 'rejected') AS docs_rejected
          FROM providers p
         WHERE p.status = ${query.state}::provider_status
         ORDER BY p.created_at ASC, p.id ASC
         LIMIT ${query.limit} OFFSET ${query.offset}`),
      db.execute(sql`
        SELECT count(*)::int AS n FROM providers WHERE status = ${query.state}::provider_status`),
    ]);

    const items = rowsOf(rows).map((r) => ({
      provider_id: r.id as string,
      name: r.business_name as string,
      display_name: (r.display_name as string | null) ?? null,
      state: r.state as string,
      registered_at: toIso(r.registered_at),
      submitted_at: r.submitted_at ? toIso(r.submitted_at) : null,
      last_reviewed_at: r.last_reviewed_at ? toIso(r.last_reviewed_at) : null,
      documents: {
        pending: Number(r.docs_pending),
        approved: Number(r.docs_approved),
        rejected: Number(r.docs_rejected),
      },
    }));
    const count = Number(rowsOf(total)[0]?.n ?? 0);

    await this.audit(caller, request, startedAt, 'admin.console.providers.read', {
      report: 'providers',
      state: query.state,
      limit: query.limit,
      offset: query.offset,
      rows_total: count,
      rows_returned: items.length,
    });
    return {
      data: { state: query.state, items },
      meta: { total: count, limit: query.limit, offset: query.offset },
    };
  }

  // ── GET /admin/console/audit ──

  async auditLog(
    caller: ConsoleCaller,
    query: ConsoleAuditQuery,
    request: ConsoleRequestInfo,
    now: Date = new Date(),
  ) {
    const startedAt = Date.now();
    const range = resolveReportRange(query, now);
    const start = range.start.toISOString();
    const end = range.end.toISOString();
    const want = (t: ConsoleAuditType) => !query.type || query.type === t;

    // Disjoint by construction: admin_actions rows; denied access rows; successful admin.* reads.
    const parts = [];
    if (want('admin_action')) {
      parts.push(sql`
        SELECT a.id, 'admin_action'::text AS type, a.created_at AS at, a.admin_id::text AS actor_id,
               NULL::text AS actor_role, a.action_type::text AS action, a.target_type AS target_type,
               a.target_id::text AS target_id, 'success'::text AS outcome, NULL::int AS status_code
          FROM admin_actions a
         WHERE a.created_at >= ${start}::timestamptz AND a.created_at < ${end}::timestamptz`);
    }
    if (want('access_denied')) {
      parts.push(sql`
        SELECT l.id, 'access_denied'::text AS type, l.occurred_at AS at, l.actor_id AS actor_id,
               l.actor_role AS actor_role, l.action AS action, l.resource_type AS target_type,
               NULL::text AS target_id, 'denied'::text AS outcome, l.status_code AS status_code
          FROM phi_access_log l
         WHERE l.success = false
           AND l.occurred_at >= ${start}::timestamptz AND l.occurred_at < ${end}::timestamptz`);
    }
    if (want('admin_read')) {
      parts.push(sql`
        SELECT l.id, 'admin_read'::text AS type, l.occurred_at AS at, l.actor_id AS actor_id,
               l.actor_role AS actor_role, l.action AS action, l.resource_type AS target_type,
               NULL::text AS target_id, 'success'::text AS outcome, l.status_code AS status_code
          FROM phi_access_log l
         WHERE l.success = true AND l.action LIKE 'admin.%'
           AND l.occurred_at >= ${start}::timestamptz AND l.occurred_at < ${end}::timestamptz`);
    }
    const union = sql.join(parts, sql` UNION ALL `);

    const [rows, total] = await Promise.all([
      db.execute(sql`
        SELECT * FROM (${union}) u
         ORDER BY u.at DESC, u.id DESC
         LIMIT ${query.limit} OFFSET ${query.offset}`),
      db.execute(sql`SELECT count(*)::int AS n FROM (${union}) u`),
    ]);

    const items = rowsOf(rows).map((r) => ({
      id: r.id as string,
      type: r.type as ConsoleAuditType,
      at: toIso(r.at),
      actor_id: r.actor_id as string,
      actor_role: (r.actor_role as string | null) ?? null,
      action: r.action as string,
      target_type: (r.target_type as string | null) ?? null,
      target_id: (r.target_id as string | null) ?? null,
      outcome: r.outcome as 'success' | 'denied',
      status_code: r.status_code === null ? null : Number(r.status_code),
    }));
    const count = Number(rowsOf(total)[0]?.n ?? 0);

    await this.audit(caller, request, startedAt, 'admin.console.audit.read', {
      report: 'audit',
      type: query.type ?? null,
      from: range.from,
      to: range.to,
      limit: query.limit,
      offset: query.offset,
      rows_total: count,
      rows_returned: items.length,
    });
    return {
      data: {
        range: { from: range.from, to: range.to, days: range.days },
        type: query.type ?? null,
        items,
      },
      meta: { total: count, limit: query.limit, offset: query.offset },
    };
  }

  // ── Audit ──

  /**
   * The success row of a console read, with what it covered (counts, never ids or names). The audit
   * middleware writes the failures. A failed write is logged loudly and the read is still answered.
   */
  private async audit(
    caller: ConsoleCaller,
    request: ConsoleRequestInfo,
    startedAt: number,
    action: string,
    detail: Record<string, unknown>,
  ) {
    try {
      await db.insert(phi_access_log).values({
        actor_id: caller.authId,
        actor_role: caller.roles.includes('super_admin') ? 'super_admin' : 'admin',
        profile_id: null,
        action,
        resource_type: 'admin_console',
        resource_id: null,
        purpose: 'platform_administration',
        method: 'GET',
        path: request.path,
        status_code: 200,
        success: true,
        duration_ms: Date.now() - startedAt,
        ip: request.ip,
        user_agent: request.userAgent,
        correlation_id: request.correlationId,
        detail,
      });
    } catch (error) {
      logger.error({ error, action }, 'Admin console audit write failed');
    }
  }
}
