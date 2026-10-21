import type { GdprTable } from '@longeny/types';

/**
 * The GDPR registry of the booking database (V-W14-1). Every table is listed;
 * `test/gdpr-registry.test.ts` fails on a table that is not. See docs/37.
 *
 * Booking keeps `user_id` (users.id or the credential id, depending on the writer) and, since
 * Week 7, `profile_id`. A booking is the provider's record of an appointment as well as the
 * patient's, so it is anonymised rather than deleted.
 */

const PROFILE = { column: 'profile_id', kind: 'profile' } as const;
const USER = { column: 'user_id', kind: 'account' } as const;

export const BOOKING_REGISTRY: GdprTable[] = [
  {
    table: 'booking_reminders',
    class: 'erase',
    keys: [USER],
    reason: 'Reminder messages for the account.',
    export: 'rows',
  },
  {
    table: 'scheduled_notifications',
    class: 'erase',
    keys: [USER],
    reason: 'Queued notifications for the account (template data may name the patient).',
    export: 'rows',
  },
  {
    table: 'notifications',
    class: 'erase',
    keys: [USER],
    reason: 'Delivered notifications: title, body and data.',
    export: 'rows',
  },
  {
    table: 'notification_preferences',
    class: 'erase',
    keys: [USER],
    reason: 'Channel preferences.',
    export: 'rows',
  },
  {
    table: 'push_tokens',
    class: 'erase',
    keys: [USER],
    reason: 'Device push tokens.',
    export: 'rows',
    exportOmit: ['token'],
    exportReason: 'Device tokens are credentials and are never exported.',
  },
  { table: 'waitlist', class: 'erase', keys: [USER], reason: 'Waitlist entries.', export: 'rows' },
  {
    table: 'recurring_bookings',
    class: 'erase',
    keys: [USER],
    reason: 'Recurring booking rules.',
    export: 'rows',
  },
  {
    table: 'calendar_sync',
    class: 'erase',
    keys: [{ column: 'provider_id', kind: 'provider' }],
    reason:
      'The provider’s Google calendar link: encrypted access and refresh tokens. Erased with the provider.',
    export: 'rows',
    exportOmit: ['google_access_token_encrypted', 'google_refresh_token_encrypted', 'sync_token'],
    exportReason: 'Tokens are credentials and are never exported.',
  },
  {
    table: 'bookings',
    class: 'anonymise',
    keys: [USER, PROFILE],
    scrub: {
      user_id: 'nil_uuid',
      profile_id: 'nil_uuid',
      title: 'erased_text',
      notes: 'null',
      provider_notes: 'null',
      meeting_link: 'null',
      cancellation_reason: 'null',
      google_event_id: 'null',
    },
    reason:
      'The appointment is also the provider’s record and is referenced by payments, so it is kept with the patient cut loose: user and profile replaced by the nil uuid; title, patient notes, provider notes (clinical text about the patient), meeting link and calendar event id cleared. Time, duration, status and price stay.',
    export: 'rows',
  },
  {
    table: 'notification_templates',
    class: 'reference',
    keys: [],
    reason: 'Message templates.',
    export: 'none',
  },
  {
    table: 'processed_events',
    class: 'reference',
    keys: [],
    reason: 'Event ids already handled.',
    export: 'none',
  },
];
