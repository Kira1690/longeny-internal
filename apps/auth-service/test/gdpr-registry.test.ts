import { describeRegistry } from '../../../testing/gdpr-registry-checks.js';
import { AUTH_REGISTRY } from '../src/gdpr/registry.js';

/** V-W14-1: fails when a table exists in the database that the GDPR registry does not list. */
describeRegistry('auth', AUTH_REGISTRY, 'AUTH_DATABASE_URL');
