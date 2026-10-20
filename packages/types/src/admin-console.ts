/**
 * Admin console (V-W13-3): constants shared by the console read endpoints, their validators and the
 * tests. The read models live in user-provider-service and are documented in docs/31.
 */

/** Provider states a console queue can be filtered by (the `provider_status` enum). */
export const CONSOLE_PROVIDER_STATES = [
  'pending',
  'verified',
  'suspended',
  'rejected',
  'deactivated',
] as const;
export type ConsoleProviderState = (typeof CONSOLE_PROVIDER_STATES)[number];

/** Notification channels the failure card is broken down by. */
export const CONSOLE_NOTIFICATION_CHANNELS = ['sms', 'email', 'calendar'] as const;

/** Kinds of audit entry the console audit read can return. */
export const CONSOLE_AUDIT_TYPES = ['admin_action', 'access_denied', 'admin_read'] as const;
export type ConsoleAuditType = (typeof CONSOLE_AUDIT_TYPES)[number];

export const CONSOLE_PROVIDERS_DEFAULT_LIMIT = 20;
export const CONSOLE_PROVIDERS_MAX_LIMIT = 100;
export const CONSOLE_AUDIT_DEFAULT_LIMIT = 50;
export const CONSOLE_AUDIT_MAX_LIMIT = 200;

/** The window of the "recent" cards (notification failures, sensitive events). */
export const CONSOLE_RECENT_DAYS = 7;
