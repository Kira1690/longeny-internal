import {
  type GdprClient,
  type GdprServiceErasure,
  type GdprSubject,
  eraseWithRegistry,
  exportWithRegistry,
  indexRegistry,
  retentionSummary,
  ruleWhere,
  subjectParams,
} from '@longeny/types';
import { createLogger, createServiceClient } from '@longeny/utils';
import { config } from '../config/index.js';
import { sqlClient } from '../db/index.js';
import * as stripeService from '../services/stripe.service.js';
import { PAYMENT_REGISTRY } from './registry.js';

const logger = createLogger('payment:gdpr');
const client = sqlClient as unknown as GdprClient;

/**
 * Financial records are kept this long; older ones are deleted outright at erasure.
 * PAYMENT_RETENTION_YEARS (integer 1..30, default 7) — the tax-record period of the operating
 * jurisdiction; Vijay to confirm (G216). Read here, beside the feature, like the other
 * service-owned settings; an invalid value stops the service at start.
 */
function retentionYears(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 7;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 30) {
    throw new Error('PAYMENT_RETENTION_YEARS must be an integer between 1 and 30');
  }
  return n;
}
export const RETENTION_YEARS = retentionYears(process.env.PAYMENT_RETENTION_YEARS);

/**
 * Export and erasure of everything payment holds about an account (V-W14-1).
 *
 * Order: (1) the gateway, outside our transaction: delete the gateway customer and cancel live
 * subscriptions (a failure is reported in `notes`, never silently dropped, and does not stop the
 * erasure of our own rows: the gateway holds its own copy and has its own retention); (2) ONE
 * transaction: orders older than seven years are deleted with their children, then the registry
 * anonymises the rest (amounts and dates stay, the person is cut loose).
 */
export class GdprService {
  async export(subject: GdprSubject) {
    return {
      service: 'payment',
      tables: await exportWithRegistry(client, PAYMENT_REGISTRY, subject),
    };
  }

  async erase(subject: GdprSubject): Promise<GdprServiceErasure> {
    const notes: string[] = [];
    const byTable = indexRegistry(PAYMENT_REGISTRY);
    const params = subjectParams(subject);
    const orders = byTable.get('orders');
    const customers = byTable.get('gateway_customers');
    const subs = byTable.get('subscriptions');
    if (!orders || !customers || !subs) throw new Error('payment registry is incomplete');

    for (const c of await client.unsafe(
      `SELECT payment_gateway, gateway_customer_id FROM gateway_customers WHERE ${ruleWhere(customers, byTable)}`,
      params,
    )) {
      if (c.payment_gateway !== 'stripe') continue;
      try {
        await stripeService.deleteCustomer(String(c.gateway_customer_id));
      } catch (error) {
        logger.error({ error }, 'Failed to delete the gateway customer');
        notes.push('gateway customer could not be deleted at the gateway');
      }
    }
    for (const s of await client.unsafe(
      `SELECT gateway_subscription_id FROM subscriptions
        WHERE ${ruleWhere(subs, byTable)} AND status IN ('active','trialing','past_due')
          AND gateway_subscription_id IS NOT NULL`,
      params,
    )) {
      try {
        await stripeService.cancelSubscription(String(s.gateway_subscription_id), true);
      } catch (error) {
        logger.error({ error }, 'Failed to cancel the gateway subscription');
        notes.push('a gateway subscription could not be cancelled at the gateway');
      }
    }

    const tables = await client.begin(async (tx) => {
      await tx.unsafe('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [
        `gdpr:payment:${subject.accountIds[0] ?? subject.profileIds[0] ?? 'none'}`,
      ]);
      const old = `SELECT id FROM orders WHERE ${ruleWhere(orders, byTable)} AND created_at < now() - interval '${RETENTION_YEARS} years'`;
      for (const [table, column] of [
        ['refunds', 'order_id'],
        ['payments', 'order_id'],
        ['invoices', 'order_id'],
        ['order_items', 'order_id'],
        ['orders', 'id'],
      ] as const) {
        await tx.unsafe(`DELETE FROM ${table} WHERE ${column} IN (${old})`, params);
      }
      return eraseWithRegistry(tx, PAYMENT_REGISTRY, subject);
    });
    logger.info({ tables: tables.length }, 'GDPR erasure completed (payment)');
    return {
      service: 'payment',
      tables,
      notes,
      retention: retentionSummary(PAYMENT_REGISTRY, tables, {
        clinical: 0,
        financial: RETENTION_YEARS,
      }),
    };
  }

  /** Legacy single-id routes: ask user-provider who the user id belongs to. */
  async resolveSubject(userId: string): Promise<GdprSubject | null> {
    const peer = createServiceClient(
      'payment-service',
      config.USER_PROVIDER_SERVICE_URL,
      config.HMAC_SECRET,
    );
    try {
      return (await peer.get<{ data: GdprSubject }>(`/internal/gdpr/subject/${userId}`)).data;
    } catch (error) {
      if ((error as { status?: number }).status === 404) return null;
      throw error;
    }
  }
}

export const gdprService = new GdprService();

export const emptySubject = (userId: string): GdprSubject => ({
  profileIds: [],
  accountIds: [userId],
  providerIds: [],
  emails: [],
});
