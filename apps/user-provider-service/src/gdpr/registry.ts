import type { GdprTable } from '@longeny/types';

/**
 * The GDPR registry of the core database (user-provider-service), V-W14-1.
 *
 * EVERY table in the database is listed, in child-before-parent order (the engine deletes in this
 * order). `test/gdpr-registry.test.ts` compares this list with information_schema and fails on any
 * table that is missing, so a table added by a future migration cannot be forgotten by the export
 * or the erasure. The reasons are the documentation (docs/37 renders them).
 *
 * Reading the entries:
 *   keys        which columns tie a row to the account being exported or erased
 *               (profile = profiles.id of the account's profiles, account = users.id + credential id,
 *               provider = providers.id of the account's provider record)
 *   actorRefs   columns that name the account as the ACTING user on someone else's record; the row
 *               stays and the id now points at an anonymised users row
 *   privileged  protected by an append-only trigger: changed only through gdpr_privileged_apply()
 */

const PROFILE = { column: 'profile_id', kind: 'profile' } as const;

const RETAINED_OPAQUE =
  'Evidence that must outlive the data. Holds opaque ids, an action and a time; no name, address, token or free text.';

const CLINICAL_RETAIN =
  'Retained as a clinical record (G210, decided by the reviewer; the period is CLINICAL_RECORD_RETENTION_YEARS, default 10, Vijay to set). GDPR Art. 17(3)(b) and (c): a legal duty to keep medical records, and health care.';

export const CORE_REGISTRY: GdprTable[] = [
  // ── Verified consent ────────────────────────────────────────────────────────────────────────
  {
    table: 'consent_verification_audit',
    class: 'audit_append_only',
    keys: [PROFILE],
    actorRefs: [{ column: 'actor_user_id', kind: 'account' }],
    reason: `${RETAINED_OPAQUE} It is the proof that a person agreed or was attested for, and when. Append-only by trigger; never written by erasure.`,
    export: 'rows',
  },
  {
    table: 'consent_verification',
    class: 'erase',
    keys: [PROFILE, { column: 'recipient_email', kind: 'email' }],
    reason:
      'The request itself: the recipient address, the attestation reason and the (hashed) link tokens. Erased with the profile; the audit rows above are what remain.',
    export: 'rows',
    exportOmit: ['token_hash', 'revoke_token_hash'],
    exportReason: 'Token hashes are never exported.',
  },
  {
    table: 'caregiver_consent_audit',
    class: 'audit_append_only',
    keys: [PROFILE],
    actorRefs: [{ column: 'actor_user_id', kind: 'account' }],
    reason: `${RETAINED_OPAQUE} The proof that consent was granted and revoked lawfully (GDPR Art. 17(3)(e): establishment, exercise or defence of legal claims). Append-only by trigger; never written by erasure.`,
    export: 'rows',
  },
  {
    table: 'caregiver_consent',
    class: 'erase',
    keys: [PROFILE, { column: 'account_user_id', kind: 'account' }],
    reason: 'The consent records of the profile and of the account holder who granted them.',
    export: 'rows',
  },

  // ── Care team ───────────────────────────────────────────────────────────────────────────────
  {
    table: 'care_team_audit',
    class: 'audit_append_only',
    keys: [PROFILE],
    actorRefs: [{ column: 'actor_user_id', kind: 'account' }],
    scrub: { metadata: 'empty_object' },
    reason: `${RETAINED_OPAQUE} Who joined or left a patient's care team and when. The row stays (action, time, ids); its metadata is cleared at erasure because it can hold a clinician's free text (an outcome review note is copied into it).`,
    export: 'rows',
    exportOmit: ['actor_user_id'],
    exportReason: 'The acting clinician is a third party; the action and time are exported.',
  },
  {
    table: 'care_team_member',
    class: 'erase',
    keys: [PROFILE],
    reason: 'The patient erased: the seats on the patient’s own care team go with the profile.',
    also: [
      {
        class: 'anonymise',
        keys: [{ column: 'provider_user_id', kind: 'account' }],
        scrub: {
          status: { literal: 'removed' },
          is_lead: { literal: false },
          removed_reason: { literal: 'admin_removed' },
          removed_at: 'now',
        },
        reason:
          'The clinician erased: every live seat on someone else’s care team is ended (removed, not lead). The seat history stays for the patient’s record; the id points at an anonymised account.',
      },
    ],
    actorRefs: [
      { column: 'added_by', kind: 'account' },
      { column: 'removed_by', kind: 'account' },
    ],
    export: 'rows',
    exportOmit: ['provider_user_id', 'added_by', 'removed_by'],
    exportReason: 'Clinician identities are third-party data; role, status and dates are exported.',
  },

  // ── Care plans, tracking, notes ─────────────────────────────────────────────────────────────
  {
    table: 'clinician_note',
    class: 'retain_by_law',
    retention: 'clinical',
    keys: [PROFILE],
    privileged: true,
    scrub: { profile_id: 'pseudonym', anonymised_at: 'now' },
    actorRefs: [{ column: 'author_user_id', kind: 'account' }],
    reason: `${CLINICAL_RETAIN} The clinician’s own record of care: the text stays, the patient link (profile id) is replaced by a random token that is stored nowhere. Append-only by trigger, so changed and later deleted only through gdpr_privileged_apply(). When the AUTHOR is erased the note stays too and the author id points at an anonymised account.`,
    export: 'rows',
    exportOmit: ['author_user_id'],
    exportReason:
      'Notes are exported to the patient with author role and time; the author’s identity is redacted (third-party data).',
  },
  {
    table: 'care_plan_check_in',
    class: 'erase',
    keys: [PROFILE],
    privileged: true,
    actorRefs: [{ column: 'checked_in_by_user_id', kind: 'account' }],
    reason:
      'The daily record against the plan: the patient’s own data. Append-only by trigger, deleted only through gdpr_privileged_apply().',
    export: 'rows',
  },
  {
    table: 'check_in_reminder_log',
    class: 'erase',
    keys: [PROFILE],
    reason: 'Which days a reminder was sent for the profile.',
    export: 'rows',
  },
  {
    table: 'care_plan_task',
    class: 'erase',
    keys: [PROFILE],
    reason: 'Trackable lines of the profile’s approved plan.',
    export: 'rows',
  },
  {
    table: 'care_plan_versions',
    class: 'erase',
    keys: [],
    via: { column: 'care_plan_id', parent: 'care_plans' },
    actorRefs: [
      { column: 'created_by', kind: 'account' },
      { column: 'approved_by', kind: 'account' },
    ],
    reason: 'Every version of the profile’s plans, with their items and patient notes.',
    export: 'rows',
    exportOmit: ['created_by', 'approved_by'],
    exportReason:
      'Clinician identities are third-party data; the plan, its status and dates are exported.',
  },
  {
    table: 'care_plans',
    class: 'erase',
    keys: [PROFILE],
    actorRefs: [{ column: 'created_by', kind: 'account' }],
    reason: 'The profile’s care plans.',
    export: 'rows',
    exportOmit: ['created_by'],
    exportReason: 'Clinician identity is third-party data.',
  },
  {
    table: 'care_outcome_review',
    class: 'retain_by_law',
    retention: 'clinical',
    keys: [PROFILE],
    privileged: true,
    scrub: { profile_id: 'pseudonym', anonymised_at: 'now' },
    actorRefs: [{ column: 'reviewed_by_user_id', kind: 'account' }],
    reason: `${CLINICAL_RETAIN} The lead clinician’s signed decision about the patient (decision, note, stage, frozen review point). Patient link replaced by a random token; append-only by trigger, so changed and later deleted only through gdpr_privileged_apply().`,
    export: 'rows',
    exportOmit: ['reviewed_by_user_id'],
    exportReason: 'Clinician identity is third-party data.',
  },
  {
    table: 'reassessment_trigger',
    class: 'erase',
    keys: [PROFILE],
    privileged: true,
    actorRefs: [{ column: 'done_by_user_id', kind: 'account' }],
    reason:
      'Reassessment queue entries for the patient. Guarded by trigger; deleted only through gdpr_privileged_apply().',
    export: 'rows',
    exportOmit: ['done_by_user_id'],
    exportReason: 'Clinician identity is third-party data.',
  },
  {
    table: 'profile_red_flags',
    class: 'erase',
    keys: [PROFILE],
    privileged: true,
    actorRefs: [
      { column: 'raised_by_auth_id', kind: 'account' },
      { column: 'cleared_by_auth_id', kind: 'account' },
    ],
    reason:
      'Red flags raised for the patient and who cleared them. Guarded by trigger; deleted only through gdpr_privileged_apply().',
    export: 'rows',
    exportOmit: ['raised_by_auth_id', 'cleared_by_auth_id'],
    exportReason: 'Clinician identities are third-party data.',
  },
  {
    table: 'profile_domain_goal',
    class: 'erase',
    keys: [PROFILE],
    privileged: true,
    actorRefs: [{ column: 'set_by_user_id', kind: 'account' }],
    reason:
      'Health map goals per domain. Append-only by trigger; deleted only through gdpr_privileged_apply().',
    export: 'rows',
    exportOmit: ['set_by_user_id'],
    exportReason: 'Clinician identity is third-party data.',
  },

  // ── RRO state and domain data ───────────────────────────────────────────────────────────────
  {
    table: 'rro_domain_transition',
    class: 'erase',
    keys: [PROFILE],
    reason: 'Domain status history of the profile.',
    export: 'rows',
  },
  {
    table: 'rro_domain_state',
    class: 'erase',
    keys: [PROFILE],
    reason: 'Domain scores and statuses of the profile (health map data).',
    export: 'rows',
  },
  {
    table: 'rro_transition',
    class: 'erase',
    keys: [PROFILE],
    reason: 'Stage change history of the profile, with the clinician’s reason text.',
    export: 'rows',
  },
  {
    table: 'rro_state',
    class: 'erase',
    keys: [PROFILE],
    reason: 'Current stage, goal and the classifier’s suggestion for the profile.',
    export: 'rows',
  },
  {
    table: 'profile_outcome',
    class: 'erase',
    keys: [PROFILE],
    reason: 'Stored per-period outcomes of the profile.',
    export: 'rows',
  },
  {
    table: 'adherence',
    class: 'erase',
    keys: [PROFILE],
    reason: 'Stored adherence per plan line.',
    export: 'rows',
  },
  {
    table: 'check_ins',
    class: 'erase',
    keys: [PROFILE],
    actorRefs: [
      { column: 'submitted_by_auth_id', kind: 'account' },
      { column: 'reviewed_by', kind: 'account' },
    ],
    reason: 'Weekly check-ins submitted for the profile.',
    export: 'rows',
    exportOmit: ['reviewed_by'],
    exportReason: 'The reviewing clinician is third-party data.',
  },
  {
    table: 'notification_log',
    class: 'erase',
    keys: [PROFILE],
    reason:
      'Every message sent about the profile (subject and body are content). The lead alert for a red flag is stored here against the PATIENT’S profile, so it is erased with the patient.',
    export: 'rows',
  },
  {
    table: 'notification_targets',
    class: 'erase',
    keys: [PROFILE],
    reason: 'Where messages for the profile go (encrypted destination).',
    export: 'rows',
    exportOmit: ['destination_hash'],
    exportReason:
      'The lookup hash is an implementation detail; the destination is decrypted for the subject.',
  },

  // ── Health data written by the account holder (profile- or account-keyed) ───────────────────
  {
    table: 'habit_checkins',
    class: 'erase',
    keys: [PROFILE, { column: 'user_id', kind: 'account' }],
    reason:
      'Habit check-ins (user_id is the account id in one writer and the credential id in another, hence both).',
    export: 'rows',
  },
  {
    table: 'habits',
    class: 'erase',
    keys: [PROFILE, { column: 'user_id', kind: 'account' }],
    reason: 'Habits the account or a profile tracks (names, targets, streaks).',
    export: 'rows',
  },
  {
    table: 'goals',
    class: 'erase',
    keys: [PROFILE, { column: 'user_id', kind: 'account' }],
    reason: 'Personal goals set by or for a profile (title, target, progress).',
    export: 'rows',
  },
  {
    table: 'progress_entries',
    class: 'erase',
    keys: [PROFILE, { column: 'user_id', kind: 'account' }],
    reason: 'Health metrics recorded for a profile (weight, sleep, steps and so on).',
    export: 'rows',
  },
  {
    table: 'health_profiles',
    class: 'erase',
    keys: [PROFILE, { column: 'user_id', kind: 'account' }],
    reason: 'Health profile (encrypted allergies, conditions, medications, emergency contact).',
    export: 'rows',
  },
  {
    table: 'onboarding_state',
    class: 'erase',
    keys: [PROFILE, { column: 'user_id', kind: 'account' }],
    reason: 'Onboarding answers.',
    export: 'rows',
  },

  // ── Account data ────────────────────────────────────────────────────────────────────────────
  {
    table: 'user_profiles',
    class: 'erase',
    keys: [{ column: 'user_id', kind: 'account' }],
    reason: 'Account-level profile (bio, encrypted address, goals).',
    export: 'rows',
  },
  {
    table: 'user_preferences',
    class: 'erase',
    keys: [{ column: 'user_id', kind: 'account' }],
    reason: 'Notification and display preferences.',
    export: 'rows',
  },
  {
    table: 'achievements',
    class: 'erase',
    keys: [{ column: 'user_id', kind: 'account' }],
    reason: 'Achievements earned.',
    export: 'rows',
  },
  {
    table: 'saved_items',
    class: 'erase',
    keys: [{ column: 'user_id', kind: 'account' }],
    reason: 'Saved marketplace items.',
    export: 'rows',
  },
  {
    table: 'search_history',
    class: 'erase',
    keys: [{ column: 'user_id', kind: 'account' }],
    reason: 'What the account searched for in the marketplace.',
    export: 'rows',
  },
  {
    table: 'reminders',
    class: 'erase',
    keys: [{ column: 'user_id', kind: 'account' }],
    reason: 'Reminders the account set for itself (text and time).',
    export: 'rows',
  },
  {
    table: 'engagement_scores',
    class: 'erase',
    keys: [{ column: 'user_id', kind: 'account' }],
    reason: 'Engagement score derived from the account’s activity.',
    export: 'rows',
  },
  {
    table: 'review_helpful_votes',
    class: 'erase',
    keys: [{ column: 'user_id', kind: 'account' }],
    reason: 'Votes cast on reviews.',
    export: 'rows',
  },
  {
    table: 'review_responses',
    class: 'erase',
    keys: [],
    via: { column: 'review_id', parent: 'reviews' },
    also: [
      {
        class: 'erase',
        keys: [{ column: 'provider_id', kind: 'provider' }],
        reason: 'The provider erased: the responses the provider wrote.',
      },
    ],
    reason: 'Responses to the account’s own reviews go with the reviews.',
    export: 'rows',
  },
  {
    table: 'reviews',
    class: 'erase',
    keys: [{ column: 'user_id', kind: 'account' }],
    reason:
      'Reviews written by the account. Erased (not anonymised): a unique index on (user, target) makes a tombstone user collide. A provider’s stored rating average is not recomputed (G206).',
    export: 'rows',
  },
  {
    table: 'data_export_requests',
    class: 'erase',
    keys: [{ column: 'user_id', kind: 'account' }],
    reason:
      'Export requests; the exported file in the exports bucket is deleted by the orchestrator.',
    export: 'rows',
    exportOmit: ['file_url', 'file_key'],
    exportReason: 'Storage locations are internal.',
  },

  // ── Provider side (a clinician or business erased) ──────────────────────────────────────────
  {
    table: 'availability_overrides',
    class: 'erase',
    keys: [{ column: 'provider_id', kind: 'provider' }],
    reason: 'Provider calendar overrides.',
    export: 'rows',
  },
  {
    table: 'availability_rules',
    class: 'erase',
    keys: [{ column: 'provider_id', kind: 'provider' }],
    reason: 'Provider weekly availability.',
    export: 'rows',
  },
  {
    table: 'programs',
    class: 'erase',
    keys: [{ column: 'provider_id', kind: 'provider' }],
    reason: 'Programs the provider published.',
    export: 'rows',
  },
  {
    table: 'products',
    class: 'erase',
    keys: [{ column: 'provider_id', kind: 'provider' }],
    reason: 'Products the provider published.',
    export: 'rows',
  },
  {
    table: 'search_index',
    class: 'erase',
    keys: [
      { column: 'provider_id', kind: 'provider' },
      { column: 'entity_id', kind: 'provider' },
    ],
    reason: 'Marketplace search entries of the provider and of its programs.',
    export: 'rows',
  },
  {
    table: 'provider_onboarding',
    class: 'erase',
    keys: [{ column: 'provider_id', kind: 'provider' }],
    reason:
      'Onboarding form: identity, credentials, licence, banking. The most sensitive provider data; erased.',
    export: 'rows',
  },
  {
    table: 'provider_verification',
    class: 'erase',
    keys: [{ column: 'provider_id', kind: 'provider' }],
    reason: 'Verification documents of the provider.',
    export: 'rows',
  },
  {
    table: 'provider_admin_checks',
    class: 'erase',
    keys: [{ column: 'provider_id', kind: 'provider' }],
    actorRefs: [{ column: 'checked_by', kind: 'account' }],
    reason: 'The admin checklist for the provider’s onboarding.',
    export: 'rows',
  },
  {
    table: 'providers',
    class: 'anonymise',
    keys: [{ column: 'user_id', kind: 'account' }],
    scrub: {
      business_name: 'erased_text',
      display_name: 'erased_text',
      bio: 'null',
      specialties: 'empty_array',
      credentials: 'empty_object',
      location: 'null',
      website_url: 'null',
      social_links: 'empty_object',
      cancellation_policy: 'null',
      status: { literal: 'deactivated' },
    },
    reason:
      'The provider row is anonymised, not deleted: bookings, payouts, reviews of the provider and other patients’ care teams reference its id. Name, bio, credentials, location and links are overwritten; the listing is deactivated.',
    export: 'rows',
  },

  // ── Moderation and admin records ────────────────────────────────────────────────────────────
  {
    table: 'content_flags',
    class: 'retain_by_law',
    keys: [{ column: 'reported_by', kind: 'account' }],
    scrub: { reported_by: 'nil_uuid' },
    actorRefs: [{ column: 'resolved_by', kind: 'account' }],
    reason: 'Trust and safety record of a report about content. Kept; the reporter is cut loose.',
    export: 'rows',
  },
  {
    table: 'moderation_queue',
    class: 'retain_by_law',
    keys: [{ column: 'reported_by', kind: 'account' }],
    scrub: { reported_by: 'null' },
    actorRefs: [
      { column: 'assigned_to', kind: 'account' },
      { column: 'reviewed_by', kind: 'account' },
    ],
    reason: 'Trust and safety record of a moderation decision. Kept; the reporter is cut loose.',
    export: 'rows',
  },
  {
    table: 'admin_actions',
    class: 'retain_by_law',
    keys: [{ column: 'target_id', kind: 'account' }],
    actorRefs: [{ column: 'admin_id', kind: 'account' }],
    reason:
      'Administrative audit: who did what to which record. Kept as evidence (opaque ids, an action, a reason set by an admin); the erasure itself is recorded here.',
    export: 'count',
    exportReason: 'Administrative audit entries about the account are counted, not listed.',
  },
  {
    table: 'featured_listings',
    class: 'reference',
    keys: [],
    actorRefs: [{ column: 'created_by', kind: 'account' }],
    reason: 'Editorial placements; the creator is a staff account.',
    export: 'none',
  },
  {
    table: 'data_breach_register',
    class: 'reference',
    keys: [],
    actorRefs: [{ column: 'reported_by', kind: 'account' }],
    reason:
      'The company’s breach register (regulatory record); counts of affected users, no personal data of a subject.',
    export: 'none',
  },
  {
    table: 'platform_settings',
    class: 'reference',
    keys: [],
    actorRefs: [{ column: 'updated_by', kind: 'account' }],
    reason: 'Platform configuration.',
    export: 'none',
  },
  {
    table: 'analytics_snapshots',
    class: 'reference',
    keys: [],
    reason: 'Aggregated metrics; no personal data.',
    export: 'none',
  },
  {
    table: 'categories',
    class: 'reference',
    keys: [],
    reason: 'Marketplace dictionary.',
    export: 'none',
  },
  {
    table: 'provider_categories',
    class: 'reference',
    keys: [],
    reason: 'Marketplace dictionary.',
    export: 'none',
  },
  {
    table: 'specialties',
    class: 'reference',
    keys: [],
    reason: 'Marketplace dictionary.',
    export: 'none',
  },
  {
    table: 'processed_events',
    class: 'reference',
    keys: [],
    reason: 'Event ids already handled; no personal data.',
    export: 'none',
  },
  {
    table: 'gdpr_privileged_target',
    class: 'reference',
    keys: [],
    reason: 'Allow-list of the privileged erasure function (migration data).',
    export: 'none',
  },

  // ── Access log: evidence that outlives the data ─────────────────────────────────────────────
  {
    table: 'phi_access_log',
    class: 'audit_append_only',
    keys: [PROFILE, { column: 'actor_id', kind: 'account', type: 'text' }],
    privileged: true,
    scrub: { ip: 'null', user_agent: 'null' },
    reason:
      'HIPAA 164.312(b) audit controls and the patient’s right to know who read the record: the row (who, what, when, outcome) is kept for the retention period. Network identifiers (IP address, user agent) are personal data and are blanked at erasure through gdpr_privileged_apply().',
    export: 'rows',
    exportOmit: ['ip', 'user_agent'],
    exportReason: 'Network identifiers of other people are not exported.',
  },

  // ── The erasure's own bookkeeping ───────────────────────────────────────────────────────────
  {
    table: 'gdpr_erasure_certificate',
    class: 'audit_append_only',
    keys: [],
    orchestrated: true,
    reason:
      'The certificate: SHA-256 of the user id, table names and counts. No personal data by construction; append-only by trigger.',
    export: 'none',
    exportReason:
      'The certificate holds a hash and counts only; nothing in it describes the person.',
  },
  {
    table: 'gdpr_erasure_requests',
    class: 'retain_by_law',
    keys: [{ column: 'user_id', kind: 'account' }],
    orchestrated: true,
    reason:
      'Proof the request was received and when it ran. The orchestrator marks it completed and replaces user_id with the nil uuid; the certificate holds the rest.',
    export: 'rows',
  },

  // ── Last: profiles and the account row everything above hangs from ──────────────────────────
  {
    table: 'profiles',
    class: 'erase',
    keys: [
      { column: 'id', kind: 'profile' },
      { column: 'account_user_id', kind: 'account' },
    ],
    reason:
      'Every profile of the account, including inactive ones: name, email, phone, date of birth, notes.',
    export: 'rows',
    exportOmit: ['phone_hash'],
    exportReason:
      'The lookup hash is an implementation detail; phone and date of birth are decrypted for the subject.',
  },
  {
    table: 'users',
    class: 'anonymise',
    keys: [{ column: 'id', kind: 'account' }],
    scrub: {
      email: 'erased_email',
      first_name: { literal: 'Deleted' },
      last_name: { literal: 'User' },
      phone_encrypted: 'null',
      phone_hash: 'null',
      avatar_url: 'null',
      date_of_birth_encrypted: 'null',
      gender: 'null',
      status: { literal: 'deactivated' },
      auth_id: 'random_uuid',
    },
    reason:
      'Anonymised, never deleted: bookings, payments and other clinicians’ records reference users.id and have their own retention duties. The login link (auth_id) is replaced by a random id, so nothing can reach the credential or sign in as this row again.',
    export: 'rows',
    exportOmit: ['phone_hash'],
    exportReason:
      'Phone and date of birth are decrypted for the subject; the lookup hash is not exported.',
  },
];
