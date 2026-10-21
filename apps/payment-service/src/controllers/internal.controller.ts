import type { GdprSubject } from '@longeny/types';
import { createLogger } from '@longeny/utils';
import { and, eq, gte, inArray, lt } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  gateway_customers,
  invoices,
  order_items,
  orders,
  payments,
  refunds,
  subscriptions,
} from '../db/schema.js';
import { emptySubject, gdprService } from '../gdpr/gdpr.service.js';
import * as stripeService from '../services/stripe.service.js';

const logger = createLogger('payment-service:internal');

/**
 * GET /internal/gdpr/user-data/:userId
 * Return all payment data for a user (DSAR - Data Subject Access Request).
 */
export async function getUserPaymentData({ params }: any) {
  const userId = params.userId;

  const userOrders = await db
    .select()
    .from(orders)
    .where(eq(orders.user_id, userId))
    .orderBy(orders.created_at);
  const orderIds = userOrders.map((o) => o.id);

  const [
    orderItemsList,
    paymentsList,
    refundsList,
    subscriptionList,
    gatewayCustomerList,
    invoiceList,
  ] = await Promise.all([
    orderIds.length
      ? db.select().from(order_items).where(inArray(order_items.order_id, orderIds))
      : [],
    orderIds.length ? db.select().from(payments).where(inArray(payments.order_id, orderIds)) : [],
    orderIds.length ? db.select().from(refunds).where(inArray(refunds.order_id, orderIds)) : [],
    db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.user_id, userId))
      .orderBy(subscriptions.created_at),
    db.select().from(gateway_customers).where(eq(gateway_customers.user_id, userId)),
    db.select().from(invoices).where(eq(invoices.user_id, userId)).orderBy(invoices.created_at),
  ]);

  return {
    success: true,
    data: {
      userId,
      orders: userOrders.map((order) => ({
        id: order.id,
        orderNumber: order.order_number,
        orderType: order.order_type,
        status: order.status,
        subtotal: order.subtotal,
        tax: order.tax,
        total: order.total,
        currency: order.currency,
        createdAt: order.created_at,
        paidAt: order.paid_at,
        items: orderItemsList
          .filter((i) => i.order_id === order.id)
          .map((item) => ({
            description: item.description,
            quantity: item.quantity,
            unitPrice: item.unit_price,
            totalPrice: item.total_price,
          })),
        payments: paymentsList
          .filter((p) => p.order_id === order.id)
          .map((payment) => ({
            id: payment.id,
            amount: payment.amount,
            currency: payment.currency,
            status: payment.status,
            paymentMethod: payment.payment_method,
            cardLastFour: payment.card_last_four,
            cardBrand: payment.card_brand,
            paidAt: payment.paid_at,
          })),
        refunds: refundsList
          .filter((r) => r.order_id === order.id)
          .map((refund) => ({
            id: refund.id,
            amount: refund.amount,
            reason: refund.reason,
            status: refund.status,
            createdAt: refund.created_at,
            processedAt: refund.processed_at,
          })),
      })),
      subscriptions: subscriptionList.map((sub) => ({
        id: sub.id,
        planName: sub.plan_name,
        amount: sub.amount,
        currency: sub.currency,
        interval: sub.interval,
        status: sub.status,
        currentPeriodStart: sub.current_period_start,
        currentPeriodEnd: sub.current_period_end,
        cancelAtPeriodEnd: sub.cancel_at_period_end,
        createdAt: sub.created_at,
      })),
      gatewayCustomers: gatewayCustomerList.map((gc) => ({
        id: gc.id,
        gateway: gc.payment_gateway,
        createdAt: gc.created_at,
      })),
      invoices: invoiceList.map((inv) => ({
        id: inv.id,
        invoiceNumber: inv.invoice_number,
        amount: inv.amount,
        tax: inv.tax,
        total: inv.total,
        currency: inv.currency,
        status: inv.status,
        createdAt: inv.created_at,
        paidAt: inv.paid_at,
      })),
    },
  };
}

/**
 * DELETE /internal/gdpr/user-data/:userId
 *
 * Financial records inside the seven-year window are anonymised in place (the person is cut loose,
 * amounts and dates stay); older ones are deleted outright; gateway customers are removed at the
 * gateway and live subscriptions cancelled. Since V-W14-1 the registry drives it, so the profile
 * link, card details, invoice PDF and free text are cleared too.
 */
export async function anonymizeUserPaymentData({ params }: any) {
  const userId = params.userId;
  logger.info({ userId }, 'GDPR anonymization request received');
  const subject = (await gdprService.resolveSubject(userId)) ?? emptySubject(userId);
  const report = await gdprService.erase(subject);
  const rows = (table: string) =>
    report.tables.filter((t) => t.table === table).reduce((n, t) => n + t.rows, 0);
  return {
    success: true,
    data: {
      userId,
      message:
        'Payment data anonymized. Financial records within 7-year retention period preserved per legal requirements.',
      oldOrdersDeleted: report.tables
        .filter((t) => t.table === 'orders' && t.action === 'deleted')
        .reduce((n, t) => n + t.rows, 0),
      subscriptionsCancelled: rows('subscriptions'),
      gatewayCustomersDeleted: rows('gateway_customers'),
      tables: report.tables,
      notes: report.notes ?? [],
    },
  };
}

/** POST /internal/gdpr/export (V-W14-1): the orchestrator names the subject in full. */
export async function exportGdprSubject({ body }: { body: { subject: GdprSubject } }) {
  return {
    success: true,
    data: await gdprService.export(body.subject),
    meta: { timestamp: new Date().toISOString() },
  };
}

/** POST /internal/gdpr/erase (V-W14-1). Idempotent. */
export async function eraseGdprSubject({ body }: { body: { subject: GdprSubject } }) {
  return {
    success: true,
    data: await gdprService.erase(body.subject),
    meta: { timestamp: new Date().toISOString() },
  };
}
