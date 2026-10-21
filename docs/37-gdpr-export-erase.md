# GDPR export and erasure (V-W14-1)

Frontend and operator reference. Covers the GDPR Art. 15 / 20 export, the Art. 17 erasure, the DPDP equivalents, the registry that decides what happens to every table, the erasure certificate, and the operator runbook. Companion to `docs/32-verified-consent.md` (the consent tables are part of this).

Sources: CARRY-FORWARD A2 and A4, framework section 12 step 1 ("Sign up & consent"), diagram sections "1 Sign up & consent" and "Shared infrastructure".

## 1. What this is

One account is spread over five databases (user-provider, ai-content, booking, payment, auth), S3 and Redis. Until now only the Week 4 tables could be exported or erased, the downstream services answered a different id than they were called with, and nothing ever executed a request after its grace period. Now:

- **Each service has a registry** (`src/gdpr/registry.ts`): every table, with a class and a reason. The export, the erasure and the completeness test are all driven by it, so there is one place that says what happens to a table.
- **user-provider orchestrates.** It knows the account, its profiles (every status), its provider record and its addresses, so it hands that "subject" to ai-content, booking and payment, addresses auth by credential id, and does its own tables last.
- **A table that is not in a registry fails the build.** `apps/<service>/test/gdpr-registry.test.ts` reads `information_schema` of the real database and fails for any table not listed (and for any entry whose table or column does not exist).

## 2. Endpoints

All answers use the usual envelope. "Through the gateway" is under `/api/v1`.

| Route | Who | |
|---|---|---|
| `POST /users/me/data-export/complete` | the account holder (bearer) | the complete export, inline |
| `DELETE /users/me/gdpr-erase` | the account holder | asks for erasure; 30 day grace period (existing, unchanged) |
| `GET /users/me/gdpr-erase`, `POST /users/me/gdpr-erase/cancel` | the account holder | status; call it off during the grace period (existing, unchanged) |
| `POST /users/{id}/gdpr-erase` | admin | schedule an erasure, or run it now |
| `POST /internal/gdpr/erasure-scan` | operator job (HMAC) | executes every request whose grace period has ended |
| `GET /internal/gdpr/subject/{userId}` | services (HMAC) | the account's ids (profiles, account, provider, addresses) |
| `GET /internal/gdpr/accounts/{userId}/export`, `POST /internal/gdpr/accounts/{userId}/erase` | services (HMAC) | the same export / an immediate erase, by user id |
| `POST /internal/gdpr/export`, `POST /internal/gdpr/erase` | user-provider to ai-content, booking, payment (HMAC) | their part, for a subject sent in the body |

The older single-id routes (`GET/DELETE /internal/gdpr/user-data/{userId}`, and `{credentialId}` in auth) still exist with the same answers; their responses only gained fields.

### 2.1 `POST /users/me/data-export/complete`

Bearer token, no body. Budget: the `users.sensitive` budget (5 a minute per account). `404` when the token has no user row yet, `401` without a token or with a revoked one, `429` over the budget. If any service cannot answer, the call fails (5xx) and exports nothing: an export that silently leaves a service out would be worse than none.

```json
{
  "success": true,
  "data": {
    "exported_at": "2026-10-21T06:00:00.000Z",
    "user_id": "<users.id>",
    "profile_ids": ["<self>", "<dependent>", "<dependent>"],
    "services": {
      "user_provider": { "tables": { "profiles": { "class": "erase", "count": 3, "rows": [ { "first_name": "..." } ] }, "...": {} } },
      "ai_content": { "tables": {} }, "booking": { "tables": {} }, "payment": { "tables": {} }, "auth": { "tables": {} }
    },
    "completeness": { "tables_listed": 104, "tables_with_rows": 49, "rows_total": 155, "counted_not_listed": [ { "service": "ai_content", "table": "ai_usage", "reason": "..." } ] }
  }
}
```

What is in it, what is not:

- **Rows of every table that holds the account's data**, keyed by the account's profiles (all statuses), user ids, provider id and addresses. Each table entry has its `class`, `count`, `rows` and, when columns were left out, `omitted_columns` and a `note`.
- **Decrypted for the data subject:** the encrypted columns of the core database (names, phone, date of birth, health fields, notification destinations) come back in clear under the plain column name. A value written under a retired key comes back `null`; it never fails the export.
- **Never in it:** password hashes, MFA secrets, verification and reset tokens, token hashes of the consent links, storage keys, checksums, encryption key ids, and the IP address and user agent of the people who READ a record (third-party data).
- **Clinician notes are in it** (G184): the patient's right of access covers what the care team wrote about them. The author's identity is redacted (`author_role` stays); the same goes for other clinician-authored rows (`created_by`, `approved_by`, ...).
- **Counted, not listed:** usage metering, embeddings and administrative audit entries appear as a count with the reason in `note` (they describe the service, not the person). `completeness.counted_not_listed` lists them.
- A second call lists the same rows. Each call writes a `data_export_requests` row (`dsar`) and the usual PHI access audit.

### 2.2 `POST /users/{id}/gdpr-erase` (admin)

Bearer, role `admin` or `super_admin`. Budget `users.sensitive`.

```json
{ "immediate": false, "reason": "Account holder asked by email on 2026-10-20" }
```

`reason` is required (10 to 500 characters), the body is strict. `immediate: false` (default) schedules it exactly like the account holder's own request: `201` with the request (30 day grace). `immediate: true` runs it now across every service: `200` with `{ already_erased, certificate }`. Idempotent: an account that was already erased answers `200` with `already_erased: true` and the original certificate. Recorded in `admin_actions` as `delete_user` with the certificate id.

`401` no or revoked token, `403` not an admin, `404` unknown account, `400` bad id or body, `429` over the budget.

### 2.3 `POST /internal/gdpr/erasure-scan` (HMAC)

Body (optional): `{ "asOf": "<ISO instant>", "userId": "<uuid>" }`. Executes every `pending` or `processing` request whose grace period ended by `asOf`; `userId` limits it to one account. Both exist for tests and operator replays. Answer: `{ as_of, evaluated, erased, failed }`. Idempotent. **There is no scheduler in this repository: the operator job (the systemd timer, see section 8) must call this daily.**

## 3. The registry

Every table of every service is in exactly one class.

| Class | What happens at erasure |
|---|---|
| **erase** | the rows of the account are deleted (children before parents) |
| **anonymise** | the row stays, the columns in `scrub` are overwritten (identifiers, free text); the rest stays for the service |
| **retain-by-law** | kept for a legal retention period, with the person cut loose or the free text cleared |
| **audit-append-only** | evidence that must outlive the data (access logs, consent audit, care team audit); kept; network identifiers and free text are cleared |
| **reference** | not personal data (dictionaries, configuration, event ids); not touched, not exported |

Scrub values (a fixed vocabulary): `null`, nil uuid, empty object / array, `[erased]`, an `erased-<id>@erased.invalid` address, a random uuid, now, or a literal. Every update carries an `IS DISTINCT FROM` guard, so a second pass finds nothing to change.

Counts:

| Service | Tables | erase | anonymise | retain-by-law | audit-append-only | reference |
|---|---|---|---|---|---|---|
| user-provider (core) | 68 | 48 | 2 | 4 | 5 | 9 |
| ai-content | 30 | 20 | 2 | 0 | 1 | 7 |
| booking | 11 | 8 | 1 | 0 | 0 | 2 |
| payment | 10 | 1 | 0 | 8 | 0 | 1 |
| auth | 10 | 5 | 0 | 0 | 1 | 4 |
| **total** | **129** | **82** | **5** | **12** | **7** | **23** |

### user-provider (core)

**Erased (48):** consent_verification, caregiver_consent, care_team_member, clinician_note (privileged), care_plan_check_in (privileged), check_in_reminder_log, care_plan_task, care_plan_versions, care_plans, care_outcome_review (privileged), reassessment_trigger (privileged), profile_red_flags (privileged), profile_domain_goal (privileged), rro_domain_transition, rro_domain_state, rro_transition, rro_state, profile_outcome, adherence, check_ins, notification_log, notification_targets, habit_checkins, habits, goals, progress_entries, health_profiles, onboarding_state, user_profiles, user_preferences, achievements, saved_items, search_history, reminders, engagement_scores, review_helpful_votes, review_responses, reviews, data_export_requests, availability_overrides, availability_rules, programs, products, search_index, provider_onboarding, provider_verification, provider_admin_checks, profiles.

| Table | Class | What happens | Why |
|---|---|---|---|
| `consent_verification_audit` | audit-append-only | rows kept as they are | Evidence that must outlive the data. Holds opaque ids, an action and a time; no name, address, token or free text. It is the proof that a person agreed or was attested for, and when. Append-only by trigger; never written by erasure. |
| `caregiver_consent_audit` | audit-append-only | rows kept as they are | Evidence that must outlive the data. Holds opaque ids, an action and a time; no name, address, token or free text. The proof that consent was granted and revoked lawfully (GDPR Art. 17(3)(e): establishment, exercise or defence of legal claims). Append-only by trigger; never written by erasure. |
| `care_team_audit` | audit-append-only | columns cleared or replaced: metadata | Evidence that must outlive the data. Holds opaque ids, an action and a time; no name, address, token or free text. Who joined or left a patient's care team and when. The row stays (action, time, ids); its metadata is cleared at erasure because it can hold a clinician's free text (an outcome review note is copied into it). |
| `providers` | anonymise | columns cleared or replaced: business_name, display_name, bio, specialties, credentials, location, website_url, social_links, cancellation_policy, status | The provider row is anonymised, not deleted: bookings, payouts, reviews of the provider and other patients’ care teams reference its id. Name, bio, credentials, location and links are overwritten; the listing is deactivated. |
| `content_flags` | retain-by-law | columns cleared or replaced: reported_by | Trust and safety record of a report about content. Kept; the reporter is cut loose. |
| `moderation_queue` | retain-by-law | columns cleared or replaced: reported_by | Trust and safety record of a moderation decision. Kept; the reporter is cut loose. |
| `admin_actions` | retain-by-law | rows kept as they are | Administrative audit: who did what to which record. Kept as evidence (opaque ids, an action, a reason set by an admin); the erasure itself is recorded here. |
| `phi_access_log` | audit-append-only | columns cleared or replaced: ip, user_agent; through the privileged function | HIPAA 164.312(b) audit controls and the patient’s right to know who read the record: the row (who, what, when, outcome) is kept for the retention period. Network identifiers (IP address, user agent) are personal data and are blanked at erasure through gdpr_privileged_apply(). |
| `gdpr_erasure_certificate` | audit-append-only | rows kept as they are; handled by the orchestrator | The certificate: SHA-256 of the user id, table names and counts. No personal data by construction; append-only by trigger. |
| `gdpr_erasure_requests` | retain-by-law | rows kept as they are; handled by the orchestrator | Proof the request was received and when it ran. The orchestrator marks it completed and replaces user_id with the nil uuid; the certificate holds the rest. |
| `users` | anonymise | columns cleared or replaced: email, first_name, last_name, phone_encrypted, phone_hash, avatar_url, date_of_birth_encrypted, gender, status, auth_id | Anonymised, never deleted: bookings, payments and other clinicians’ records reference users.id and have their own retention duties. The login link (auth_id) is replaced by a random id, so nothing can reach the credential or sign in as this row again. |

**Reference (9, not personal):** featured_listings, data_breach_register, platform_settings, analytics_snapshots, categories, provider_categories, specialties, processed_events, gdpr_privileged_target.

### ai-content

**Erased (20):** biomarker_readings, report_pages, report_sections, document_versions, document_access, document_access_log, documents, rro_classifications, rro_summaries, intake_submissions, onboarding_sessions, outcome_narratives_log (privileged), care_plan_drafts_log (privileged), plan_versions, care_plans, ai_requests, safety_logs, generated_documents, recommendation_cache, embeddings.

| Table | Class | What happens | Why |
|---|---|---|---|
| `ai_usage` | anonymise | columns cleared or replaced: profile_id, document_id, actor_auth_id | Cost and token metering. Kept for the books without the person: the profile, the document and the caller are cut loose, tokens, pages and cost stay. |
| `ai_usage_log` | anonymise | columns cleared or replaced: user_id | Older token metering. Kept without the person. |
| `phi_access_log` | audit-append-only | columns cleared or replaced: ip, user_agent; through the privileged function | HIPAA 164.312(b) audit controls and the patient’s right to know who read the record: the row is kept; the IP address and user agent are blanked at erasure through gdpr_privileged_apply(). |

**Reference (7, not personal):** biomarker_reference, marker_domain, rro_domain_config, prompt_templates, document_tags, processed_events, gdpr_privileged_target.

### booking

**Erased (8):** booking_reminders, scheduled_notifications, notifications, notification_preferences, push_tokens, waitlist, recurring_bookings, calendar_sync.

| Table | Class | What happens | Why |
|---|---|---|---|
| `bookings` | anonymise | columns cleared or replaced: user_id, profile_id, title, notes, provider_notes, meeting_link, cancellation_reason, google_event_id | The appointment is also the provider’s record and is referenced by payments, so it is kept with the patient cut loose: user and profile replaced by the nil uuid; title, patient notes, provider notes (clinical text about the patient), meeting link and calendar event id cleared. Time, duration, status and price stay. |

**Reference (2, not personal):** notification_templates, processed_events.

### payment

**Erased (1):** gateway_customers.

| Table | Class | What happens | Why |
|---|---|---|---|
| `refunds` | retain-by-law | columns cleared or replaced: reason, rejection_reason | Financial record of a refund: amount, status and dates stay; the free-text reasons are cleared. |
| `payments` | retain-by-law | columns cleared or replaced: card_last_four, card_brand, receipt_url, failure_message | Financial record of a charge: amount, currency, status and dates stay; the card details and receipt link are cleared. |
| `invoices` | retain-by-law | columns cleared or replaced: user_id, pdf_url | Tax invoices must be kept. Amounts, numbers and dates stay; the customer link and the rendered PDF (which names the person) are removed. |
| `order_items` | retain-by-law | columns cleared or replaced: description | Line items of a retained order: entity, quantity and price stay for the books; the free-text description is cleared (the client wrote it and it can name the person or the condition). |
| `orders` | retain-by-law | columns cleared or replaced: user_id, profile_id, notes, metadata | Orders are accounting records. Totals, tax, fees, currency, status and dates stay; user and profile are replaced by the nil uuid and free text is cleared. |
| `subscriptions` | retain-by-law | columns cleared or replaced: user_id, status, cancellation_reason | Billing history of the plan. Cancelled at the gateway by the erase handler; the customer link is cut. |
| `payouts` | retain-by-law | rows kept as they are | Payouts to providers are financial records kept for the retention period; they hold a provider id, amounts and dates only. |
| `gateway_webhook_events` | retain-by-law | rows kept as they are; not keyed to the account | The gateway’s event ledger (idempotency and reconciliation). Payloads are the gateway’s data and can name a gateway customer; they are not keyed to the account here (G182). |

**Reference (1, not personal):** processed_events.

### auth

**Erased (5):** sessions, oauth_accounts, consents, user_roles, credentials.

| Table | Class | What happens | Why |
|---|---|---|---|
| `audit_logs` | audit-append-only | columns cleared or replaced: user_email, ip_address, user_agent, metadata | Security audit trail (logins, role changes, access decisions). The row is kept as evidence; the email, address, user agent and free-form metadata are overwritten. The hash chain is unchanged. |

**Reference (4, not personal):** role_permissions, roles, permissions, processed_events.



## 4. How an erasure runs

1. **The request.** The account holder calls `DELETE /users/me/gdpr-erase` (or an admin schedules one). A `gdpr_erasure_requests` row is `pending` for 30 days; `POST /users/me/gdpr-erase/cancel` calls it off. The account works normally during the grace period.
2. **The scan** (daily, or an admin's `immediate`). For each due request the orchestrator builds the subject (profile ids of ALL statuses, `users.id` and the credential id, the provider id, the lower-cased addresses of the account and its profiles) and runs, in this order: **ai-content, booking, payment, auth, then user-provider itself.** user-provider goes last because the profile ids can only be rebuilt while its own rows exist, so a failure anywhere leaves the account intact enough to retry. Each service's result is saved on the request as soon as it completes; a retry skips the ones that passed.
3. **Per service.** One transaction under an advisory lock (two concurrent runs cannot interleave). ai-content deletes the S3 objects first (documents, thumbnails, versions, and the prefixes `reports/<profile>/` and `documents/<account>/`), then the rows. payment deletes the Stripe customer and cancels subscriptions at the gateway (a gateway failure is noted in the certificate, never silently ignored), deletes orders older than the 7 year retention, anonymises the rest. auth deletes the credential last, and invalidates every token of the account.
4. **Locally, last, in one transaction:** the registry (children first), the certificate, and the request's completion. The request's `user_id` is replaced by the nil uuid so the bookkeeping row names nobody. Then: the account's rate-limit counters and recommendation cache are deleted from Redis, and `gdpr-exports/<userId>/` from the exports bucket.
5. **Failure.** The request stays `processing` with `last_error`; the next scan resumes. Nothing is half-erased locally.

Idempotent end to end: an account that already has a certificate answers it again and touches nothing. Other accounts are never touched: every rule is keyed by the subject's ids.

### 4.1 The append-only tables, and how erasure gets past their triggers

Clinical notes, check-ins, red flags, outcome reviews, domain goals, reassessment triggers and the access logs are append-only by trigger: nobody can edit or delete them, the application included. Erasure must delete some of them. Decision (V-W14-1): **keep the triggers, and add one narrow door.**

- A NOLOGIN role `longeny_gdpr_eraser` owns one `SECURITY DEFINER` function, `gdpr_privileged_apply(op, table, column, ids, set)`. Every guard function lets `current_user = 'longeny_gdpr_eraser'` through and nobody else.
- The function acts only on rows of the table `gdpr_privileged_target` (the allow-list: table, key column, `delete` or `update`, and for an update the columns it may overwrite) and only with the fixed value vocabulary above. Anything else is refused: another table, another column, another value, another operation.
- Rejected: dropping and re-creating the triggers during erasure (an `ACCESS EXCLUSIVE` lock on live clinical tables, and the application role would have to own them) and a session flag (forgeable by any code path that can run SQL).
- `EXECUTE` is revoked from PUBLIC. **Operators must grant it to the application's database role** (section 8); in the development stack the application connects as a superuser.
- The registry marks every table that needs the door as `privileged`; the completeness test fails if a `privileged` entry has no allow-list row, or an allow-list row has no `privileged` entry.

## 5. What each kind of account loses

### 5.1 A patient / account holder

Everything keyed to the account or its profiles is deleted: profiles (dependents included), health profile, onboarding, intake, progress, habits, goals, reports and their files, readings, classifications, narratives, care plans, tasks, check-ins, **clinician notes**, red flags, outcome reviews, consent requests and their link tokens, care team seats, notification targets and the log of what was sent, bookings (anonymised, not deleted), the auth credential and sessions.

Kept, and why:

| Kept | In what form | Why |
|---|---|---|
| `users` row | email replaced by `erased-<id>@erased.invalid`, name "Deleted", phone gone, `deactivated`, login link (`auth_id`) replaced | clinician-authored records, bookings and audit rows point at it |
| access logs (`phi_access_log`, both services) | row kept; IP address and user agent blanked | HIPAA 164.312(b): who read which record |
| `caregiver_consent_audit`, `consent_verification_audit`, `care_team_audit` | rows kept; free text in `care_team_audit.metadata` cleared | evidence of lawful processing (G193) |
| bookings | user and profile replaced by the nil uuid; title, notes, provider notes, meeting link, cancellation reason, calendar event id cleared | the provider's schedule history |
| orders, payments, invoices, refunds, subscriptions | person cut loose; free-text descriptions and reasons cleared; orders older than 7 years deleted | tax and accounting retention (G191) |
| `ai_usage`, `ai_usage_log` | profile and caller cut loose | cost metering |
| auth `audit_logs` | email, IP, user agent replaced by `[ANONYMIZED]`, metadata emptied | security audit |
| the erasure certificate | a hash and counts | proof the erasure happened |

Clinical notes are erased with the patient (G185). Whether a statutory medical-record retention period applies to a clinician's note about a patient who asks for erasure is a legal question for the clinical owner; the decision here is the data subject's right, and the registry entry is one line to change.

### 5.2 A clinician (provider)

Erased by an admin (`POST /users/{id}/gdpr-erase`, `immediate`) or on request. Decisions (G183):

- The `providers` row is anonymised and deactivated (orders, bookings and seats point at it).
- Marketplace, onboarding, verification, availability and calendar data are deleted.
- **Every care team seat ends** (`removed`, `removed_reason: admin_removed`). The patient keeps their team's history.
- **Records the clinician authored on other patients stay**, byte for byte: notes, plan versions, reviews, red flags. They belong to the patient's record. The author id now points at the anonymised `users` row. The patient's own export shows the role, not the name (G184).
- Review ratings the clinician received are deleted with the reviews; the provider's rating average is not recomputed (G181).

## 6. The erasure certificate

One row in `gdpr_erasure_certificate` per erased account (append-only). It holds **no personal data by construction**: `subject_hash` is SHA-256 of the user id, never the id; the rest is table names and counts.

```json
{
  "id": "<uuid>", "request_id": "<uuid or null>",
  "subject_hash": "<sha256 of users.id>", "executed_by": "system | admin | subject",
  "profile_count": 3,
  "services": {
    "user_provider": { "tables": { "clinician_note": { "action": "deleted", "rows": 2, "remaining": 0 } }, "objects_deleted": 1, "notes": [] },
    "ai_content": {}, "booking": {}, "payment": {}, "auth": {}
  },
  "totals": { "deleted": 120, "scrubbed": 14, "retained_rows": 20 },
  "registry_digest": "<sha256 of the registries that ran>",
  "started_at": "...", "completed_at": "..."
}
```

`remaining` is the number of rows still matching the account after the step: 0 for deleted tables, the kept rows for retained ones. A non-zero `remaining` on an `erase` table is a miss, and the e2e fails on it. `registry_digest` ties the certificate to the version of the registries that produced it.

## 7. Rules for developers

- **New table?** Add it to your service's `registry.ts` in the same change. `gdpr-registry.test.ts` fails otherwise, naming the table.
- Free text a person typed (notes, titles, descriptions) is personal data wherever it ends up, including in an audit row's metadata: clear it in the registry (`scrub`) or do not copy it there. The e2e sweeps every table of every database for the run's marker text after an erasure and fails on a single hit.
- A table behind an append-only trigger needs `privileged: true`, an allow-list row in that service's migration, and the eraser exception in its guard function.
- Encrypted columns: name the plain column in `exportOmit` for services that cannot decrypt; user-provider decrypts `*_encrypted` columns automatically for its own export.

## 8. Operator runbook

**Daily job.** `POST /internal/gdpr/erasure-scan` (HMAC-signed, empty body) once a day, next to the consent and reassessment scans. It answers `{ evaluated, erased, failed }`. Alert on `failed > 0` (the same request is retried by the next run).

**Database role.** In production the application connects as a normal role, not a superuser. After the migrations, once per database that has the function (core and ai-content):

```sql
GRANT EXECUTE ON FUNCTION gdpr_privileged_apply(text, text, text, text[], jsonb) TO <application role>;
```

Without it an erasure fails at the first append-only table with `permission denied`, leaves the request `processing` with `last_error`, and erases nothing locally. Also confirm `\df+ gdpr_privileged_apply` shows `SECURITY DEFINER` owned by a role that owns the tables or is a superuser, and `\du longeny_gdpr_eraser` shows NOLOGIN.

**A failed erasure.** `SELECT id, status, last_error, services_completed FROM gdpr_erasure_requests WHERE status = 'processing';` The services listed in `services_completed` are done. Fix the cause (a service down, a missing grant), then run the scan again (`{"userId": "<users.id>"}` with `asOf` after the grace period limits it to one account). It resumes; nothing is erased twice.

**Redis.** The rate-limit counters and recommendation cache of the account are deleted. `user_invalidated_before:<credentialId>` is kept on purpose (15 minutes): it is what makes access tokens issued so far stop working (G188).

**Not covered by the application.** Backups and replicas (retention policy of the deployment), the mail server (Mailpit in development; the provider's retention in production), logs. Say so in the privacy notice.

## 9. Environment

No new variable for the export or erasure. Uses the existing `S3_EXPORTS_BUCKET`, the peers' `*_SERVICE_URL`, `HMAC_SECRET` and the AWS settings. `CONSENT_AUTO_REQUEST` is in docs/32.
