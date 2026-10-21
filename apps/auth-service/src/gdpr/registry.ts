import type { GdprTable } from '@longeny/types';

/**
 * The GDPR registry of the auth database (V-W14-1). Every table is listed;
 * `test/gdpr-registry.test.ts` fails on a table that is not. See docs/37.
 *
 * Auth is keyed by the credential id only (the JWT `sub`).
 */

const CRED = { column: 'credential_id', kind: 'account' } as const;

export const AUTH_REGISTRY: GdprTable[] = [
  {
    table: 'sessions',
    class: 'erase',
    keys: [CRED],
    reason: 'Refresh sessions: device, address, user agent.',
    export: 'rows',
    exportOmit: ['refresh_token_hash'],
    exportReason: 'Token hashes are never exported.',
  },
  {
    table: 'oauth_accounts',
    class: 'erase',
    keys: [CRED],
    reason: 'Linked Google account: provider email and encrypted tokens.',
    export: 'rows',
    exportOmit: ['access_token_encrypted', 'refresh_token_encrypted'],
    exportReason: 'Tokens are credentials and are never exported.',
  },
  {
    table: 'consents',
    class: 'erase',
    keys: [CRED],
    reason: 'Account consents (terms, privacy, marketing) with the address they were given from.',
    export: 'rows',
  },
  {
    table: 'user_roles',
    class: 'erase',
    keys: [CRED],
    reason: 'Role assignments of the account.',
    export: 'rows',
  },
  {
    table: 'audit_logs',
    class: 'audit_append_only',
    keys: [CRED, { column: 'resource_owner_id', kind: 'account' }],
    scrub: {
      user_email: { literal: '[ANONYMIZED]' },
      ip_address: { literal: '[ANONYMIZED]' },
      user_agent: { literal: '[ANONYMIZED]' },
      metadata: 'empty_object',
    },
    reason:
      'Security audit trail (logins, role changes, access decisions). The row is kept as evidence; the email, address, user agent and free-form metadata are overwritten. The hash chain is unchanged.',
    export: 'rows',
    exportOmit: ['previous_hash', 'hash', 'ip_address', 'user_agent'],
    exportReason: 'Chain hashes are internal; addresses of other sessions are not exported.',
  },
  {
    table: 'credentials',
    class: 'erase',
    keys: [{ column: 'id', kind: 'account' }],
    reason:
      'The login: email, password hash, MFA secret, reset and verification tokens. Deleted last.',
    export: 'rows',
    exportOmit: ['password_hash', 'mfa_secret', 'email_verification_token', 'password_reset_token'],
    exportReason: 'Secrets and tokens are never exported.',
  },
  {
    table: 'role_permissions',
    class: 'reference',
    keys: [],
    reason: 'RBAC dictionary.',
    export: 'none',
  },
  { table: 'roles', class: 'reference', keys: [], reason: 'RBAC dictionary.', export: 'none' },
  {
    table: 'permissions',
    class: 'reference',
    keys: [],
    reason: 'RBAC dictionary.',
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
