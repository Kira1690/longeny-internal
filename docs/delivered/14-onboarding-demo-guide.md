# Physician Onboarding — Full Demo Script

**Covers:** Week 4 (12-section form + admin workflow) + Week 5 (S3 uploads + super_admin + availability)
**Swagger UI:** http://localhost:4001/docs
**Updated:** 2026-05-07

---

## 1. Start Services

```bash
# Infrastructure
docker start longeny-postgres longeny-redis

# Auth Service — port 4002
cd apps/auth-service
AUTH_DATABASE_URL="$AUTH_DATABASE_URL" \
JWT_ACCESS_SECRET="$JWT_ACCESS_SECRET" \
JWT_REFRESH_SECRET="$JWT_REFRESH_SECRET" \
AUTH_SERVICE_PORT=4002 \
REDIS_PORT=6380 \
bun run dev &

# User-Provider Service — port 4003
cd apps/user-provider-service
CORE_DATABASE_URL="$CORE_DATABASE_URL" \
JWT_ACCESS_SECRET="$JWT_ACCESS_SECRET" \
USER_PROVIDER_SERVICE_PORT=4003 \
REDIS_PORT=6380 \
S3_UPLOADS_BUCKET="longeny-uploads-836533914754" \
AWS_REGION="ap-south-1" \
AWS_ACCESS_KEY_ID="$AWS_ACCESS_KEY_ID" \
AWS_SECRET_ACCESS_KEY="$AWS_SECRET_ACCESS_KEY" \
KMS_KEY_ID="" \
bun run dev &

# Gateway — port 4001
cd apps/gateway
GATEWAY_PORT=4001 \
AUTH_SERVICE_URL="http://localhost:4002" \
USER_PROVIDER_SERVICE_URL="http://localhost:4003" \
BOOKING_SERVICE_URL="http://localhost:3003" \
AI_CONTENT_SERVICE_URL="http://localhost:3004" \
PAYMENT_SERVICE_URL="http://localhost:3005" \
HMAC_SECRET="dev-hmac-secret" \
JWT_ACCESS_SECRET="$JWT_ACCESS_SECRET" \
bun run dev &
```

Open: **http://localhost:4001/docs**

---

## 1b. Reset Demo Data (run before each demo)

```bash
PGPASSWORD=$DB_PASSWORD psql -h localhost -p 5434 -U longeny -d longeny_core -c "
DELETE FROM provider_admin_checks WHERE provider_id = 'de06b17d-3c99-43ab-bb5e-b3d601af02d3';
DELETE FROM provider_onboarding WHERE provider_id = 'de06b17d-3c99-43ab-bb5e-b3d601af02d3';
DELETE FROM availability_overrides WHERE provider_id = 'de06b17d-3c99-43ab-bb5e-b3d601af02d3';
DELETE FROM availability_rules WHERE provider_id = 'de06b17d-3c99-43ab-bb5e-b3d601af02d3';
UPDATE providers SET status = 'pending' WHERE id = 'de06b17d-3c99-43ab-bb5e-b3d601af02d3';
"
```

> This clears dr.demo's onboarding, checks, availability, and resets provider status to pending. Safe to run multiple times.

---

## 2. Credentials

| Role | Email | Password |
|------|-------|----------|
| Provider | `dr.demo@longeny.com` | `Demo@12345` |
| Admin | `admin@longeny.com` | `Admin@12345` |
| Super Admin | `superadmin@longeny.com` | `SuperAdmin123!@#` |

> Local dev: `admin@longeny.com` is assigned `super_admin` role, so one account works for both steps.

---

## 3. Authenticate in Swagger

1. Find `POST /api/v1/auth/login` → Test Request → paste body → Execute → copy `accessToken`
2. Click lock icon → **BearerAuth** → paste token → Apply
3. Token expires in 15 min. Use `POST /api/v1/auth/refresh` with `{"refreshToken":"..."}` to renew.

---

## STEP A — Login as Provider

**`POST /api/v1/auth/login`**

```json
{
  "email": "dr.demo@longeny.com",
  "password": "Demo@12345"
}
```

Set the `accessToken` in Swagger Authentication.

---

## STEP 1 — Initialize Onboarding

**`POST /api/v1/providers/me/onboarding/init`** — no body

Expected response:
```json
{
  "success": true,
  "data": {
    "status": "draft",
    "completed_sections": 0,
    "total_sections": 12,
    "provider_id": "<uuid>"
  }
}
```

> **Save the `provider_id` UUID** — you'll need it for the admin steps.
> Calling this again returns the same record (idempotent).

---

## STEP 2 — Check Progress

**`GET /api/v1/providers/me/onboarding/progress`** — no params

All 12 sections show `"not_started"`.

---

## STEP 3 — Get S3 Upload URLs (for document fields)

Before saving sections that contain file URLs, get a presigned upload URL for each file.

**`POST /api/v1/providers/me/onboarding/upload-url`**

For government ID:
```json
{
  "field_name": "govt_id_proof_url",
  "content_type": "application/pdf"
}
```

For address proof:
```json
{
  "field_name": "address_proof_url",
  "content_type": "application/pdf"
}
```

For profile photo:
```json
{
  "field_name": "profile_photo_url",
  "content_type": "image/jpeg"
}
```

For insurance proof:
```json
{
  "field_name": "insurance_proof_url",
  "content_type": "application/pdf"
}
```

Each response:
```json
{
  "success": true,
  "data": {
    "upload_url": "https://longeny-uploads-836533914754.s3.ap-south-1.amazonaws.com/providers/.../govt_id_proof_url/abc.pdf?X-Amz-Signature=...",
    "public_url": "https://longeny-uploads-836533914754.s3.ap-south-1.amazonaws.com/providers/.../govt_id_proof_url/abc.pdf",
    "key": "providers/{id}/documents/govt_id_proof_url/abc.pdf",
    "expires_in": 900
  }
}
```

**What to do:**
1. Call this endpoint for each document field → get `upload_url` + `public_url`
2. Upload the file to S3:
   ```bash
   curl -X PUT "<upload_url>" \
     -H "Content-Type: image/jpeg" \
     -H "x-amz-server-side-encryption: aws:kms" \
     --data-binary @photo.jpg
   ```
   > The `x-amz-server-side-encryption: aws:kms` header is **required** — presigned URL was signed with it.
3. Use the `public_url` value when filling in the section fields below

**For the demo (no real files):** You can skip the actual upload and just use the `public_url` values in section fields — the onboarding form accepts any URL string. The upload-url endpoint proves the S3 integration works. Admin document viewing will work only if files were actually uploaded.

**Allowed field_name values:** `profile_photo_url`, `govt_id_proof_url`, `address_proof_url`, `insurance_proof_url`

**Allowed content_type values:** `image/jpeg`, `image/png`, `image/webp`, `application/pdf`

---

## STEP 4 — Fill All 12 Sections

Use `PUT /api/v1/providers/me/onboarding/sections/{section}` for each.

- `"mark_complete": false` → partial save, status = `in_progress` (no required field validation)
- `"mark_complete": true` → full save, validates all required fields, status = `completed`

---

### Section 1: `basic_identity`

**`PUT /api/v1/providers/me/onboarding/sections/basic_identity`**

```json
{
  "data": {
    "full_legal_name": "Dr. Priya Sharma",
    "display_name": "Dr. Priya",
    "gender": "female",
    "date_of_birth": "1985-03-15",
    "nationality": "Indian",
    "mobile_number": "+919876543210",
    "email": "priya@clinic.com",
    "current_city": "Mumbai",
    "state": "Maharashtra",
    "country": "India",
    "profile_photo_url": "https://longeny-uploads-836533914754.s3.ap-south-1.amazonaws.com/providers/.../profile_photo_url/photo.jpg"
  },
  "mark_complete": true
}
```

Expected: `"status": "completed"`

---

### Section 2: `professional_credentials`

**`PUT /api/v1/providers/me/onboarding/sections/professional_credentials`**

```json
{
  "data": {
    "primary_degree": "MBBS",
    "specialty": "Neurology",
    "university": "AIIMS Delhi",
    "year_of_graduation": 2010,
    "years_of_experience": 14,
    "current_practice_type": "Hospital & Private Practice",
    "current_organization": "Bombay Hospital",
    "super_specialty": "Headache Disorders",
    "additional_certifications": ["DM Neurology", "Fellowship in Epilepsy"],
    "functional_medicine_cert": "IFM Certified Practitioner"
  },
  "mark_complete": true
}
```

---

### Section 3: `license_verification`

**`PUT /api/v1/providers/me/onboarding/sections/license_verification`**

```json
{
  "data": {
    "medical_registration_number": "MH-2010-45678",
    "licensing_council": "Maharashtra Medical Council",
    "registration_country": "India",
    "registration_state": "Maharashtra",
    "license_valid_till": "2028-12-31",
    "govt_id_proof_url": "https://longeny-uploads-836533914754.s3.ap-south-1.amazonaws.com/providers/.../govt_id_proof_url/govtid.pdf",
    "address_proof_url": "https://longeny-uploads-836533914754.s3.ap-south-1.amazonaws.com/providers/.../address_proof_url/addr.pdf",
    "pan_tax_id": "ABCDE1234F",
    "gst_number": "27ABCDE1234F1Z5",
    "malpractice_insurance_status": "Active",
    "insurance_proof_url": "https://longeny-uploads-836533914754.s3.ap-south-1.amazonaws.com/providers/.../insurance_proof_url/insurance.pdf"
  },
  "mark_complete": true
}
```

> `pan_tax_id` is **required** — common mistake to omit it.
> Replace the `public_url` values with actual S3 URLs from Step 3.

---

### Section 4: `practice_services`

**`PUT /api/v1/providers/me/onboarding/sections/practice_services`**

```json
{
  "data": {
    "consultation_modes": ["online", "offline"],
    "initial_consultation_fee": 1500,
    "followup_consultation_fee": 800,
    "available_duration_minutes": 30,
    "languages_spoken": ["English", "Hindi", "Marathi"],
    "areas_of_expertise": ["Headache Disorders", "Epilepsy", "Stroke", "Neurodegenerative"],
    "conditions_treated": ["Migraine", "Tension Headache", "Vertigo", "Epilepsy", "Parkinson's"],
    "teleconsult_available": true,
    "in_person_address": "Bombay Hospital, Marine Lines, Mumbai 400020"
  },
  "mark_complete": true
}
```

> `consultation_modes` must be `"online"` or `"offline"` — **not** `"video"` or `"chat"`.

---

### Section 5: `scheduling_setup`

**`PUT /api/v1/providers/me/onboarding/sections/scheduling_setup`**

```json
{
  "data": {
    "available_days": ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday"],
    "available_hours_start": "09:00",
    "available_hours_end": "17:00",
    "timezone": "Asia/Kolkata",
    "slot_duration_minutes": 30,
    "max_appointments_per_day": 16,
    "holiday_rules": "Closed on national holidays and Sundays",
    "calendar_integration": "Google Calendar"
  },
  "mark_complete": true
}
```

---

### Section 6: `marketplace_profile`

**`PUT /api/v1/providers/me/onboarding/sections/marketplace_profile`**

```json
{
  "data": {
    "short_bio": "Senior neurologist with 14 years of experience specializing in headache disorders, epilepsy, and stroke management.",
    "why_patients_choose_me": "I take a holistic, patient-centered approach. I spend quality time understanding each patient's lifestyle, triggers, and concerns before prescribing.",
    "profile_headline": "Senior Neurologist | Headache & Epilepsy Specialist | 14 Years Experience",
    "special_focus_areas": ["Chronic Migraine Management", "Drug-Resistant Epilepsy", "Stroke Rehabilitation"],
    "profile_photo_url": "https://longeny-uploads-836533914754.s3.ap-south-1.amazonaws.com/providers/.../profile_photo_url/photo.jpg",
    "languages": ["English", "Hindi", "Marathi"],
    "long_bio": "Dr. Priya Sharma is a board-certified neurologist at Bombay Hospital, Mumbai. MBBS and DM Neurology from AIIMS Delhi with 14 years of clinical experience.",
    "intro_video_url": "https://longeny-uploads-836533914754.s3.ap-south-1.amazonaws.com/providers/.../intro.mp4"
  },
  "mark_complete": true
}
```

---

### Section 7: `banking_commercial`

**`PUT /api/v1/providers/me/onboarding/sections/banking_commercial`**

```json
{
  "data": {
    "legal_entity_name": "Dr. Priya Sharma Medical Services",
    "bank_account_name": "Dr. Priya Sharma",
    "bank_account_number": "1234567890123456",
    "ifsc_routing_code": "HDFC0001234",
    "bank_name": "HDFC Bank",
    "payout_email": "priya.billing@clinic.com",
    "invoice_name": "Dr. Priya Sharma Medical Services",
    "tax_preference": "GST Registered - 18%",
    "upi_id": "priya@hdfcbank"
  },
  "mark_complete": true
}
```

---

### Section 8: `platform_readiness`

**`PUT /api/v1/providers/me/onboarding/sections/platform_readiness`**

```json
{
  "data": {
    "internet_stable": true,
    "device_ready": true,
    "camera_audio_ready": true,
    "can_issue_digital_docs": true,
    "can_use_dashboard": true,
    "sla_accepted": true
  },
  "mark_complete": true
}
```

> All 6 fields are **required** and must be `true`.

---

### Section 9: `document_capability`

**`PUT /api/v1/providers/me/onboarding/sections/document_capability`**

```json
{
  "data": {
    "can_issue_prescription": true,
    "can_review_reports": true,
    "can_upload_notes": true,
    "can_issue_nutrition_plan": false,
    "can_issue_training_plan": false
  },
  "mark_complete": true
}
```

---

### Section 10: `compliance_consents`

**`PUT /api/v1/providers/me/onboarding/sections/compliance_consents`**

> Must be an **array** of consent objects — not a flat key-value map.
> Server automatically adds `granted_at` timestamp to each item.

```json
{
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
  ],
  "mark_complete": true
}
```

---

### Section 11: `legal_declarations`

**`PUT /api/v1/providers/me/onboarding/sections/legal_declarations`**

> Must be an **array** of declaration objects — not a flat key-value map.
> Server automatically adds `declared_at` timestamp to each item.

```json
{
  "data": [
    { "declaration_key": "valid_medical_license", "declared": true },
    { "declaration_key": "accurate_information", "declared": true },
    { "declaration_key": "professional_standards", "declared": true },
    { "declaration_key": "comply_local_laws", "declared": true },
    { "declaration_key": "no_patient_data_misuse", "declared": true },
    { "declaration_key": "understand_violations_suspension", "declared": true }
  ],
  "mark_complete": true
}
```

---

### Section 12: `trust_layer`

**`PUT /api/v1/providers/me/onboarding/sections/trust_layer`**

```json
{
  "data": {
    "awards": ["Best Neurologist Award 2023 - IMA Mumbai", "Excellence in Telemedicine 2024"],
    "publications": ["Migraine Management in Indian Population - JAPI 2022"],
    "testimonials": ["Dr. Sharma changed my life. My chronic migraines are finally under control. — Rahul M."],
    "google_review_link": "https://g.co/kgs/example-dr-sharma",
    "media_mentions": ["Featured in Times Health - Top 50 Neurologists in India 2024"]
  },
  "mark_complete": true
}
```

> All fields in `trust_layer` are optional. You can also submit `{"data": {}, "mark_complete": true}`.

---

## STEP 5 — Verify 12/12 Complete

**`GET /api/v1/providers/me/onboarding/progress`**

Expected:
```json
{
  "success": true,
  "data": {
    "status": "draft",
    "completed_sections": 12,
    "total_sections": 12,
    "sections": {
      "basic_identity": "completed",
      "professional_credentials": "completed",
      "license_verification": "completed",
      "practice_services": "completed",
      "scheduling_setup": "completed",
      "marketplace_profile": "completed",
      "banking_commercial": "completed",
      "platform_readiness": "completed",
      "document_capability": "completed",
      "compliance_consents": "completed",
      "legal_declarations": "completed",
      "trust_layer": "completed"
    }
  }
}
```

---

## STEP 6 — Submit for Review

**`POST /api/v1/providers/me/onboarding/submit`** — no body

Expected:
```json
{
  "success": true,
  "data": {
    "status": "submitted",
    "submitted_at": "2026-05-06T..."
  }
}
```

> After this: trying to edit any section returns **409 CONFLICT** `"Cannot edit sections in submitted state"`.

---

## STEP 7 — Set Availability (optional, any time after init)

**`PUT /api/v1/providers/me/availability`**

> Body uses **camelCase** keys: `dayOfWeek`, `startTime`, `endTime`.

```json
{
  "rules": [
    { "dayOfWeek": "monday",    "startTime": "09:00", "endTime": "17:00", "isAvailable": true },
    { "dayOfWeek": "tuesday",   "startTime": "09:00", "endTime": "17:00", "isAvailable": true },
    { "dayOfWeek": "wednesday", "startTime": "10:00", "endTime": "16:00", "isAvailable": true },
    { "dayOfWeek": "thursday",  "startTime": "09:00", "endTime": "17:00", "isAvailable": true },
    { "dayOfWeek": "friday",    "startTime": "09:00", "endTime": "13:00", "isAvailable": true }
  ]
}
```

**View your schedule:**
`GET /api/v1/providers/me/availability`

**Block a specific date:**
`POST /api/v1/providers/me/availability/overrides`
```json
{
  "date": "2026-05-15",
  "isBlocked": true,
  "reason": "Conference"
}
```

**See available slots for a date (public):**
`GET /api/v1/providers/de06b17d-3c99-43ab-bb5e-b3d601af02d3/slots?date=2026-05-12`

---

## STEP B — Switch to Admin

**`POST /api/v1/auth/login`**

```json
{
  "email": "admin@longeny.com",
  "password": "Admin@12345"
}
```

Set the new `accessToken` in Swagger Authentication.

> **Provider ID for demo:** `de06b17d-3c99-43ab-bb5e-b3d601af02d3`
> This is dr.demo@longeny.com's provider UUID. Use this in all admin endpoints below.
> (In production, you get this from the `POST /init` response in Step 1.)

---

## STEP 8 — List All Providers (admin dashboard)

**`GET /api/v1/admin/onboarding`**

Returns all providers with onboarding status. This is the admin's entry point — pick a provider to review.

Optional query params:
- `?status=submitted` — only providers awaiting review
- `?status=approved` — already approved
- `?status=draft` — not yet submitted
- `?page=1&limit=20` — pagination

Expected:
```json
{
  "success": true,
  "data": [
    {
      "provider_id": "de06b17d-3c99-43ab-bb5e-b3d601af02d3",
      "business_name": "Dr. Demo Clinic",
      "display_name": "Dr. Demo",
      "provider_status": "pending",
      "first_name": "Priya",
      "last_name": "Sharma",
      "email": "dr.demo@longeny.com",
      "onboarding_status": "submitted",
      "completed_sections": 12,
      "total_sections": 12,
      "submitted_at": "2026-05-07T...",
      "reviewed_at": null
    }
  ],
  "pagination": { "page": 1, "limit": 20, "total": 1, "totalPages": 1 }
}
```

> **Copy the `provider_id`** from the list to use in all admin endpoints below.

---

## STEP 8a — View Provider Onboarding Detail

**`GET /api/v1/admin/onboarding/de06b17d-3c99-43ab-bb5e-b3d601af02d3`**

Returns full onboarding record with all 12 sections and their data.

---

## STEP 8b — View Uploaded Documents (presigned GET URLs)

**`GET /api/v1/admin/onboarding/de06b17d-3c99-43ab-bb5e-b3d601af02d3/documents`**

Returns presigned GET URLs for every document the provider uploaded. Admin opens `view_url` in browser to view/download.

Expected:
```json
{
  "success": true,
  "data": {
    "provider_id": "de06b17d-3c99-43ab-bb5e-b3d601af02d3",
    "documents": [
      {
        "field": "profile_photo_url",
        "section": "basic_identity",
        "public_url": "https://longeny-uploads-836533914754.s3...",
        "view_url": "https://longeny-uploads-836533914754.s3...?X-Amz-Signature=..."
      },
      {
        "field": "govt_id_proof_url",
        "section": "license_verification",
        "public_url": "https://...",
        "view_url": "https://...?X-Amz-Signature=..."
      },
      {
        "field": "address_proof_url",
        "section": "license_verification",
        "public_url": "https://...",
        "view_url": "https://...?X-Amz-Signature=..."
      },
      {
        "field": "insurance_proof_url",
        "section": "license_verification",
        "public_url": "https://...",
        "view_url": "https://...?X-Amz-Signature=..."
      },
      {
        "field": "profile_photo_url",
        "section": "marketplace_profile",
        "public_url": "https://...",
        "view_url": "https://...?X-Amz-Signature=..."
      }
    ],
    "expires_in": 900
  }
}
```

> `view_url` expires in 15 minutes. Call again to get fresh URLs.
> Admin opens `view_url` in browser → views the actual file (photo, PDF, etc.)

---

## STEP 9 — Get Admin Verification Checks

**`GET /api/v1/admin/onboarding/de06b17d-3c99-43ab-bb5e-b3d601af02d3/checks`**

Auto-creates 10 checks on first call. Expected:
```json
{
  "success": true,
  "data": [
    { "check_key": "credential_verified",  "is_checked": false, "checked_by": null },
    { "check_key": "license_verified",     "is_checked": false, "checked_by": null },
    { "check_key": "identity_verified",    "is_checked": false, "checked_by": null },
    { "check_key": "banking_verified",     "is_checked": false, "checked_by": null },
    { "check_key": "profile_reviewed",     "is_checked": false, "checked_by": null },
    { "check_key": "fees_confirmed",       "is_checked": false, "checked_by": null },
    { "check_key": "availability_confirmed","is_checked": false, "checked_by": null },
    { "check_key": "documents_reviewed",   "is_checked": false, "checked_by": null },
    { "check_key": "compliance_confirmed", "is_checked": false, "checked_by": null },
    { "check_key": "admin_activated",      "is_checked": false, "checked_by": null }
  ]
}
```

---

## STEP 10 — Tick All 10 Admin Checks

**`PUT /api/v1/admin/onboarding/de06b17d-3c99-43ab-bb5e-b3d601af02d3/checks`**

Run each one:

```json
{ "check_key": "credential_verified", "is_checked": true, "notes": "Verified via NMC registry" }
```
```json
{ "check_key": "license_verified", "is_checked": true, "notes": "MMC registration confirmed valid till 2028" }
```
```json
{ "check_key": "identity_verified", "is_checked": true, "notes": "Aadhaar and address proof match" }
```
```json
{ "check_key": "banking_verified", "is_checked": true, "notes": "HDFC account verified via penny drop" }
```
```json
{ "check_key": "profile_reviewed", "is_checked": true, "notes": "Bio and credentials are professional" }
```
```json
{ "check_key": "fees_confirmed", "is_checked": true, "notes": "Fee structure within platform guidelines" }
```
```json
{ "check_key": "availability_confirmed", "is_checked": true, "notes": "Schedule confirmed" }
```
```json
{ "check_key": "documents_reviewed", "is_checked": true, "notes": "All uploaded documents reviewed" }
```
```json
{ "check_key": "compliance_confirmed", "is_checked": true, "notes": "All 15 consents and 6 declarations present" }
```
```json
{ "check_key": "admin_activated", "is_checked": true, "notes": "Provider cleared for activation" }
```

Each response shows `is_checked: true`, `checked_by: <admin UUID>`, `checked_at: <timestamp>`.

> **Note:** Regular `admin` role can view and tick checks but **cannot approve**. Trying to approve as `admin` returns **403 FORBIDDEN**.

---

## STEP C — Switch to Super Admin (for approval)

> On local dev, `admin@longeny.com` already has `super_admin` role — you can skip this login and keep using the same token from Step B.

**`POST /api/v1/auth/login`**

```json
{
  "email": "superadmin@longeny.com",
  "password": "SuperAdmin123!@#"
}
```

Set the new `accessToken` in Swagger Authentication.

> **Credentials:**
> - Super Admin: `superadmin@longeny.com` / `SuperAdmin123!@#`
> - Or keep using Admin token (local dev has super_admin role on admin account)
> **Provider ID:** `de06b17d-3c99-43ab-bb5e-b3d601af02d3`

---

## STEP 11a — Super Admin Reviews Before Approving

Before approving, the super admin reviews the full onboarding data, uploaded documents, and admin checks.

**View full onboarding:**
**`GET /api/v1/admin/onboarding/de06b17d-3c99-43ab-bb5e-b3d601af02d3`**

> Returns all 12 sections with data. Super admin reviews provider's credentials, banking details, compliance consents, etc.

**View uploaded documents:**
**`GET /api/v1/admin/onboarding/de06b17d-3c99-43ab-bb5e-b3d601af02d3/documents`**

> Returns presigned GET URLs for all uploaded files. Super admin opens each `view_url` in browser to verify the actual govt ID, address proof, insurance proof, and profile photo.

**View admin verification checks:**
**`GET /api/v1/admin/onboarding/de06b17d-3c99-43ab-bb5e-b3d601af02d3/checks`**

> Shows all 10 checks and which admin verified each one. Super admin confirms all checks are ticked before proceeding with approval.

---

## STEP 11b — Approve Provider

**`PUT /api/v1/admin/onboarding/de06b17d-3c99-43ab-bb5e-b3d601af02d3/status`**

```json
{
  "status": "approved",
  "reviewer_notes": "All credentials verified. Provider cleared for activation."
}
```

Expected:
```json
{
  "success": true,
  "data": {
    "status": "approved",
    "reviewed_at": "2026-05-06T..."
  }
}
```

**What happens on approval:**
- `provider_onboarding.status` → `approved`
- `providers.status` → `verified` (provider is now live)

**To reject instead:**
```json
{
  "status": "rejected",
  "reviewer_notes": "License number could not be verified. Please resubmit with a clearer scan."
}
```

---

## STEP 12 — Verify Provider is Live

Switch back to provider token, try to edit a section — should get locked:

**`PUT /api/v1/providers/me/onboarding/sections/basic_identity`**
```json
{ "data": { "display_name": "Dr. Priya Updated" }, "mark_complete": false }
```

Expected: **409 CONFLICT** `"Cannot edit sections in approved state"` ✓

---

## Complete Workflow Diagram

```
┌─────────────────────────────────────────────────────────────────────────┐
│                   PHYSICIAN ONBOARDING — FULL FLOW                      │
└─────────────────────────────────────────────────────────────────────────┘


═══════════════════════════════════════════════════════════════════════════
 PHASE 1 — PROVIDER (role: provider)
═══════════════════════════════════════════════════════════════════════════

  POST /api/v1/auth/login
  ┌────────────────────────┐
  │ dr.demo@longeny.com    │──→ JWT with role:"provider"
  │ Demo@12345             │    Set token in Swagger → lock icon → BearerAuth
  └────────────────────────┘
            │
            ▼
  POST /providers/me/onboarding/init
  ┌────────────────────────────────────┐
  │ Creates onboarding record          │
  │   status: "draft"                  │
  │   completed_sections: 0/12         │
  │   Returns: provider_id (UUID)      │◄── SAVE — admin needs this later
  │   Idempotent — same record on retry│
  └────────────────────────────────────┘
            │
            ▼
  ┌────────────────────────────────────────────────────────────────────┐
  │                S3 DOCUMENT UPLOAD FLOW                             │
  │                                                                    │
  │  POST /providers/me/onboarding/upload-url                         │
  │  Body: { "field_name": "...", "content_type": "..." }             │
  │                                                                    │
  │  ┌──────────────────────────────────────────────────────────────┐  │
  │  │ Allowed fields          │ Allowed content types              │  │
  │  │ ────────────────────── │ ──────────────────────────────── │  │
  │  │ profile_photo_url       │ image/jpeg                        │  │
  │  │ govt_id_proof_url       │ image/png                         │  │
  │  │ address_proof_url       │ image/webp                        │  │
  │  │ insurance_proof_url     │ application/pdf                   │  │
  │  └──────────────────────────────────────────────────────────────┘  │
  │                                                                    │
  │  Response:                                                         │
  │    upload_url  → presigned PUT URL (15 min expiry)                │
  │    public_url  → permanent S3 URL to save in section field        │
  │    key         → providers/{id}/documents/{field}/{uuid}.{ext}    │
  │                                                                    │
  │  ┌──────────┐   HTTP PUT + file bytes    ┌──────────────────┐     │
  │  │ Frontend │ ──────────────────────────→ │ S3 Bucket        │     │
  │  │          │   upload_url               │ SSE-KMS encrypt  │     │
  │  │          │   + Content-Type header    │ GDPR path layout │     │
  │  └──────────┘                            └──────────────────┘     │
  │                                                                    │
  │  Invalid field_name → 422 VALIDATION_ERROR                        │
  │  Invalid content_type → 422 VALIDATION_ERROR                      │
  └────────────────────────────────────────────────────────────────────┘
            │
            ▼
  PUT /providers/me/onboarding/sections/{section}
  ┌────────────────────────────────────────────────────────────────────┐
  │  12 SECTIONS — each saved individually                             │
  │                                                                    │
  │  mark_complete: false → partial save (no required field check)    │
  │  mark_complete: true  → validates all required, status=completed  │
  │                                                                    │
  │  ┌───┬──────────────────────────┬────────────────────────────────┐│
  │  │ # │ Section                  │ Key required fields             ││
  │  ├───┼──────────────────────────┼────────────────────────────────┤│
  │  │ 1 │ basic_identity           │ name, gender, DOB, city, photo ││
  │  │ 2 │ professional_credentials │ degree, specialty, experience  ││
  │  │ 3 │ license_verification     │ reg#, council, govt_id, PAN    ││
  │  │ 4 │ practice_services        │ modes*, fees, languages        ││
  │  │ 5 │ scheduling_setup         │ days, hours, timezone, slots   ││
  │  │ 6 │ marketplace_profile      │ bio, headline, focus areas     ││
  │  │ 7 │ banking_commercial       │ bank, IFSC, entity, tax        ││
  │  │ 8 │ platform_readiness       │ 6 booleans (all must be true)  ││
  │  │ 9 │ document_capability      │ prescription, reports, notes   ││
  │  │10 │ compliance_consents      │ 15 consent items (ARRAY!)      ││
  │  │11 │ legal_declarations       │ 6 declaration items (ARRAY!)   ││
  │  │12 │ trust_layer              │ all optional                   ││
  │  └───┴──────────────────────────┴────────────────────────────────┘│
  │                                                                    │
  │  * consultation_modes: ["online","offline"] NOT "video"/"chat"    │
  │  * consents/declarations: arrays of objects, NOT flat key-value   │
  │  * Server auto-adds granted_at / declared_at timestamps           │
  └────────────────────────────────────────────────────────────────────┘
            │
            ▼
  GET /providers/me/onboarding/progress
  ┌───────────────────────────────┐
  │ completed_sections: 12/12     │
  │ all sections: "completed"     │
  └───────────────────────────────┘
            │
            ▼
  POST /providers/me/onboarding/submit
  ┌───────────────────────────────────────────┐
  │ status: "draft" ──→ "submitted"            │
  │ submitted_at: timestamp                    │
  │                                            │
  │ Requirements:                              │
  │   • All 12 sections must be "completed"    │
  │   • Cannot submit twice (409)              │
  │                                            │
  │ After submit:                              │
  │   • Sections LOCKED — edit returns 409     │
  │   • Waiting for admin review               │
  └───────────────────────────────────────────┘
            │
            ▼
  PUT /providers/me/availability  (can be done anytime after init)
  ┌───────────────────────────────────────────┐
  │ Set weekly schedule:                       │
  │   rules: [{ dayOfWeek, startTime,         │
  │             endTime, isAvailable }]        │
  │   All keys are camelCase!                  │
  │                                            │
  │ GET  /me/availability → view own schedule  │
  │ POST /me/availability/overrides            │
  │   → { date, isBlocked, reason }            │
  │   → block specific dates (camelCase!)      │
  │ GET  /providers/{id}/slots?date=YYYY-MM-DD │
  │   → computed available time slots          │
  │   → blocked date returns []                │
  └───────────────────────────────────────────┘


═══════════════════════════════════════════════════════════════════════════
 PHASE 2 — ADMIN REVIEW (role: admin or super_admin)
═══════════════════════════════════════════════════════════════════════════

  POST /api/v1/auth/login
  ┌────────────────────────┐
  │ admin@longeny.com      │──→ JWT with role (admin or super_admin)
  │ Admin@12345            │    Local dev: this account = super_admin
  └────────────────────────┘
            │
            ▼
  GET /admin/onboarding
  ┌───────────────────────────────────────────┐
  │ List ALL providers with onboarding status  │
  │   provider_id, name, email                │
  │   onboarding_status, completed/total       │
  │   provider_status (pending/verified)       │
  │                                            │
  │ Filter: ?status=submitted                  │
  │ Pagination: ?page=1&limit=20               │
  │                                            │
  │ Admin picks a provider → gets provider_id  │
  └───────────────────────────────────────────┘
            │
            ▼
  GET /admin/onboarding/{providerId}
  ┌───────────────────────────────────────────┐
  │ Full onboarding record                     │
  │   • All 12 sections with saved data        │
  │   • Section statuses                       │
  │   • Submission timestamp                   │
  │   • Review notes (if any)                  │
  └───────────────────────────────────────────┘
            │
            ▼
  GET /admin/onboarding/{providerId}/documents
  ┌───────────────────────────────────────────────────────────────────┐
  │ Presigned GET URLs for ALL uploaded documents                     │
  │                                                                   │
  │ Returns per document:                                             │
  │   field      → which document (govt_id_proof_url, etc.)          │
  │   section    → which section it belongs to                       │
  │   public_url → stored S3 path                                    │
  │   view_url   → presigned GET URL (15 min) — open in browser      │
  │                                                                   │
  │ Documents returned:                                               │
  │   ┌─────────────────────┬───────────────────────────┐            │
  │   │ Field               │ Section                   │            │
  │   ├─────────────────────┼───────────────────────────┤            │
  │   │ profile_photo_url   │ basic_identity            │            │
  │   │ govt_id_proof_url   │ license_verification      │            │
  │   │ address_proof_url   │ license_verification      │            │
  │   │ insurance_proof_url │ license_verification      │            │
  │   │ profile_photo_url   │ marketplace_profile       │            │
  │   └─────────────────────┴───────────────────────────┘            │
  │                                                                   │
  │ Admin opens view_url in browser → sees actual PDF/image          │
  │ URLs expire in 15 min — call endpoint again for fresh URLs       │
  └───────────────────────────────────────────────────────────────────┘
            │
            ▼
  GET /admin/onboarding/{providerId}/checks
  ┌───────────────────────────────────────────┐
  │ 10 verification checks (auto-created)      │
  │                                            │
  │   □ credential_verified                    │
  │   □ license_verified                       │
  │   □ identity_verified                      │
  │   □ banking_verified                       │
  │   □ profile_reviewed                       │
  │   □ fees_confirmed                         │
  │   □ availability_confirmed                 │
  │   □ documents_reviewed                     │
  │   □ compliance_confirmed                   │
  │   □ admin_activated                        │
  └───────────────────────────────────────────┘
            │
            ▼
  PUT /admin/onboarding/{providerId}/checks  (× 10)
  ┌───────────────────────────────────────────┐
  │ Tick each check individually:              │
  │   { check_key, is_checked: true, notes }  │
  │                                            │
  │ Records who checked and when:              │
  │   checked_by: admin UUID                   │
  │   checked_at: timestamp                    │
  │                                            │
  │ Both admin & super_admin can tick          │
  └───────────────────────────────────────────┘


═══════════════════════════════════════════════════════════════════════════
 PHASE 3 — FINAL APPROVAL (role: super_admin ONLY)
═══════════════════════════════════════════════════════════════════════════

  ┌───────────────────────────────────────────┐
  │ If admin account lacks super_admin role:   │
  │   Login: superadmin@longeny.com            │
  │   Pass:  SuperAdmin123!@#                  │
  │   Set new token in Swagger                 │
  └───────────────────────────────────────────┘
            │
            ▼
  ┌───────────────────────────────────────────────────────────────────┐
  │  SUPER ADMIN REVIEW (before approving)                           │
  │                                                                   │
  │  GET /admin/onboarding/{providerId}                              │
  │    → Review all 12 sections and provider data                    │
  │                                                                   │
  │  GET /admin/onboarding/{providerId}/documents                    │
  │    → Open presigned view_urls in browser                         │
  │    → Verify govt ID, address proof, insurance, photo             │
  │                                                                   │
  │  GET /admin/onboarding/{providerId}/checks                       │
  │    → Confirm all 10 admin checks are ticked                      │
  │    → See who verified each check and when                        │
  └───────────────────────────────────────────────────────────────────┘
            │
            ▼
  PUT /admin/onboarding/{providerId}/status
  ┌───────────────────────────────────────────────────────────────────┐
  │                                                                   │
  │  Body: { "status": "approved",                                   │
  │          "reviewer_notes": "All verified..." }                   │
  │                                                                   │
  │  ┌─────────────┐       ┌──────────────────────────────────────┐  │
  │  │   APPROVED   │──────→│ TWO DB UPDATES:                      │  │
  │  └─────────────┘       │  1. provider_onboarding.status        │  │
  │                         │     = "approved"                      │  │
  │                         │  2. providers.status                  │  │
  │                         │     = "verified"                      │  │
  │                         │     PROVIDER IS NOW LIVE              │  │
  │                         └──────────────────────────────────────┘  │
  │                                                                   │
  │  ┌─────────────┐       ┌──────────────────────────────────────┐  │
  │  │   REJECTED   │──────→│ provider_onboarding.status           │  │
  │  └─────────────┘       │   = "rejected"                       │  │
  │                         │ providers table unchanged             │  │
  │                         └──────────────────────────────────────┘  │
  │                                                                   │
  │  admin role trying to approve → 403 FORBIDDEN                    │
  │  Only super_admin can approve or reject                          │
  └───────────────────────────────────────────────────────────────────┘
            │
            ▼
  ┌───────────────────────────────────────────────────────────────────┐
  │                      FINAL STATE                                  │
  │                                                                   │
  │  provider_onboarding.status = "approved"                         │
  │  providers.status = "verified"                                   │
  │  All sections LOCKED — any edit returns 409 CONFLICT             │
  │  Provider is live on the platform                                │
  └───────────────────────────────────────────────────────────────────┘


═══════════════════════════════════════════════════════════════════════════
 ENDPOINT SUMMARY — 12 Total
═══════════════════════════════════════════════════════════════════════════

  Provider (7 endpoints):
  ┌─────┬────────────────────────────────────────────────┬────────────┐
  │  #  │ Endpoint                                       │ Auth       │
  ├─────┼────────────────────────────────────────────────┼────────────┤
  │  1  │ POST /providers/me/onboarding/init             │ provider   │
  │  2  │ GET  /providers/me/onboarding                  │ provider   │
  │  3  │ GET  /providers/me/onboarding/progress         │ provider   │
  │  4  │ GET  /providers/me/onboarding/sections/:sec    │ provider   │
  │  5  │ PUT  /providers/me/onboarding/sections/:sec    │ provider   │
  │  6  │ POST /providers/me/onboarding/submit           │ provider   │
  │  7  │ POST /providers/me/onboarding/upload-url       │ provider   │
  └─────┴────────────────────────────────────────────────┴────────────┘

  Admin (6 endpoints):
  ┌─────┬────────────────────────────────────────────────┬────────────┐
  │  #  │ Endpoint                                       │ Auth       │
  ├─────┼────────────────────────────────────────────────┼────────────┤
  │  8  │ GET  /admin/onboarding                         │ admin/sa   │
  │  9  │ GET  /admin/onboarding/:providerId             │ admin/sa   │
  │ 10  │ GET  /admin/onboarding/:providerId/documents   │ admin/sa   │
  │ 11  │ GET  /admin/onboarding/:providerId/checks      │ admin/sa   │
  │ 12  │ PUT  /admin/onboarding/:providerId/checks      │ admin/sa   │
  │ 13  │ PUT  /admin/onboarding/:providerId/status      │ super_admin│
  └─────┴────────────────────────────────────────────────┴────────────┘
```

---

## Role Capability Matrix

| Action | provider | admin | super_admin |
|--------|----------|-------|-------------|
| Fill sections | ✅ | ❌ | ❌ |
| Get upload URL | ✅ | ❌ | ❌ |
| Submit form | ✅ | ❌ | ❌ |
| Manage availability | ✅ | ❌ | ❌ |
| List all providers + status | ❌ | ✅ | ✅ |
| View any provider's onboarding | ❌ | ✅ | ✅ |
| View uploaded documents (presigned) | ❌ | ✅ | ✅ |
| Tick admin checks | ❌ | ✅ | ✅ |
| Approve / Reject | ❌ | ❌ *(403)* | ✅ |

---

## Common Mistakes

| Mistake | Error | Fix |
|---------|-------|-----|
| `consultation_modes: ["video","chat"]` | 422 | Must be `["online","offline"]` |
| `compliance_consents: {"platform_terms":true}` | 422 `Expected array` | Use array format: `[{"consent_key":"platform_terms","granted":true}]` |
| `legal_declarations: {"valid_medical_license":true}` | 422 `Expected array` | Use array format: `[{"declaration_key":"valid_medical_license","declared":true}]` |
| Missing `pan_tax_id` in license_verification | 422 `Expected required property` | Add `"pan_tax_id": "ABCDE1234F"` |
| `PUT /me/availability` with `day_of_week` | 500 | Use camelCase: `dayOfWeek`, `startTime`, `endTime` |
| `POST /overrides` with `is_blocked` | Override saves as `false` | Use camelCase: `isBlocked`, not `is_blocked` |
| Admin trying to approve → 403 | 403 FORBIDDEN | Use `super_admin` role account |
| Editing after submit → 409 | 409 CONFLICT | Expected — onboarding is locked |

---

## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| 401 on any request | Token expired (15 min) | Re-login, paste new token in Swagger |
| "Provider profile not found" | User exists in auth DB but no provider row in core DB | Create provider profile or run seed |
| "Route not found" | Wrong path — missing `/api/v1/` | All paths through gateway start with `/api/v1/` |
| Gateway shows services degraded | Booking/AI/Payment not running | Normal for this demo — only auth + user-provider needed |
| Port conflict | Previous instance still running | `kill $(lsof -t -i :4001)` etc. |
| S3 upload returns 403 SignatureDoesNotMatch | Missing SSE header | Add `-H "x-amz-server-side-encryption: aws:kms"` to PUT |
| S3 upload returns 400 KMS.NotFoundException | KMS alias doesn't exist | Set `KMS_KEY_ID=""` in service env vars |
| Admin document view_url returns 403 | File not actually uploaded | Upload real file first via presigned PUT URL |
