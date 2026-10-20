# Account-holder notifications for a dependent (V-W13-8)

Frontend and operator reference. Sources: reviewer decision D21 (CARRY-FORWARD), gaps G92 and G93, the delivery design `plan/rro/a4-parent-delivery-design.md` (D3: consent gates delivery; D6: no health data in a message), the client framework section 12 step 8 "Delivery & monitoring" and diagram section "8 Delivery & monitoring".

## What it does

When something happens to a **dependent** profile (`is_self = false`), the **account holder** (the login that owns the profile) gets one email:

| Event | Sent when | Message |
|---|---|---|
| `care_plan_approved` | The lead approves a care plan version (`POST /profiles/{id}/care-plans/{planId}/approve`, 200) | "A care plan was approved for {first name}" |
| `red_flag_raised` | A red flag is raised: by a clinician (`POST /profiles/{id}/red-flags`) or by the classifier through the internal suggestion route, **acute included** | "A red flag was raised for {first name}. The care team has been told and is reviewing." |

Nothing else is sent by this feature. A red flag *cleared*, a stage change and a plan *revision* send nothing.

The email carries the profile's **first name**, the **event type** and one generic line with the app address (`APP_LINK_BASE_URL`). It never carries a last name, a flag key, a flag note, a plan title or item, a domain, a stage, a score, a clinician's name or any id. A red flag and an acute finding read the same; the acute marker is recorded in the log row for operators and is not mailed. Every word is in ONE file, `apps/user-provider-service/src/config/parent-notification-wording.ts`, marked **PROPOSED**: Vijay edits it, and it does not go to a real person before the clinical owner has read it (same rule as G150).

The existing alert to the **lead** (docs/23, "The lead's notification") is a separate message and is unchanged.

## When nothing is sent

In the order they are judged (`services/parent-notification.service.ts`):

1. **Self profile.** The account holder is the actor; the lead alert already exists. Nothing is sent and nothing is logged.
2. **Inactive profile.** Nothing.
3. **No `notifications` consent.** A `caregiver_consent` row with `consent_type = 'notifications'`, `status = 'granted'` and `account_user_id` = the profile's account holder must exist (it is recorded with `POST /profiles/{id}/consent`, body `{ "consentType": "notifications", "status": "granted" }`, and withdrawn with `"status": "revoked"`). It is read **at the moment of the event**, so revoking stops the next email at once and granting again resumes it. With no consent: no email and **no `notification_log` row** (the status enum has no "skipped" value, and a row would put an unsent message in the family's list).
4. **Verified consent blocks the profile** (`consent_status` `pending`, `declined`, `expired` or `revoked`, docs/32). A clinical-event email about someone whose own consent is unanswered or refused is exactly what that block exists to stop, so nothing is sent and nothing is logged until consent is `verified` (or the profile is not blocked). Conservative reading; Vijay may relax it. Note the classifier route is not gated by verified consent, so a flag can be raised on a blocked profile; the lead alert still goes out, the family email does not.
5. **Already sent for this event.** See below.

## Once per event

`notification_log.metadata.idempotency_key` is `<event_type>:<event id>`: the approved care plan **version id** for an approval, the **flag id** for one clinician flag, the **lowest flag id** for a classifier call that raised several (one email per call, however many flags). A partial unique index (`notification_log_idempotency_idx`, migration `0018`) makes the database decide: the service claims the key by inserting the log row (`INSERT ... ON CONFLICT DO NOTHING`) **before** sending, so a retry, a replay and two concurrent calls send once. A second approval attempt is refused 409 by the approval itself; a replayed classifier call raises no new flag (the classification id is already deduplicated) and so sends nothing. A send that failed keeps its key: there is no automatic retry (best effort, below).

## Best effort

The approval or flag is committed first; the notifier runs after, never throws, and any failure is logged. An SMTP failure leaves a `notification_log` row with `status = 'failed'` and the reason in `error`, and the approval or flag still succeeds. An account holder with no active account gets a `failed` row too. The failure path is claimed, not proven end to end: a real SMTP failure cannot be forced against Mailpit without mocking the transport (same position as G148).

## The log row

One `notification_log` row per sent or failed message, visible to the account holder in `GET /profiles/{id}/notifications` (it is not `audience: care_team`):

| Column | Value |
|---|---|
| `profile_id` | the dependent |
| `channel` | `email` |
| `target_id` | null (the account holder's login address, not a notification target) |
| `subject`, `body` | exactly what was mailed |
| `status`, `sent_at`, `error` | `sent` with a time, or `failed` with the reason |
| `metadata.kind` | `parent_notification` |
| `metadata.audience` | `owner` |
| `metadata.event_type` | `care_plan_approved` or `red_flag_raised` |
| `metadata.idempotency_key`, `metadata.event_ref` | the key and the id it is built from |
| `metadata.recipient_user_id` | the account holder's `users.id` |
| `metadata.acute`, `metadata.flag_ids` | red flags only; operators, not mailed |

## Not covered

* **SMS.** There is no SMS transport (C3); these are email only, to the login address.
* **The dependent's own reminders** (the missed check-in reminder to the dependent's notification target) are unchanged and still do **not** check the `notifications` consent (G93, remaining part).
* **Quiet hours** (design D9) and **sender verification** (D4) apply to messages to dependents; this message goes to the account holder's own login address and is not queued.
* Guardian proof (G95) and a cap on dependents (G91) are unrelated.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `APP_LINK_BASE_URL` | `http://localhost:5173` | The address the "Open Longeny" line points at |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM` | existing | The existing mailer |

No new permission. No new route.
