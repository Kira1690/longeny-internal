# M-W12-2 — SMS carrier for dependent-profile notifications (options)

**Owner:** Milan (DevOps), with Vishal for the adapter. **Prepared by:** the implementing agent, documents only.
**Status: Waiting (user).** The card says "provider chosen, one delivered message verified". Choosing needs
a product/billing decision; verifying needs a real phone, an account and spend (section 7). Nothing was
created, called or signed up for while writing this. CARRY-FORWARD C3 ("SMS has no transport; needs a
product decision, not an engineering one") is the origin.

**On numbers:** every price, lead time and compliance statement about a carrier below is from memory,
approximate and may be out of date. Each is marked "verify on the carrier site" or "to verify". Do not
quote any of them to the client or sign anything on the strength of this file.

---

## 1. How dependent notifications are sent today (read from `apps/user-provider-service`)

A dependent profile (a parent, a child) has no login. Everything it is told goes through a
**notification target**.

| Piece | Where | What it does |
|---|---|---|
| Channels | `db/schema.ts`: `notification_channel` enum `sms`, `email`, `calendar`; `notification_status` `queued`, `sent`, `failed` | The channel list already includes `sms` |
| Targets | table `notification_targets` | `profile_id`, `channel`, `destination_encrypted` (AES, key `ENCRYPTION_KEY`), `destination_hash` (keyed HMAC for lookup), `calendar_id`, `is_verified` (default false), `is_active` |
| Log | table `notification_log` | one row per attempt: channel, subject, body, status, `sent_at`, `error`, `metadata` (jsonb). Row is written `queued` before the send, then settled `sent` or `failed` with the reason |
| Add a target | `POST /profiles/:id/notification-targets` (`notificationTargetSchema`: channel, destination up to 500 chars, optional calendarId) | Only checks ownership of the profile. **No format validation of the destination, no verification step** |
| Send | `ProfileService.notifyProfile` (internal route `POST /internal/notify/profile`, HMAC protected) | Refuses an inactive profile; fans out to every active target or the named channel; calls private `deliver()` |
| Email transport | `services/mailer.service.ts` (nodemailer, SMTP; env `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM`, `SMTP_USER`, `SMTP_PASSWORD`); returns `{delivered, error}`, masks the address in logs | Real. Used for email and calendar invites |
| **SMS** | `deliver()` in `profile.service.ts` | **Returns `{ delivered: false, error: 'No SMS transport is configured' }`** for every SMS target. Recorded `failed`, deliberately not `queued` |
| Callers today | check-in reminder (`check-in-reminder.service.ts`, hard-coded `channel: 'email'`); parent invites/calendar via booking; red-flag alerts to the lead (`red-flag-notify.ts`, email, `audience: care_team`) | **No caller currently asks for SMS**, so adding a transport changes nothing until a caller (or default fan-out when no channel is named) reaches an SMS target |
| History | `GET /profiles/:id/notifications` | 50 most recent, care-team-audience rows hidden |

Related facts that bear on SMS:
- Profiles and users store `phone_encrypted` and `phone_hash` (keyed hash, rehash script exists). Phones are
  never returned by the API. The SMS adapter will decrypt only inside `deliver()`, as email does.
- `user_preferences.notification_sms` exists (default false) but is for **account holders**, not
  dependents, and nothing reads it for sending.
- `caregiver_consent` has a consent type `notifications` (enum `care_coordination`, `health_data`,
  `ai_analysis`, `notifications`). **`notifyProfile` does not check it.** And per CARRY-FORWARD /
  `verified-consent-design.md`, consent is self-attested by the caller; the dependent is never asked.
- `booking-service` config declares `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`.
  **No code reads them** (grep finds only `packages/config/src/env.ts`). They are placeholders, not a decision.
- Timezone columns exist (default `America/New_York`) on user/profile tables; **to verify** which table
  holds the dependent's timezone, because quiet hours need the recipient's zone, and an India family
  with a US default would be messaged at the wrong hour.

## 2. What an SMS channel needs (only what the code and specs imply)

### 2.1 Adapter interface
Mirror `MailerService`: a small `SmsService` with one method returning a result rather than throwing.

```
send({ to, body, templateKey?, correlationId }) -> { delivered: boolean, providerMessageId?, error? }
```

- `deliver()` branches on `target.channel`; for `sms` it decrypts the destination, calls `SmsService.send`,
  and the existing log settlement handles `sent`/`failed`.
- A provider is chosen by one env name (for example `SMS_PROVIDER`), with one adapter per carrier behind
  the interface, so swapping carrier is configuration plus one file. Env names the adapter will need are
  carrier-specific (section 6).
- The log row should also keep the **provider message id** so a delivery receipt can find it. There is
  no column for it: `notification_log.metadata` (jsonb) can carry it without a migration; a real
  column plus a `delivered`/`undelivered` status needs a migration (a decision for Vishal).
- `sent` today means "handed to the transport". For SMS it should be understood as "accepted by the
  carrier"; true delivery arrives later by receipt (section 2.5). The enum has no `delivered` state.

### 2.2 Opt-in and consent fields
Implied by the code: `notification_targets` has no opt-in timestamp or source; `caregiver_consent`
`notifications` is not enforced. Minimum a regulator or carrier will ask for (to confirm with the
user/counsel, not decided here):
- who opted in (the dependent themselves, ideally), when, from where, which wording (a consent text
  version) - store on the target or in the consent audit table;
- a STOP/opt-out path: a reply of STOP must deactivate the target (`is_active = false`) and be logged.
  Whether the carrier handles STOP automatically (many do for their own numbers) and still tells us
  is per carrier (to verify);
- enforcement: `notifyProfile` should refuse SMS unless an active `notifications` consent exists for
  the profile **and** the target is verified. Today neither is checked for any channel;
- this connects directly to the unscheduled "verified consent" work (`verified-consent-design.md`).
  The SMS channel is the first place the patient's own phone is available to ask them; it is the
  natural vehicle, but that is a scope decision for Vijay, not part of this card.

### 2.3 Phone verification
`is_verified` exists and is **never set to true** by any code. SMS needs a flow: add target ->
send a one-time code (through the same adapter, a template of its own) -> confirm -> set
`is_verified = true`; only verified SMS targets are used. Needs: a code table or Redis key with TTL
and attempt limit, rate limit per number, E.164 validation on `destination` for `sms` (today it is any
string up to 500 chars), and a decision for resend limits. None of this exists; it is new build.
Some carriers sell a managed verify service (Twilio Verify, MSG91 OTP, Infobip 2FA, AWS has none that
is SNS itself); using one trades build effort for another vendor and cost (to verify per carrier).

### 2.4 Quiet hours
Not present anywhere. Implied need: do not send non-urgent SMS between roughly 21:00 and 08:00 in the
recipient's timezone; red-flag and acute alerts are exempt. Requires the recipient timezone (see the
question in section 1) and a `urgent` / `normal` flag on the notify call. Where the send is deferred
(not dropped), a `queued` status finally has a consumer. India also has TRAI rules on promotional
hours; service/transactional messages are treated differently (to verify with the DLT category chosen).

### 2.5 Delivery receipts
Needed for the card's "delivered" claim: a webhook (or polled report) from the carrier that updates
`notification_log` by provider message id. That implies a public HTTPS endpoint on the gateway, a
signature check, and a status vocabulary beyond `queued/sent/failed`. Today the gateway is HTTP on
the dev box (no TLS, `DEPLOYMENT.md`), so a webhook cannot be received by most carriers until TLS
exists. For a first proof, polling the carrier's own console/report is enough.

### 2.6 Message content rule
SMS crosses carrier networks in plain text. **No clinical content in the body**: no flag names, scores,
stage, diagnosis, report values. Same rule as email already applies (the red-flag mail names flags but
not notes; for SMS use a generic "You have a new message from Longeny, open the app"). This single rule
removes most of the HIPAA/GDPR content risk below.

### 2.7 Templates
India (DLT) forces pre-registered templates, so message text must be a fixed template with variables,
not free text. Even where not forced, a small catalogue (OTP, check-in nudge, generic alert, invite)
keeps this auditable. Templates should be a table or code constant keyed by `templateKey`.

## 3. Candidates

Four are compared: AWS SNS, Twilio, MSG91, Infobip. Gupshup is a close alternative to MSG91 for India
and was not researched separately (to verify if wanted). WhatsApp/RCS are out of scope for this card.

| | **AWS SNS** | **Twilio** | **MSG91** | **Infobip** |
|---|---|---|---|---|
| Reach | Global (country coverage varies; India supported, to verify limits) | Global | India-first; some international (to verify) | Global, strong in EU/APAC |
| **India DLT** | Required (TRAI). Sender ID/header, Principal Entity and templates registered on an operator DLT portal (Jio, Airtel, Vi, BSNL, others); AWS needs the entity id and template id on each India message (to verify attribute names) | Required, same TRAI rules; Twilio has a DLT registration flow in console (to verify) | Required; MSG91 has built-in DLT template management and helps map entity/template ids (to verify) | Required; Infobip supports entity/template ids per message (to verify) |
| DLT lead time | Registration is on the operator side, not AWS: typically days to a couple of weeks for entity + header + templates (to verify, varies by operator and document readiness) | same | same, vendor may assist | same |
| Approx. price per SMS (verify on the site, changes often) | India: very roughly a fraction of a US cent to ~1 US cent (to verify); US ~0.6 to 0.9 US cent plus carrier fees (to verify); EU varies by country, roughly 3 to 10 US cents in many EU countries (to verify) | India roughly 2 to 5 US cents in my recollection (to verify); US ~0.8 US cent plus carrier fees (to verify); EU varies | India transactional is typically the cheapest, order of INR 0.15 to 0.30 per SMS in my recollection (to verify); international higher | Quote-based/volume tiers; India and EU competitive on volume (to verify) |
| Number/sender | India: a DLT-approved alphanumeric header. US: needs 10DLC campaign, toll-free verification or short code for A2P (to verify lead time, can be weeks). EU: alphanumeric sender allowed in many countries; some require registration | Same constraints, console helps with registration | Local sender ids via DLT | Same |
| Delivery receipts | SNS can write delivery status (success/failure and provider response) to CloudWatch Logs after you enable delivery status logging with an IAM role; no per-message webhook out of the box (to verify). Fine for audit, awkward for updating `notification_log` | Status callback webhook per message, with provider error codes | DLR via webhook or reports API (to verify) | Delivery reports by webhook or poll |
| Sandbox / test | New accounts start in the **SMS sandbox**: only verified destination numbers (limit ~10) until moved to production via a support request (to verify) | Trial account: only verified numbers, messages carry a trial prefix; "magic" test numbers exist for API tests but send nothing | Test is typically live to a real number on a funded account, free credit possible (to verify) | Free trial to verified number (to verify) |
| Data residency | SNS in `ap-south-1` (Mumbai) matches the project region and the DPDP stance of the reports bucket; message text and destination stay in the chosen region, though the carrier hand-off path is not under our control (to verify SMS availability in that region) | US-headquartered; regional (Ireland, Australia) edge options exist; message content still traverses carriers (to verify) | India-hosted, good for DPDP; weaker for EU/US users | Choice of EU/other data centres (to verify) |
| HIPAA / GDPR | SNS is on the AWS HIPAA-eligible list and the project already runs on AWS, so a BAA/DPA exists at account level (to verify the exact SMS coverage and that the BAA is accepted on account 836533914754). GDPR: AWS DPA. SMS is not end-to-end encrypted regardless | Twilio signs BAAs for specific HIPAA-eligible products; whether basic SMS is included is to verify. GDPR DPA available | DPA for GDPR to request; no HIPAA story I can confirm | GDPR DPA and EU hosting; HIPAA to verify |
| New vendor / secrets | **None new**: same AWS account, IAM role instead of a stored key if the box has an instance role | New vendor, new secret pair (`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`) plus a number | New vendor, auth key, sender id | New vendor, API key, base URL |
| Integration effort | AWS SDK `@aws-sdk/client-sns` `Publish` to a phone number with message attributes (sender id, type Transactional, India entity/template ids). Small. | REST/SDK, very good docs | REST, India-centric payloads (flow/template ids) | REST |
| Main downside | Weak receipts for our `notification_log`; India DLT handling is more manual; SMS sandbox exit takes a support ticket | Highest per-SMS cost in India; US A2P registration burden | Not a good fit for EU/US recipients | Sales-led onboarding; pricing opaque |

## 4. Account and registration steps per candidate (what a person has to do)

**AWS SNS (project account only, never the global `~/.aws` one):** (1) confirm SNS SMS is available
and note the quota/spend limit in `ap-south-1`; (2) set default SMS type to Transactional and a monthly spend limit
(this is an AWS write, needs the user's yes); (3) register in the DLT portal of one operator: Principal
Entity, sender header, content templates (Milan, with company documents); (4) create the IAM policy
`sns:Publish` for SMS only, no topic wildcard; (5) while in sandbox, verify the user's phone as a
destination; (6) ask AWS support to leave the sandbox before real users (to verify the process);
(7) optionally enable delivery status logging; (8) US: 10DLC or toll-free registration if US users exist.

**Twilio:** sign up; verify own phone; buy a number or register an alphanumeric sender; DLT in console for India;
10DLC/toll-free for US; add billing; generate API key; webhook for status callbacks.

**MSG91:** sign up with Indian business KYC; complete DLT, add templates in the panel; get auth key; fund wallet.

**Infobip:** contact sales or self-serve trial; sender/DLT registration; API key.

## 5. Recommendation

**AWS SNS, behind the `SmsService` adapter.** Reasons, in order of weight:
1. **No new vendor, no new stored secret, no new data processor.** The project already runs on
   AWS account `836533914754` in `ap-south-1`; the same IAM and region discipline already used for
   Textract/Bedrock/S3 applies. This is the strongest answer to the privacy and residency
   questions the client has already asked (`docs/12-model-access-and-residency.md`).
2. SNS is on the AWS HIPAA-eligible list and the DPA/BAA relationship already exists at account level
   (to verify before relying on it).
3. One service covers India, EU and US, which none of the cheaper India-only options do.
4. The adapter keeps the choice reversible: if India volume makes cost matter, add an MSG91 adapter
   for `+91` destinations only (route by country code) without touching callers.

What it does not solve, and the user should accept knowingly: weak per-message receipts (CloudWatch
logs, not a webhook) and a manual DLT process. If the client needs per-message delivery proof in the
product (not just for the card), **Twilio** is the stronger runner-up for receipts and tooling and
**MSG91** the cheaper one for India. This is a judgement; the prices behind it are unverified.

## 6. Env names the SMS work will add (names only)

Provider-neutral: `SMS_PROVIDER`, `SMS_SENDER_ID`, `SMS_QUIET_HOURS_START`, `SMS_QUIET_HOURS_END`, `SMS_DEFAULT_COUNTRY`.
SNS: `AWS_REGION` (already exists), `SMS_SNS_SPEND_LIMIT_USD` (documentation only; the real limit lives in AWS),
`SMS_DLT_ENTITY_ID`, `SMS_DLT_TEMPLATE_ID_<KEY>` (one per template).
Twilio (if chosen instead): `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` (already declared in booking config, unused;
the SMS sender would live in user-provider, so these would move or be duplicated).
No values are written here. Secrets go in the box `.env` and never in either repo.

## 7. What "one delivered message verified" needs (Waiting on the user)

The acceptance for the card is one real SMS, to a real handset, with the delivery state seen. That needs
things only the user can supply:

1. **A real phone number** the user is willing to receive a test message on, in E.164 format, plus
   their agreement that it is stored (encrypted) in a dev profile and may appear in the carrier's logs.
   An agent must not pick a number.
2. **Decision on the carrier** (section 5) and the countries in scope for the pilot (India only, or EU/US too).
3. **Account creation / enabling** by a person with authority: for SNS, SMS settings in the project
   AWS account (an AWS change); for any other carrier, a new business account and KYC.
4. **Billing approval**: a spend cap for the proof (small, for example a few messages; the amount is the user's call), and
   who owns the recurring bill.
5. **India only: DLT registration** by Milan with company documents. Until the header and template
   are approved, an India number will not receive anything, whatever the API says. Lead time uncertain (section 3).
   A non-India test number avoids this for the first proof.
6. **Sandbox exit or a verified destination**: SNS sandbox and Twilio trial both allow only verified destinations;
   verifying the user's own phone is enough for the proof.
7. **Opt-in wording** for the test, even for a dev profile, so the behaviour proved is the behaviour shipped.
8. **A decision on delivered vs accepted**: if "delivered" means the carrier's delivery receipt, SNS needs delivery
   status logging enabled and someone to read CloudWatch; if it means "arrived on the handset, seen by the user",
   the user's confirmation is the evidence. State which one is the bar.
9. **The adapter** (Vishal): `SmsService`, E.164 validation, verified-target gate, receipt handling. That is
   build work outside this document, and not scheduled as a Trello card.

Suggested proof sequence once the above is in hand: add the user's phone as an SMS target on a dev profile ->
verify it (code by SMS) -> call `/internal/notify/profile` with `channel: sms` and a generic body ->
check `notification_log` shows `sent` with a provider message id -> user confirms receipt -> record the
carrier's receipt state. No PHI in the body.

## 8. Decisions needed from the user

1. Carrier: accept SNS as the recommendation, or choose another.
2. Countries in scope for the pilot (drives DLT, 10DLC and price).
3. Whether SMS is allowed to carry anything beyond a generic "open the app" prompt (recommended: no).
4. Opt-in model: dependent self-confirms by code (needs the verified-consent work) or account holder attests (today's model).
5. Quiet hours policy and which alerts are exempt (acute red flags only?).
6. Who owns the carrier account and the bill; the proof-of-delivery spend cap.
7. A real phone number for the proof, and who does the DLT registration if India.
8. Whether to add a `delivered` status and a provider-message-id column (a migration), or keep it in `metadata` for now.
9. Whether this card builds the adapter, or only chooses the carrier and leaves the build to a Vishal card (the adapter is not on any Trello card today).
