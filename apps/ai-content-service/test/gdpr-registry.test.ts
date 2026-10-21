import { describeRegistry } from '../../../testing/gdpr-registry-checks.js';
import { AI_CONTENT_REGISTRY } from '../src/gdpr/registry.js';

/** V-W14-1: fails when a table exists in the database that the GDPR registry does not list. */
describeRegistry('ai-content', AI_CONTENT_REGISTRY, 'AI_CONTENT_DATABASE_URL');
