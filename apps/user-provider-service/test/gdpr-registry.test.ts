import { describeRegistry } from '../../../testing/gdpr-registry-checks.js';
import { CORE_REGISTRY } from '../src/gdpr/registry.js';

/** V-W14-1: fails when a table exists in the database that the GDPR registry does not list. */
describeRegistry('user-provider', CORE_REGISTRY, 'CORE_DATABASE_URL');
