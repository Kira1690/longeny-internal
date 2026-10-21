import type { GdprTable } from '@longeny/types';

/**
 * The GDPR registry of the payment database (V-W14-1). Every table is listed;
 * `test/gdpr-registry.test.ts` fails on a table that is not. See docs/37.
 *
 * Financial records are RETAINED (tax and accounting rules, up to seven years): amounts, dates,
 * currencies and statuses stay; the link to the person is cut. Records older than seven years are
 * deleted outright by the erase handler (`retention.ts`), as the earlier implementation did.
 */

const USER = { column: 'user_id', kind: 'account' } as const;
const PROFILE = { column: 'profile_id', kind: 'profile' } as const;

export const PAYMENT_REGISTRY: GdprTable[] = [
  {
    table: 'refunds',
    class: 'retain_by_law',
    retention: 'financial',
    keys: [],
    via: { column: 'order_id', parent: 'orders' },
    scrub: { reason: 'erased_text', rejection_reason: 'null' },
    actorRefs: [
      { column: 'requested_by', kind: 'account' },
      { column: 'approved_by', kind: 'account' },
    ],
    reason:
      'Financial record of a refund: amount, status and dates stay; the free-text reasons are cleared.',
    export: 'rows',
  },
  {
    table: 'payments',
    class: 'retain_by_law',
    retention: 'financial',
    keys: [],
    via: { column: 'order_id', parent: 'orders' },
    scrub: {
      card_last_four: 'null',
      card_brand: 'null',
      receipt_url: 'null',
      failure_message: 'null',
    },
    reason:
      'Financial record of a charge: amount, currency, status and dates stay; the card details and receipt link are cleared.',
    export: 'rows',
  },
  {
    table: 'invoices',
    class: 'retain_by_law',
    retention: 'financial',
    keys: [USER],
    scrub: { user_id: 'nil_uuid', pdf_url: 'null' },
    reason:
      'Tax invoices must be kept. Amounts, numbers and dates stay; the customer link and the rendered PDF (which names the person) are removed.',
    export: 'rows',
  },
  {
    table: 'order_items',
    class: 'retain_by_law',
    retention: 'financial',
    keys: [],
    via: { column: 'order_id', parent: 'orders' },
    scrub: { description: 'erased_text' },
    reason:
      'Line items of a retained order: entity, quantity and price stay for the books; the free-text description is cleared (the client wrote it and it can name the person or the condition).',
    export: 'rows',
  },
  {
    table: 'orders',
    class: 'retain_by_law',
    retention: 'financial',
    keys: [USER, PROFILE],
    scrub: { user_id: 'nil_uuid', profile_id: 'nil_uuid', notes: 'null', metadata: 'null' },
    reason:
      'Orders are accounting records. Totals, tax, fees, currency, status and dates stay; user and profile are replaced by the nil uuid and free text is cleared.',
    export: 'rows',
  },
  {
    table: 'subscriptions',
    class: 'retain_by_law',
    retention: 'financial',
    keys: [USER],
    scrub: {
      user_id: 'nil_uuid',
      status: { literal: 'cancelled' },
      cancellation_reason: { literal: 'GDPR data erasure' },
    },
    reason:
      'Billing history of the plan. Cancelled at the gateway by the erase handler; the customer link is cut.',
    export: 'rows',
  },
  {
    table: 'gateway_customers',
    class: 'erase',
    keys: [USER],
    reason:
      'The gateway customer record (email, default payment method). Deleted at the gateway by the erase handler, then here.',
    export: 'rows',
    exportOmit: ['email_encrypted', 'default_payment_method_id'],
    exportReason: 'Gateway references are internal.',
  },
  {
    table: 'payouts',
    class: 'retain_by_law',
    retention: 'financial',
    keys: [{ column: 'provider_id', kind: 'provider' }],
    reason:
      'Payouts to providers are financial records kept for the retention period; they hold a provider id, amounts and dates only.',
    export: 'rows',
  },
  {
    table: 'gateway_webhook_events',
    class: 'retain_by_law',
    keys: [],
    unkeyed: 'G207: the event id and payload carry gateway ids, not the account id',
    reason:
      'The gateway’s event ledger (idempotency and reconciliation). Payloads are the gateway’s data and can name a gateway customer; they are not keyed to the account here (G207).',
    export: 'none',
    exportReason: 'Not keyed to the account (G207): the gateway holds the payload.',
  },
  {
    table: 'processed_events',
    class: 'reference',
    keys: [],
    reason: 'Event ids already handled.',
    export: 'none',
  },
];
