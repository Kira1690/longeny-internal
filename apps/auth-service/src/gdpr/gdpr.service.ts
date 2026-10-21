import {
  type GdprClient,
  type GdprServiceErasure,
  type GdprSubject,
  eraseTransactional,
  exportWithRegistry,
} from '@longeny/types';
import { createLogger } from '@longeny/utils';
import { sqlClient } from '../db/index.js';
import { invalidateAllUserTokens } from '../services/token.service.js';
import { AUTH_REGISTRY } from './registry.js';

const logger = createLogger('auth:gdpr');
const client = sqlClient as unknown as GdprClient;

/** Auth knows an account only by its credential id (the JWT `sub`). */
export const subjectFor = (credentialId: string): GdprSubject => ({
  profileIds: [],
  accountIds: [credentialId],
  providerIds: [],
  emails: [],
});

/** Export and erasure of everything auth holds about a credential (V-W14-1). */
export const gdprService = {
  async export(credentialId: string) {
    return {
      service: 'auth',
      tables: await exportWithRegistry(client, AUTH_REGISTRY, subjectFor(credentialId)),
    };
  },

  /**
   * One transaction over the registry (sessions, linked accounts, consents, roles, the audit trail
   * scrubbed, the credential last). Afterwards every access token issued so far is refused
   * (`user_invalidated_before`, a Redis key that expires by itself after the 15 minute token life;
   * it is the one key deliberately left behind, docs/37).
   */
  async erase(credentialId: string): Promise<GdprServiceErasure> {
    const tables = await eraseTransactional(
      client,
      AUTH_REGISTRY,
      subjectFor(credentialId),
      `gdpr:auth:${credentialId}`,
    );
    await invalidateAllUserTokens(credentialId);
    logger.info({ tables: tables.length }, 'GDPR erasure completed (auth)');
    return { service: 'auth', tables };
  },
};
