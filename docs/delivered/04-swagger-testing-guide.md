# Swagger Testing Guide

Interactive API testing via the Gateway's aggregated Swagger UI — no curl or Postman required.

**Primary Swagger URL:** http://localhost:4001/docs

This UI combines Auth + User/Provider endpoints in one place. Login once, test everything.

---

## Prerequisites

Start all three services:

```bash
set -a && source .env && set +a
bun run apps/auth-service/src/index.ts > /tmp/auth.log 2>&1 &
bun run apps/user-provider-service/src/index.ts > /tmp/user-provider.log 2>&1 &
bun run apps/gateway/src/index.ts > /tmp/gateway.log 2>&1 &
```

Verify: `curl http://localhost:4001/health` — both auth and user-provider should show `healthy`.

---

## How to Authenticate in Swagger

1. Open http://localhost:4001/docs
2. Call `POST /api/v1/auth/login` → copy the `accessToken` from the response
3. Click **Authorize** (lock icon, top right)
4. Select **BearerAuth**, paste the token (no `Bearer ` prefix), click **Authorize**
5. All subsequent calls in that tab carry the token automatically

Re-authorize whenever you get a new token (after refresh or re-login).

---

## Week 4 Full Demo Flow

Complete provider onboarding journey — from registration to admin approval.

---

### Phase 1 — Authentication

#### Step 1: Login as Provider

`POST /api/v1/auth/login`

```json
{
  "email": "dr.demo@longeny.com",
  "password": "Demo@12345"
}
```

Expected: **200** — copy `accessToken`. Authorize Swagger with it.

---

#### Step 2: Verify Token

`POST /api/v1/auth/verify-token`

```json
{ "token": "<paste_access_token>" }
```

Expected: **200** — `data.valid: true`, role shows `provider`.

---

### Phase 2 — Provider Registration

#### Step 3: Register Provider Profile

`POST /api/v1/providers/register`

```json
{
  "businessName": "Dr. Demo Clinic",
  "displayName": "Dr. Demo",
  "bio": "General physician with 10 years of experience.",
  "practiceType": "individual",
  "yearsExperience": 10,
  "consultationFee": 500,
  "currency": "INR",
  "sessionFormats": ["online"],
  "isAcceptingClients": true
}
```

Expected: **201** — provider created with `status: "pending_verification"`.

---

#### Step 4: View Own Profile

`GET /api/v1/providers/me`

Expected: **200** — full provider profile.

---

### Phase 3 — Physician Onboarding (12 sections)

#### Step 5: Initialize Onboarding

`POST /api/v1/providers/me/onboarding/init`

No body required.

Expected: **201** — onboarding record created, all sections at `not_started`.

---

#### Step 6: Check Progress

`GET /api/v1/providers/me/onboarding/progress`

Expected: **200** — `completed_sections: 0`, `total_sections: 12`.

---

#### Step 7: Save Basic Identity (Section 1)

`PUT /api/v1/providers/me/onboarding/sections/basic_identity`

```json
{
  "mark_complete": true,
  "data": {
    "full_legal_name": "Dr. Demo Provider",
    "display_name": "Dr. Demo",
    "gender": "male",
    "date_of_birth": "1985-06-15",
    "nationality": "Indian",
    "mobile_number": "+919876543210",
    "email": "dr.demo@longeny.com",
    "current_city": "Mumbai",
    "state": "Maharashtra",
    "country": "India",
    "profile_photo_url": "https://placeholder.com/photo.jpg"
  }
}
```

Expected: **200** — `status: "completed"`. Progress updates to 1/12.

---

#### Step 8: Save Professional Credentials (Section 2)

`PUT /api/v1/providers/me/onboarding/sections/professional_credentials`

```json
{
  "mark_complete": true,
  "data": {
    "primary_degree": "MBBS",
    "specialty": "General Medicine",
    "university": "Mumbai University",
    "year_of_graduation": 2010,
    "years_of_experience": 10,
    "current_practice_type": "Private Practice",
    "current_organization": "Demo Clinic"
  }
}
```

---

#### Step 9: Save License Verification (Section 3)

`PUT /api/v1/providers/me/onboarding/sections/license_verification`

```json
{
  "mark_complete": true,
  "data": {
    "medical_registration_number": "MH-2010-12345",
    "licensing_council": "Maharashtra Medical Council",
    "registration_country": "India",
    "registration_state": "Maharashtra",
    "license_valid_till": "2027-12-31",
    "govt_id_proof_url": "https://placeholder.com/id.jpg",
    "address_proof_url": "https://placeholder.com/address.jpg",
    "pan_tax_id": "ABCDE1234F"
  }
}
```

---

#### Step 10: Save Practice Services (Section 4)

`PUT /api/v1/providers/me/onboarding/sections/practice_services`

```json
{
  "mark_complete": true,
  "data": {
    "consultation_modes": ["video", "chat"],
    "initial_consultation_fee": 500,
    "followup_consultation_fee": 300,
    "available_duration_minutes": 30,
    "languages_spoken": ["English", "Hindi"],
    "areas_of_expertise": ["Diabetes", "Hypertension"],
    "conditions_treated": ["Type 2 Diabetes", "Hypertension"],
    "teleconsult_available": true
  }
}
```

---

#### Steps 11–16: Complete Remaining Sections

Save each section with `mark_complete: true`:

| Section | Key |
|---------|-----|
| Scheduling Setup | `scheduling_setup` |
| Marketplace Profile | `marketplace_profile` |
| Banking & Commercial | `banking_commercial` |
| Platform Readiness | `platform_readiness` |
| Document Capability | `document_capability` |
| Trust Layer | `trust_layer` |

See [07-provider-onboarding-api.md](./07-provider-onboarding-api.md) for full request bodies.

---

#### Step 17: Save Compliance Consents (Section 10) — all 15 required

`PUT /api/v1/providers/me/onboarding/sections/compliance_consents`

```json
{
  "mark_complete": true,
  "data": [
    { "consent_key": "platform_terms", "granted": true },
    { "consent_key": "privacy_policy", "granted": true },
    { "consent_key": "telemedicine_guidelines", "granted": true },
    { "consent_key": "store_profile_data", "granted": true },
    { "consent_key": "store_consultation_records", "granted": true },
    { "consent_key": "receive_bookings", "granted": true },
    { "consent_key": "payout_processing", "granted": true },
    { "consent_key": "platform_communications", "granted": true },
    { "consent_key": "review_ratings_display", "granted": true },
    { "consent_key": "credential_verification", "granted": true },
    { "consent_key": "fraud_kyc_screening", "granted": true },
    { "consent_key": "service_fee_commission", "granted": true },
    { "consent_key": "cancellation_refund_policies", "granted": true },
    { "consent_key": "response_time_obligations", "granted": true },
    { "consent_key": "code_of_conduct", "granted": true }
  ]
}
```

---

#### Step 18: Save Legal Declarations (Section 11) — all 6 required

`PUT /api/v1/providers/me/onboarding/sections/legal_declarations`

```json
{
  "mark_complete": true,
  "data": [
    { "declaration_key": "valid_medical_license", "declared": true },
    { "declaration_key": "accurate_information", "declared": true },
    { "declaration_key": "professional_standards", "declared": true },
    { "declaration_key": "comply_local_laws", "declared": true },
    { "declaration_key": "no_patient_data_misuse", "declared": true },
    { "declaration_key": "understand_violations_suspension", "declared": true }
  ]
}
```

---

#### Step 19: Submit for Review

`POST /api/v1/providers/me/onboarding/submit`

No body. All 12 sections must be `completed` first.

Expected: **200** — `status: "submitted"`.

---

### Phase 4 — Admin Review

Re-authorize Swagger with the admin token:

`POST /api/v1/auth/login` → `{ "email": "admin@longeny.com", "password": "Admin@12345" }` → copy token → Authorize.

---

#### Step 20: View Provider's Onboarding

`GET /api/v1/admin/onboarding/<providerId>`

Expected: **200** — full onboarding record with all 12 sections.

---

#### Step 21: Get Verification Checklist

`GET /api/v1/admin/onboarding/<providerId>/checks`

Expected: **200** — 10 checklist items, all `is_checked: false`.

---

#### Step 22: Tick Verification Checks

`PUT /api/v1/admin/onboarding/<providerId>/checks`

```json
{ "check_key": "credential_verified", "is_checked": true, "notes": "MBBS verified via MMC portal" }
```

Repeat for all 10 checks:

| Check Key |
|-----------|
| `credential_verified` |
| `license_verified` |
| `identity_verified` |
| `banking_verified` |
| `profile_reviewed` |
| `fees_confirmed` |
| `availability_confirmed` |
| `documents_reviewed` |
| `compliance_confirmed` |
| `admin_activated` |

---

#### Step 23: Approve Provider

`PUT /api/v1/admin/onboarding/<providerId>/status`

```json
{
  "status": "approved",
  "reviewerNotes": "All documents verified. Provider approved."
}
```

Expected: **200** — onboarding `status: "approved"`, provider `status: "verified"`.

---

#### Step 24: Confirm Edit Guards

Switch back to provider token. Try editing a submitted/approved section:

`PUT /api/v1/providers/me/onboarding/sections/basic_identity`

Expected: **409 CONFLICT** — `Cannot edit sections in approved state`.

---

## Edge Cases to Test

| Scenario | How |
|----------|-----|
| Partial save | `mark_complete: false` — saves data, status = `in_progress` |
| Submit with incomplete sections | Attempt submit before all 12 done → 409 |
| Edit after submit | Try PUT section after submit → 409 |
| Missing consent key | Omit one consent from the 15 → 400 validation error |
| Wrong section key | `PUT /sections/invalid_key` → 400 |

---

## Service-Specific Swagger

| Service | URL | Use for |
|---------|-----|---------|
| Gateway (all) | http://localhost:4001/docs | Primary — use this |
| Auth only | http://localhost:4002/docs | Auth debugging |
| User/Provider only | http://localhost:4003/docs | Provider/onboarding debugging |
