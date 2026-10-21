# Verified consent by email (parts 1 and 2)

Frontend-facing reference for Week 13 (V-W13-4). Base path through the gateway: `/api/v1` (see "Gateway" below for the public routes). Owner routes need `Authorization: Bearer <JWT>`; the three link routes need **no login**. Every answer uses the usual envelope, `{ "success": true, "data": … }` or `{ "success": false, "error": { "code", "message" } }`.

Sources: CARRY-FORWARD A2 (decided), `verified-consent-design.md`, the client's framework workflow step 1 "Sign up & consent" (section 12) and diagram section "1 Sign up & consent".

## What this is

Until now consent was the account holder's own claim: a daughter adds her father and records that he agreed; he is never asked. This feature asks **the person themselves** (or, for a child, a parent or guardian) by email and records their answer. The existing self-attested route (`POST /profiles/{id}/consent`) is unchanged and still works.

Part 1 covers: the request, the emailed single-use link, two reminders, expiry at 14 days, one manual re-send, agree / decline / withdraw through the link, and the rule that **an unanswered or refused request blocks AI analysis and every provider surface**. Part 2 (section 8) makes the request automatic for new dependents, adds a guardian attestation for a person who can never answer, re-points care team seats at verified consent, and writes down what consent gates. The GDPR export and erase is `docs/37-gdpr-export-erase.md`.

## Who answers

| Profile | Who is asked | Where the link goes |
|---|---|---|
| An adult dependent (parent, spouse, sibling, adult child, other) | **The person** (`respondent: "subject"`) | The profile's email, or `email` in the request. It must **not** be the account holder's own address: `422 RECIPIENT_IS_REQUESTER`. |
| A minor (date of birth under the threshold) | **A parent or guardian** (`respondent: "guardian"`) | `email` in the request, else the account holder's own login email. |
| No usable date of birth, relation `child` | Guardian (`age_band: "unknown"`) | as above |
| No usable date of birth, any other relation | The person (`age_band: "unknown"`) | as above |
| The account holder's own (`is_self`) profile | Nobody: `422 CONSENT_NOT_APPLICABLE` | |

The threshold is **configuration**, not code: `CONSENT_JURISDICTION` (default `IN-DPDP`, threshold 18, India's Digital Personal Data Protection Act). A second jurisdiction row (`EU-GDPR`, 16) exists as a proposal. The jurisdiction key and the threshold in force are **written onto every request** (`jurisdiction`, `threshold_age`, `age_band`), so a record always says which rule it was taken under. Legal confirmation of 18 / DPDP for the pilot is still a human decision.

## The states

`GET /profiles/{id}/consent-verification` and every `consent_status` label use these values:

| `consent_status` | Meaning | Blocks AI and providers |
|---|---|---|
| `not_required` | The account holder's own profile | no |
| `not_requested` | A dependent with no request and no consent of any kind | no |
| `self_attested` | A dependent with no request, but the account holder recorded a consent (the existing route, or by confirming a care team member) | no |
| `pending` | A request was sent and not answered | **yes** |
| `verified` | The person agreed through the link | no |
| `declined` | The person said no | **yes** |
| `expired` | 14 days without an answer | **yes** |
| `revoked` | The person withdrew an agreement they had given | **yes** |

A profile only becomes blocked when somebody **starts a request**. Profiles created before this feature, and profiles that never ask, keep working exactly as before.

### What "blocks" means

- **AI analysis is refused**: domain classification, the RRO classify / summary, the care plan draft, the outcome review narrative and the written sections of a report.
- **Every provider surface is refused** for the care team and for admins (see the list below).
- **The account holder's own surfaces stay open** and carry `consent_status`: the profile, the dashboard, the health map owner view, their own readings and benchmarks and reports, uploads, notes and goals, notifications, the care team list, confirming a care team member.

The refusal is always `403` with code `CONSENT_PENDING`. It is the **same code for `pending`, `declined`, `expired` and `revoked`**: a provider is not told whether the patient declined.

```json
{ "success": false, "error": { "code": "CONSENT_PENDING", "message": "The patient’s consent has not been verified, so this is not available yet" } }
```

A caller with no relationship to the profile still gets `404`, as everywhere (the consent check comes after the access check).

### Gated surfaces (all answer 403 `CONSENT_PENDING` until verified)

User-provider (care team member or admin; not the account holder):

`GET /profiles/{id}/case`, `GET /profiles/{id}/health-map` (care team view), `GET|POST /profiles/{id}/red-flags`, `GET|POST|PUT /profiles/{id}/care-plans…`, `GET /profiles/{id}/care-plan/tasks`, `GET|POST /profiles/{id}/clinician-notes`, `GET|POST /profiles/{id}/check-ins`, `GET /profiles/{id}/adherence`, `GET /profiles/{id}/outcomes`, `GET|POST /profiles/{id}/outcome-review`, `GET|POST /profiles/{id}/reassessments…`, `GET /profiles/{id}/rro-state/transition-review`, `POST /profiles/{id}/rro-state/confirm`, `GET|POST|PATCH|DELETE /profiles/{id}/care-team…` as a member, and the internal care plan reads / draft used by ai-content.

ai-content: `POST /profiles/{id}/rro/domain-classification`, `POST /profiles/{id}/care-plan/draft`, `POST /profiles/{id}/outcome-review/narrative`, `GET /profiles/{id}/outcome-review/narratives`, `POST /reports/{id}/sections/generate`, `POST /internal/ai/classify`, `POST /internal/ai/summary`, and a provider reading `GET /profiles/{id}/reports|benchmarks|readings` or `GET /reports/{id}…`.

**The provider queue** (`GET /care-team/my-patients`) still lists the profile, so the clinician knows who is theirs, but the row is flagged and carries **no clinical data**:

```json
{ "profile_id": "…", "role": "lead", "profile": { "first_name": "Mohan", "last_name": "Rao", "relation": "father", "is_self": false, "gender": null },
  "rro_state": null, "stage": null, "review_required": false,
  "red_flags": { "open_count": 0, "acute": false }, "reassessments": { "pending_count": 0 },
  "check_in": { "last_check_in_date": null, "overdue": false }, "plan": { "status": "none", "current_version": null, "has_draft": false, "pending_clinician_items": 0 },
  "last_classification_at": null,
  "consent_status": "pending", "consent_pending": true }
```

Every row now has `consent_status` and `consent_pending` (false when nothing blocks). The provider reports (`/providers/me/reports/transitions` and `/adherence`) leave blocked profiles out of their caseload.

## 1. Owner routes

All need `Authorization: Bearer <JWT>`. Rate limit: 120 a minute per account, the re-send 5 a minute per account (`429 RATE_LIMITED`).

### `POST /profiles/{id}/consent-verification`

Permission `consent:grant` (the account holder). Body (optional): `{ "email": "asha.rao@example.com" }`.

`201`:

```json
{
  "success": true,
  "data": {
    "id": "5b2c9e1a-3d4f-4a6b-8c7d-1e2f3a4b5c6d", "profile_id": "66de1c77-160a-4ca4-b674-53275dc0b66e",
    "status": "pending", "respondent": "subject",
    "recipient_email_masked": "as***@example.com",
    "jurisdiction": "IN-DPDP", "threshold_age": 18, "age_band": "adult",
    "scope": ["care_coordination", "health_data", "ai_analysis", "notifications"],
    "expires_at": "2026-11-03T09:00:00.000Z", "reminders_sent": 0,
    "resend_available": true, "resent_at": null, "last_sent_at": null,
    "verified_at": null, "declined_at": null, "revoked_at": null, "expired_at": null,
    "created_at": "2026-10-20T09:00:00.000Z",
    "email_delivered": true
  }
}
```

The address is always masked; the token and its hash are never returned. `email_delivered: false` means the mail server refused it: the request exists and the one re-send is available.

| Status | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | bad JSON, bad email, unknown field, malformed profile id |
| 401 / 403 | `UNAUTHORIZED` / `FORBIDDEN` | no token; token without `consent:grant` |
| 404 | `NOT_FOUND` | not your profile, unknown or deactivated (indistinguishable) |
| 409 | `CONSENT_REQUEST_PENDING` | a request is already waiting (one open request per profile) |
| 409 | `CONSENT_ALREADY_VERIFIED` | consent is already verified |
| 409 | `CONSENT_DECLINED` | the person declined; the ask is over |
| 409 | `CONSENT_REVOKED` | the person withdrew; the ask is over |
| 422 | `CONSENT_NOT_APPLICABLE` | the account holder's own profile |
| 422 | `RECIPIENT_EMAIL_REQUIRED` | an adult with no address on the profile and none given |
| 422 | `RECIPIENT_IS_REQUESTER` | an adult asked at the account holder's own address |

After `expired` a **new** request is allowed (the old row stays, as history).

### `GET /profiles/{id}/consent-verification`

Permission `profiles:read`. Where it stands:

```json
{ "success": true, "data": { "consent_status": "pending", "blocks_ai_and_providers": true,
  "current": { "…": "the newest request, shape above without email_delivered" }, "history": [ { "…": "newest first" } ] } }
```

With no request, `current` is `null` and `history` is `[]`; `consent_status` is `not_required`, `not_requested` or `self_attested`.

### `POST /profiles/{id}/consent-verification/resend`

Permission `consent:grant`. **Exactly one** manual re-send per request. The new link **replaces** the old one; the 14 days do not restart.

`200` returns the request (`resend_available: false`, `resent_at` set, `email_delivered`). `409 CONSENT_RESEND_LIMIT` on the second try; `409 CONSENT_NOT_PENDING` when nothing is waiting; `429` after 5 calls a minute.

## 2. The emailed link (no login)

The email links to the frontend page `CONSENT_LINK_BASE_URL?token=<token>` (default `http://localhost:5173/consent`). That page calls these routes. The token is a signed, single-use string; only its SHA-256 is stored. Rate limit: **20 requests a minute per IP address** across the three routes (`429 RATE_LIMITED`, configurable `CONSENT_PUBLIC_RATE_MAX`). Pass the token as `?token=` or, on a POST, as `{ "token": "…" }` in the body (the query wins).

### `GET /consent/verify?token=…`

What the page shows. Reading it does **not** use the link up.

```json
{
  "success": true,
  "data": {
    "purpose": "answer", "respondent": "subject",
    "requester_first_name": "Asha",
    "scope": [ { "type": "care_coordination", "label": "Coordinate your care with the clinicians you approve (PROPOSED)" }, … ],
    "expires_at": "2026-11-03T09:00:00.000Z",
    "heading": "Asha would like to look after your care (PROPOSED)",
    "intro": "Do you agree? You can say no. (PROPOSED)",
    "confirm_label": "I agree (PROPOSED)", "decline_label": "No, I do not agree (PROPOSED)"
  }
}
```

**No health data, no patient name, no ids.** The only personal detail is the first name of the person who asked. `purpose` is `answer`, or `withdraw` for the link in the confirmation email (then `expires_at` and `decline_label` are `null`). For a guardian, `respondent` is `guardian` and the wording is about a parent or guardian.

### `POST /consent/verify?token=…`

Agree. `200 { "data": { "status": "verified" } }`. The status moves in one guarded statement, so two clicks, or a click racing the scan, cannot both win. The block on AI and providers lifts at once, and a confirmation email is sent carrying a **withdraw link**.

### `POST /consent/decline?token=…`

With the request link: `200 { "data": { "status": "declined" } }`. With the withdraw link from the confirmation email: `200 { "data": { "status": "revoked" } }`; this link has no expiry (withdrawing must always work) and is single use.

### One error for every bad link

A forged, edited, truncated, swapped, unknown, expired, already used or withdrawn link all answer the same `404`:

```json
{ "success": false, "error": { "code": "CONSENT_LINK_INVALID", "message": "This link is not valid, or it has already been used" } }
```

The signature is checked before any database read, then the stored hash is compared in constant time, so the answer says nothing about which part was wrong. An agree with a withdraw link, or a withdraw with a request link that is no longer pending, is the same error.

## 3. Reminders and expiry

A scan runs the schedule: reminders on **day 3 and day 10** after the request, expiry at **day 14**. Each reminder replaces the link (the earlier email's link stops working; say so in the copy when it is reviewed). If the scan was down and both reminders are due, **one** is sent. A request never gets a third reminder.

### `POST /internal/consent-scan` (service-to-service, HMAC)

Not a browser route; the gateway does not proxy it. Body (optional): `{ "asOf": "2026-11-03T02:00:00.000Z" }` evaluates the scan as of another instant (tests and replays; it exists only on this signed route).

```json
{ "success": true, "data": { "as_of": "2026-11-03T02:00:00.000Z", "evaluated": 4, "reminded": 1, "expired": 1, "failed": 0, "skipped_inactive": 0, "not_due": 2 } }
```

Idempotent: a reminder is claimed with a guarded update before it is sent. A failed send gives the claim back, so the next scan retries it. A deactivated profile is skipped.

**Scheduling.** `longeny-consent-scan.timer` (daily 03:00 Asia/Kolkata) runs `infrastructure/ops/internal-job.sh consent-scan`, which signs `POST /internal/consent-scan` with body `{}` (never an `asOf`). Without that call nobody is reminded and no request ever expires; installing the timer on a box is a manual step (runbook section 11) and the alert check pages when it is missing, failed, or a pending request is still open a day past its expiry.

### `GET /internal/profiles/{profileId}/consent-gate` (HMAC)

For ai-content: `{ "consentStatus": "pending", "blocks": true }`. A missing or deactivated profile is `404`; a caller treats anything other than `blocks: false` as a refusal.

## 4. Existing responses that gained a field

Additive; nothing was removed or renamed.

| Response | New |
|---|---|
| `GET /profiles`, `GET /profiles/{id}`, `POST /profiles/{id}/activate` (`profile`) | `consent_status` |
| `GET /profiles/{id}/health-map` | `consent_status` |
| Dashboard and case detail, `consent` section | `consent_status`; **`verified` is now `true` when the status is `verified`** (it stays `false` for every other status, including `self_attested`) |
| `GET /profiles/{id}/benchmarks` (ai-content) | `consent_status` (the account holder's own read; `null` when a provider reads) |
| `GET /care-team/my-patients` rows | `consent_status`, `consent_pending` |
| internal `provider-access` | `consentPending: true` (only when access exists but consent blocks it; `hasAccess` is then `false`) |
| internal `profiles/resolve` | `consentStatus`, `consentBlocks` |

## 5. What is recorded

- `consent_verification`: one row per request. The token is stored only as a SHA-256 hash; `recipient_email` is kept (it is needed to re-send) and never returned unmasked or logged. At most one `pending` or `verified` row per profile (partial unique index); the database also checks that each status carries exactly its own timestamps.
- `consent_verification_audit`: append-only (trigger). One row for each of `requested`, `reminded`, `resent`, `verified`, `declined`, `expired`, `revoked`, with the actor kind (`requester`, `respondent` with no user id, `system`). Never a token or an address.
- `notification_log`: one `email` row per consent mail (`metadata.kind` = `consent_request`, `consent_reminder`, `consent_resend`, `consent_ack`). The link is **redacted** in the stored body: the log never holds a working token.

## 6. Environment

| Variable | Default | |
|---|---|---|
| `CONSENT_JURISDICTION` | `IN-DPDP` | key of the threshold table (`IN-DPDP` 18, `EU-GDPR` 16) |
| `CONSENT_EXPIRY_DAYS` | `14` | |
| `CONSENT_REMINDER_DAYS` | `3,10` | |
| `CONSENT_LINK_BASE_URL` | `http://localhost:5173/consent` | the frontend page the email links to |
| `CONSENT_PUBLIC_RATE_MAX` | `20` | per IP per minute, the three link routes |
| `CONSENT_RESEND_RATE_MAX` | `5` | per account per minute |

SMTP is the existing `SMTP_*` configuration. The wording of every email and page is in **one file**, `apps/user-provider-service/src/config/consent-wording.ts`; all of it is marked `(PROPOSED)` until the clinical owner has read it (VG-W13-1), and **no draft goes to a real person before that**.

## 7. Gateway

`/api/v1/profiles/*` covers the owner routes. The two public routes are proxied by the gateway with NO auth middleware (the person has no account; the single-use token in the link is the credential): `GET /api/v1/consent/verify`, `POST /api/v1/consent/verify` and `POST /api/v1/consent/decline`. Nothing else under `/api/v1/consent` is routed. The per-address budget is the `consent-public` budget of docs/33 (20 a minute per address, with the `X-RateLimit-*` headers on every answer, `429` on the 21st), on top of the gateway's own 100 a minute per address. `/internal/*` stays unproxied. The e2e in `apps/gateway/test/gateway-routing.e2e.ts` (section 5e) drives the whole link flow through the gateway. See docs/36-gateway-routes.md (G144).

## 8. Part 2 (V-W14-1)

Part 2 finishes what part 1 left open: the default for new profiles, a way out for a person who can never answer an email, the care team re-pointing, and the written rule of what consent gates. Existing part 1 routes and shapes are unchanged; everything below is additive.

### 8.1 Verification is asked for at creation (G141)

`POST /profiles` (a dependent) now starts a verification request **automatically**, the same one `POST /profiles/{id}/consent-verification` makes, so blocking is the default for NEW profiles:

| The new profile is | What happens |
|---|---|
| a minor (date of birth under the jurisdiction threshold; or relation `child` with no date of birth) | a guardian request goes to the **account holder's** address; status `pending` |
| an adult (or an unknown age) with an email of their own, different from the account holder's | the request goes to that address; status `pending` |
| an adult with no email, or only the account holder's own | nothing is sent; status stays `not_requested`; the holder can ask by hand later |
| the account holder's own `self` profile | `not_required`, as before (the holder is the subject; no row is written) |

The 201 body of `POST /profiles` is unchanged plus, when a request was made, `consent_request: { "requested": true, "email_delivered": true|false }`, and `consent_status` reflects it. It fails soft: if the mail cannot be sent, the profile exists, the request is `pending` with `email_delivered: false` and the single manual re-send is still available (G148).

**Profiles that already exist are not touched.** There is no backfill: a profile created before this card keeps its status (`not_requested` or `self_attested`) until its account holder, or a lead, asks. Switch for operators: `CONSENT_AUTO_REQUEST` (default `true`; `false`, `0` or `off` restores the opt-in behaviour of part 1 for new profiles).

### 8.2 Guardian attestation (G142)

`POST /profiles/{id}/consent-verification/attest`, bearer token, `consent:grant`, **account holder only**, never for the holder's own profile (422 `CONSENT_NOT_APPLICABLE`).

```json
{ "category": "incapacity", "reason": "My father has advanced dementia and cannot read or answer email.", "declaration": true }
```

| Field | Rule |
|---|---|
| `category` | `minor_no_email`, `incapacity`, `deceased_guardian`, `other_cannot_respond`. `minor_no_email` and `deceased_guardian` only for a minor (an adult gets 422 `ATTESTATION_CATEGORY_NOT_APPLICABLE`) |
| `reason` | 20 to 1000 characters, required, free text |
| `declaration` | must be `true`; the wording (and its version, now `v1`) is returned by `GET /profiles/{id}/consent-verification` as `attestation_options.declaration`, with the four category labels, so the app shows them verbatim |

Result `201`: the request is `verified` with `verification_method: "guardian_attestation"` and `attestation: { category, reason, declaration_version }`.

- A **waiting** request is converted in place (same id); its emailed link stops working at once (404 `CONSENT_LINK_INVALID`). With none, or an expired one, a new row is written (the expired row stays in the history). The attested row has no address and no link.
- **409** `CONSENT_DECLINED` / `CONSENT_REVOKED` when the person declined or withdrew: an attestation cannot override a refusal. **409** `CONSENT_ALREADY_VERIFIED` when it is already verified.
- No email is sent. The audit row is `attested` (category and declaration version only; the reason text is not copied into the audit).
- Who sees what: the **lead and the care team** see the method, the category and the reason on `GET /profiles/{id}/case` (`consent.verification_method`, `consent.attestation`) next to the status; the **account holder** sees the status, method, category and reason on `GET /profiles/{id}/consent-verification` and the method on the dashboard `consent` section. Nobody else.
- Rate limit: the `consent-request` budget (10 a minute per account), the same as a request, because both write a consent record about someone who did not ask.
- Not built: a "withdraw" link for an attested row (nobody has an address to send it to). The account holder withdraws by deactivating the profile; a lead who doubts an attestation can say so in a note (G202).

### 8.3 What a care team seat rests on (A1 D-4)

When the account holder confirms a member (`POST /profiles/{id}/care-team/{memberId}/consent`):

| Consent of the profile | The seat |
|---|---|
| `verified` (the person's own word, or a guardian attestation) | `consent_basis: "verified_consent"`, `consent_id` = the verification id. **No new `caregiver_consent` row is written.** |
| anything else | unchanged: a `caregiver_consent` row (`verification_method: "self_attested"`), `consent_basis: "caregiver_consent"` |

Seats confirmed before this change stay as they were (no backfill; G203). `caregiver_consent` gains `verification_method` (always `self_attested` today) and the case detail's `consent.care_team_consent` shows `basis` for a verified-consent seat. The `care_team_member` responses gain `consent_basis`.

What stays for later: a withdrawal by the person ends the seat's access through the consent gate (as in part 1), but the seat row itself is not removed; per-member withdrawal by the person is not a thing (the person withdraws everything or nothing); guardian proof documents (G95).

### 8.4 The rule: what consent gates (G147)

> Consent gates **analysis** (anything an AI does with the record) and **clinician reads** (everything a provider or admin sees). It does **not** gate the patient's own data entry.

While a request is `pending`, `declined`, `expired` or `revoked`, the account holder can still: add progress entries, habits and goals, save onboarding and intake, declare and upload reports, read their own readings and reports, record the self-attested caregiver consent, and see the dashboard and health map (labelled with the status). They cannot: run any AI analysis (classification, summaries, care plan draft, outcome narrative, report sections) and no provider sees the case. Reason: refusing to let a family write down what they know protects nobody, and the data entered is not read by anyone until consent is verified. `consent.e2e` and `consent-part-2.e2e.ts` assert both sides surface by surface.

### 8.5 Wording

Everything a person reads stays in `apps/user-provider-service/src/config/consent-wording.ts` (the attestation categories and declaration are at its end, marked PROPOSED like the rest). Policy numbers (categories, reason length, declaration version) are in `consent-policy.ts`.

### 8.6 Recorded (additions)

`consent_verification` gains `verification_method` (`verified_email` | `guardian_attestation`), `attestation_category`, `attestation_reason`, `attestation_declaration_version`; `recipient_email` and `token_hash` are NULL for an attestation, and the database checks that the two methods carry exactly their own fields. The audit action `attested` is added. `care_team_member` gains `consent_basis`. Migration `0020_gdpr_verified_consent_part2.sql`.

### 8.7 Environment (additions)

| Variable | Default | |
|---|---|---|
| `CONSENT_AUTO_REQUEST` | `true` | ask for verified consent when a dependent is created |

### 8.8 Not in part 2

The self profile stays `not_required`: no `account_email` verification is created for it (the account email is not itself verified at registration, and turning it on would change `consent_status` for every account; G205). The GDPR export and erase of these tables are in `docs/37-gdpr-export-erase.md`.
