import type { GdprTable } from '@longeny/types';

/**
 * The GDPR registry of the ai-content database (V-W14-1). Every table is listed, children first;
 * `test/gdpr-registry.test.ts` fails when a table exists in the database that is not listed here.
 * See apps/user-provider-service/src/gdpr/registry.ts for how to read an entry and docs/37 for the
 * decisions.
 *
 * ai-content keeps profile ids with no join to `profiles`, and user ids in BOTH shapes (users.id and
 * the credential id), which is why account keys match either.
 */

const PROFILE = { column: 'profile_id', kind: 'profile' } as const;
const ACCOUNT = (column: string) => ({ column, kind: 'account' }) as const;

export const AI_CONTENT_REGISTRY: GdprTable[] = [
  // ── Reports: files, pages, readings, sections ───────────────────────────────────────────────
  {
    table: 'biomarker_readings',
    class: 'erase',
    keys: [PROFILE],
    actorRefs: [ACCOUNT('created_by_auth_id'), ACCOUNT('reviewed_by_auth_id')],
    reason:
      'Every reading extracted from the profile’s reports, confirmed or not, with the printed source snippet.',
    export: 'rows',
    exportOmit: ['created_by_auth_id', 'reviewed_by_auth_id'],
    exportReason: 'Staff identities are third-party data.',
  },
  {
    table: 'report_pages',
    class: 'erase',
    keys: [PROFILE],
    reason: 'The text and tables read from each page of a report (OCR output).',
    export: 'rows',
  },
  {
    table: 'report_sections',
    class: 'erase',
    keys: [PROFILE],
    reason: 'Written sections generated from a report.',
    export: 'rows',
  },
  {
    table: 'document_versions',
    class: 'erase',
    keys: [],
    via: { column: 'document_id', parent: 'documents' },
    actorRefs: [ACCOUNT('created_by')],
    reason: 'Earlier versions of a stored file; the objects are deleted from storage first.',
    export: 'rows',
    exportOmit: ['file_key'],
    exportReason: 'Storage keys are internal.',
  },
  {
    table: 'document_access',
    class: 'erase',
    keys: [],
    via: { column: 'document_id', parent: 'documents' },
    reason: 'Who a document was shared with.',
    export: 'rows',
  },
  {
    table: 'document_access_log',
    class: 'erase',
    keys: [ACCOUNT('accessed_by')],
    via: { column: 'document_id', parent: 'documents' },
    reason: 'Reads of a document, including the reader’s address and user agent.',
    export: 'rows',
    exportOmit: ['ip_address', 'user_agent'],
    exportReason: 'Network identifiers of readers are not exported.',
  },
  {
    table: 'documents',
    class: 'erase',
    keys: [PROFILE, ACCOUNT('owner_id')],
    reason:
      'Uploaded reports and vault documents. The file in storage (and its thumbnail and versions) is deleted BEFORE the row, so a failed storage call aborts the erasure and it can be retried.',
    export: 'rows',
    exportOmit: ['file_key', 'thumbnail_key', 'encryption_key_id', 'checksum'],
    exportReason:
      'Storage keys and encryption key ids are internal; the file name, type, size and dates are exported.',
  },

  // ── Intake, classification, narratives, drafts ──────────────────────────────────────────────
  {
    table: 'rro_classifications',
    class: 'erase',
    keys: [PROFILE],
    reason: 'Classifier runs for the profile: state, domain scores, rationale.',
    export: 'rows',
  },
  {
    table: 'rro_summaries',
    class: 'erase',
    keys: [PROFILE],
    reason: 'RRO summaries generated for the profile.',
    export: 'rows',
  },
  {
    table: 'intake_submissions',
    class: 'erase',
    keys: [PROFILE],
    actorRefs: [ACCOUNT('submitted_by_auth_id')],
    reason: 'Intake answers: symptoms, goals, conditions, medications.',
    export: 'rows',
  },
  {
    table: 'onboarding_sessions',
    class: 'erase',
    keys: [PROFILE, ACCOUNT('auth_id')],
    reason: 'Links an onboarding chat session to the account and profile.',
    export: 'rows',
  },
  {
    table: 'outcome_narratives_log',
    class: 'erase',
    keys: [PROFILE],
    privileged: true,
    actorRefs: [ACCOUNT('requested_by_auth_id')],
    reason:
      'The outcome-review narrative as the care team read it. Append-only by trigger; deleted only through gdpr_privileged_apply().',
    export: 'rows',
    exportOmit: ['requested_by_auth_id'],
    exportReason:
      'Clinician identity is third-party data. Audience: care team; included for the patient with this note.',
  },
  {
    table: 'care_plan_drafts_log',
    class: 'erase',
    keys: [PROFILE],
    privileged: true,
    actorRefs: [ACCOUNT('requested_by_auth_id')],
    reason:
      'Record of each care plan draft generation. Append-only by trigger; deleted only through gdpr_privileged_apply().',
    export: 'rows',
    exportOmit: ['requested_by_auth_id'],
    exportReason: 'Clinician identity is third-party data.',
  },
  {
    table: 'plan_versions',
    class: 'erase',
    keys: [],
    via: { column: 'care_plan_id', parent: 'care_plans' },
    actorRefs: [ACCOUNT('created_by')],
    reason: 'Versions of the older plan table.',
    export: 'rows',
    exportOmit: ['created_by'],
    exportReason: 'Clinician identity is third-party data.',
  },
  {
    table: 'care_plans',
    class: 'erase',
    keys: [PROFILE],
    actorRefs: [ACCOUNT('created_by'), ACCOUNT('approved_by')],
    reason: 'The older plan table (pillars).',
    export: 'rows',
    exportOmit: ['created_by', 'approved_by'],
    exportReason: 'Clinician identities are third-party data.',
  },

  // ── Metering ────────────────────────────────────────────────────────────────────────────────
  {
    table: 'ai_usage',
    class: 'anonymise',
    keys: [PROFILE],
    actorRefs: [ACCOUNT('actor_auth_id')],
    scrub: { profile_id: 'nil_uuid', document_id: 'null', actor_auth_id: 'null' },
    reason:
      'Cost and token metering. Kept for the books without the person: the profile, the document and the caller are cut loose, tokens, pages and cost stay.',
    export: 'count',
    exportReason: 'Usage rows are exported as counts (they describe the service, not the person).',
  },
  {
    table: 'ai_usage_log',
    class: 'anonymise',
    keys: [ACCOUNT('user_id')],
    scrub: { user_id: 'nil_uuid' },
    reason: 'Older token metering. Kept without the person.',
    export: 'count',
    exportReason: 'Usage rows are exported as counts.',
  },
  {
    table: 'ai_requests',
    class: 'erase',
    keys: [ACCOUNT('user_id')],
    reason: 'Older generation requests of the account.',
    export: 'rows',
  },
  {
    table: 'safety_logs',
    class: 'erase',
    keys: [ACCOUNT('user_id')],
    reason: 'Older safety filter outcomes for the account’s requests.',
    export: 'rows',
  },
  {
    table: 'generated_documents',
    class: 'erase',
    keys: [ACCOUNT('user_id')],
    actorRefs: [ACCOUNT('reviewed_by')],
    reason: 'Older AI generated documents addressed to the account.',
    export: 'rows',
    exportOmit: ['raw_ai_response', 's3_file_key', 'reviewed_by'],
    exportReason: 'The raw model reply and storage key are internal.',
  },
  {
    table: 'recommendation_cache',
    class: 'erase',
    keys: [ACCOUNT('user_id')],
    reason: 'Cached recommendations for the account.',
    export: 'rows',
  },
  {
    table: 'embeddings',
    class: 'erase',
    keys: [{ column: 'entity_id', kind: 'any' }],
    reason: 'Vector embeddings of the account’s profile text, or of the provider’s listings.',
    export: 'count',
    exportReason: 'Vectors are derived data, exported as a count.',
  },

  // ── Evidence ────────────────────────────────────────────────────────────────────────────────
  {
    table: 'phi_access_log',
    class: 'audit_append_only',
    keys: [PROFILE, { column: 'actor_id', kind: 'account', type: 'text' }],
    privileged: true,
    scrub: { ip: 'null', user_agent: 'null' },
    reason:
      'HIPAA 164.312(b) audit controls and the patient’s right to know who read the record: the row is kept; the IP address and user agent are blanked at erasure through gdpr_privileged_apply().',
    export: 'rows',
    exportOmit: ['ip', 'user_agent'],
    exportReason: 'Network identifiers of other people are not exported.',
  },

  // ── Reference data and housekeeping ─────────────────────────────────────────────────────────
  {
    table: 'biomarker_reference',
    class: 'reference',
    keys: [],
    reason: 'Reference ranges imported from the client’s workbook.',
    export: 'none',
  },
  {
    table: 'marker_domain',
    class: 'reference',
    keys: [],
    reason: 'Marker to domain mapping.',
    export: 'none',
  },
  {
    table: 'rro_domain_config',
    class: 'reference',
    keys: [],
    reason: 'Versioned domain configuration.',
    export: 'none',
  },
  {
    table: 'prompt_templates',
    class: 'reference',
    keys: [],
    actorRefs: [ACCOUNT('created_by')],
    reason: 'Prompt templates.',
    export: 'none',
  },
  {
    table: 'document_tags',
    class: 'reference',
    keys: [],
    actorRefs: [ACCOUNT('created_by')],
    reason: 'Dictionary of document tags (shared labels, not per person).',
    export: 'none',
  },
  {
    table: 'processed_events',
    class: 'reference',
    keys: [],
    reason: 'Event ids already handled.',
    export: 'none',
  },
  {
    table: 'gdpr_privileged_target',
    class: 'reference',
    keys: [],
    reason: 'Allow-list of the privileged erasure function (migration data).',
    export: 'none',
  },
];
