# Provider Onboarding API Reference

Multi-step physician onboarding form — 12 sections covering identity, credentials, services, compliance, and legal declarations. All requests go through the Gateway at `http://localhost:4001`.

Provider-facing endpoints require `provider` role. Admin review endpoints require `admin` or `super_admin` role. The approve/reject action requires `super_admin` — an `admin` attempting it receives `403 FORBIDDEN`.

---

## Overview

A provider must complete all 12 sections and submit for admin review before going live on the platform.

```
init → fill sections (partial or complete) → submit → admin reviews → approved/rejected
```

Section statuses: `not_started` → `in_progress` → `completed`
Onboarding statuses: `draft` → `submitted` → `under_review` → `approved` / `rejected`

---

## Response Envelope

```json
{
  "success": true | false,
  "data": { ... },
  "meta": { "timestamp": "2026-05-01T10:00:00.000Z" }
}
```

---

## Provider-Facing Endpoints

All require `Authorization: Bearer <accessToken>` with `provider` role.

---

### POST /api/v1/providers/me/onboarding/init

Create the onboarding record. Idempotent — safe to call multiple times.

**Auth:** Bearer + provider role

**Body:** None

**Success — 201:**

```json
{
  "success": true,
  "data": {
    "id": "abc123-...",
    "provider_id": "ee321d97-...",
    "status": "draft",
    "completed_sections": 0,
    "total_sections": 12,
    "basic_identity_status": "not_started",
    "professional_credentials_status": "not_started",
    ...
  }
}
```

---

### GET /api/v1/providers/me/onboarding/

Get the full onboarding record including all section data.

**Auth:** Bearer + provider role

**Success — 200:** Full onboarding object with all section JSONB data and statuses.

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 404 | `NOT_FOUND` | Onboarding not initialized yet |

---

### GET /api/v1/providers/me/onboarding/progress

Get completion summary without full section data.

**Auth:** Bearer + provider role

**Success — 200:**

```json
{
  "success": true,
  "data": {
    "status": "draft",
    "completed_sections": 3,
    "total_sections": 12,
    "sections": {
      "basic_identity": "completed",
      "professional_credentials": "completed",
      "license_verification": "in_progress",
      "practice_services": "not_started",
      "scheduling_setup": "not_started",
      "marketplace_profile": "not_started",
      "banking_commercial": "not_started",
      "platform_readiness": "not_started",
      "document_capability": "not_started",
      "compliance_consents": "not_started",
      "legal_declarations": "not_started",
      "trust_layer": "not_started"
    }
  }
}
```

---

### GET /api/v1/providers/me/onboarding/sections/:section

Get data for a single section.

**Auth:** Bearer + provider role

**Path param:** `section` — one of the 12 section keys (see Section Reference below)

**Success — 200:**

```json
{
  "success": true,
  "data": {
    "section": "basic_identity",
    "status": "completed",
    "data": { ... }
  }
}
```

---

### PUT /api/v1/providers/me/onboarding/sections/:section

Save a section. Use `mark_complete: false` for partial save (auto-save), `mark_complete: true` for full validation and completion.

**Auth:** Bearer + provider role

**Path param:** `section` — section key

**Request body:**

```json
{
  "mark_complete": true,
  "data": { ... }
}
```

**Behavior:**
- `mark_complete: false` — validates partial schema, status = `in_progress`
- `mark_complete: true` — validates full required schema, status = `completed`
- Editing a completed section is allowed while status is `draft`
- Editing is blocked when onboarding status is `submitted` or `approved`

**Success — 200:**

```json
{
  "success": true,
  "data": {
    "section": "basic_identity",
    "status": "completed",
    "data": { ... }
  }
}
```

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 400 | `VALIDATION_ERROR` | Field validation failed |
| 404 | `NOT_FOUND` | Onboarding record not found |
| 409 | `CONFLICT` | Cannot edit in submitted/approved state |

---

### POST /api/v1/providers/me/onboarding/upload-url

Get a presigned S3 PUT URL to upload a document. The frontend uploads the file directly to S3, then saves the returned `public_url` in the relevant section field.

**Auth:** Bearer + provider role

**Request body:**

```json
{
  "field_name": "govt_id_proof_url",
  "content_type": "application/pdf"
}
```

**Allowed `field_name` values:**

| Field | Section |
|-------|---------|
| `profile_photo_url` | basic_identity, marketplace_profile |
| `govt_id_proof_url` | license_verification |
| `address_proof_url` | license_verification |
| `insurance_proof_url` | license_verification |

**Allowed `content_type` values:** `image/jpeg`, `image/png`, `image/webp`, `application/pdf`

**Success — 200:**

```json
{
  "success": true,
  "data": {
    "upload_url": "https://s3.amazonaws.com/longeny-docs/providers/ee321d97.../govt_id_proof_url.pdf?X-Amz-...",
    "public_url": "https://longeny-docs.s3.amazonaws.com/providers/ee321d97.../govt_id_proof_url.pdf",
    "key": "providers/ee321d97.../govt_id_proof_url.pdf",
    "expires_in": 900
  }
}
```

**Upload flow:**

1. Call this endpoint to get `upload_url` and `public_url`.
2. `PUT` the file binary directly to `upload_url` with the matching `Content-Type` header. No auth header needed — the URL is pre-signed.
3. On a 200 response from S3, save `public_url` into the section field (e.g., `data.govt_id_proof_url`) via `PUT /api/v1/providers/me/onboarding/sections/license_verification`.
4. The `upload_url` expires in 15 minutes. If it expires, call this endpoint again.

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 400 | `VALIDATION_ERROR` | Unsupported `field_name` or `content_type` |

---

### POST /api/v1/providers/me/onboarding/submit

Submit for admin review. All 12 sections must be `completed`.

**Auth:** Bearer + provider role

**Body:** None

**Success — 200:**

```json
{
  "success": true,
  "data": {
    "status": "submitted",
    "submitted_at": "2026-05-01T10:00:00.000Z"
  }
}
```

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 409 | `CONFLICT` | Not all sections complete, or already submitted |

---

## Section Reference

### 1. basic_identity

| Field | Type | Required |
|-------|------|----------|
| `full_legal_name` | string | Yes |
| `display_name` | string | Yes |
| `gender` | string | Yes |
| `date_of_birth` | string (ISO date) | Yes |
| `nationality` | string | Yes |
| `mobile_number` | string | Yes |
| `email` | string | Yes |
| `current_city` | string | Yes |
| `state` | string | Yes |
| `country` | string | Yes |
| `profile_photo_url` | string | Yes |
| `whatsapp_number` | string | No |

```json
{
  "mark_complete": true,
  "data": {
    "full_legal_name": "Dr. Arjun Mehta",
    "display_name": "Dr. Arjun",
    "gender": "male",
    "date_of_birth": "1985-06-15",
    "nationality": "Indian",
    "mobile_number": "+919876543210",
    "email": "arjun@example.com",
    "current_city": "Mumbai",
    "state": "Maharashtra",
    "country": "India",
    "profile_photo_url": "https://placeholder.com/photo.jpg"
  }
}
```

---

### 2. professional_credentials

| Field | Type | Required |
|-------|------|----------|
| `primary_degree` | string | Yes |
| `specialty` | string | Yes |
| `university` | string | Yes |
| `year_of_graduation` | number | Yes |
| `years_of_experience` | number | Yes |
| `current_practice_type` | string | Yes |
| `current_organization` | string | Yes |
| `super_specialty` | string | No |
| `additional_certifications` | string[] | No |
| `functional_medicine_cert` | boolean | No |

```json
{
  "mark_complete": true,
  "data": {
    "primary_degree": "MBBS",
    "specialty": "General Medicine",
    "university": "Mumbai University",
    "year_of_graduation": 2010,
    "years_of_experience": 14,
    "current_practice_type": "Private Practice",
    "current_organization": "Mehta Clinic"
  }
}
```

---

### 3. license_verification

| Field | Type | Required |
|-------|------|----------|
| `medical_registration_number` | string | Yes |
| `licensing_council` | string | Yes |
| `registration_country` | string | Yes |
| `registration_state` | string | Yes |
| `license_valid_till` | string (ISO date) | Yes |
| `govt_id_proof_url` | string | Yes |
| `address_proof_url` | string | Yes |
| `pan_tax_id` | string | Yes |
| `gst_number` | string | No |
| `malpractice_insurance_status` | string | No |
| `insurance_proof_url` | string | No |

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

### 4. practice_services

| Field | Type | Required |
|-------|------|----------|
| `consultation_modes` | string[] | Yes |
| `initial_consultation_fee` | number | Yes |
| `followup_consultation_fee` | number | Yes |
| `available_duration_minutes` | number | Yes |
| `languages_spoken` | string[] | Yes |
| `areas_of_expertise` | string[] | Yes |
| `conditions_treated` | string[] | Yes |
| `teleconsult_available` | boolean | Yes |
| `in_person_address` | string | No |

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
    "conditions_treated": ["Type 2 Diabetes", "Hypertension", "Thyroid"],
    "teleconsult_available": true
  }
}
```

---

### 5. scheduling_setup

| Field | Type | Required |
|-------|------|----------|
| `available_days` | string[] | Yes |
| `available_hours_start` | string (HH:MM) | Yes |
| `available_hours_end` | string (HH:MM) | Yes |
| `timezone` | string | Yes |
| `slot_duration_minutes` | number | Yes |
| `max_appointments_per_day` | number | Yes |
| `holiday_rules` | object | No |
| `calendar_integration` | string | No |

```json
{
  "mark_complete": true,
  "data": {
    "available_days": ["monday", "tuesday", "wednesday", "thursday", "friday"],
    "available_hours_start": "09:00",
    "available_hours_end": "18:00",
    "timezone": "Asia/Kolkata",
    "slot_duration_minutes": 30,
    "max_appointments_per_day": 16
  }
}
```

---

### 6. marketplace_profile

| Field | Type | Required |
|-------|------|----------|
| `short_bio` | string | Yes |
| `why_patients_choose_me` | string | Yes |
| `profile_headline` | string | Yes |
| `special_focus_areas` | string[] | Yes |
| `profile_photo_url` | string | Yes |
| `languages` | string[] | Yes |
| `long_bio` | string | No |
| `intro_video_url` | string | No |

```json
{
  "mark_complete": true,
  "data": {
    "short_bio": "General physician specializing in diabetes and lifestyle diseases.",
    "why_patients_choose_me": "Holistic approach with evidence-based treatment protocols.",
    "profile_headline": "Your trusted physician for chronic disease management",
    "special_focus_areas": ["Diabetes Management", "Lifestyle Medicine"],
    "profile_photo_url": "https://placeholder.com/photo.jpg",
    "languages": ["English", "Hindi"]
  }
}
```

---

### 7. banking_commercial

| Field | Type | Required |
|-------|------|----------|
| `legal_entity_name` | string | Yes |
| `bank_account_name` | string | Yes |
| `bank_account_number` | string | Yes |
| `ifsc_routing_code` | string | Yes |
| `bank_name` | string | Yes |
| `payout_email` | string | Yes |
| `invoice_name` | string | Yes |
| `tax_preference` | string | Yes |
| `upi_id` | string | No |

```json
{
  "mark_complete": true,
  "data": {
    "legal_entity_name": "Dr. Arjun Mehta",
    "bank_account_name": "Arjun Mehta",
    "bank_account_number": "1234567890",
    "ifsc_routing_code": "HDFC0001234",
    "bank_name": "HDFC Bank",
    "payout_email": "arjun@example.com",
    "invoice_name": "Dr. Arjun Mehta",
    "tax_preference": "individual"
  }
}
```

---

### 8. platform_readiness

All fields are boolean and required.

| Field | Required |
|-------|----------|
| `internet_stable` | Yes |
| `device_ready` | Yes |
| `camera_audio_ready` | Yes |
| `can_issue_digital_docs` | Yes |
| `can_use_dashboard` | Yes |
| `sla_accepted` | Yes |

```json
{
  "mark_complete": true,
  "data": {
    "internet_stable": true,
    "device_ready": true,
    "camera_audio_ready": true,
    "can_issue_digital_docs": true,
    "can_use_dashboard": true,
    "sla_accepted": true
  }
}
```

---

### 9. document_capability

| Field | Type | Required |
|-------|------|----------|
| `can_issue_prescription` | boolean | Yes |
| `can_review_reports` | boolean | Yes |
| `can_upload_notes` | boolean | Yes |
| `can_issue_nutrition_plan` | boolean | No |
| `can_issue_training_plan` | boolean | No |

```json
{
  "mark_complete": true,
  "data": {
    "can_issue_prescription": true,
    "can_review_reports": true,
    "can_upload_notes": true,
    "can_issue_nutrition_plan": false,
    "can_issue_training_plan": false
  }
}
```

---

### 10. compliance_consents

All 15 consent keys required when `mark_complete: true`. Server stamps `granted_at` automatically.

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

### 11. legal_declarations

All 6 declaration keys required when `mark_complete: true`. Server stamps `declared_at` automatically.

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

### 12. trust_layer

All fields optional — showcasing additional credentials.

| Field | Type |
|-------|------|
| `awards` | object[] |
| `publications` | object[] |
| `testimonials` | object[] |
| `google_review_link` | string |
| `media_mentions` | object[] |

```json
{
  "mark_complete": true,
  "data": {
    "awards": [{ "title": "Best Physician 2023", "issuer": "Mumbai Medical Association" }],
    "google_review_link": "https://g.page/r/..."
  }
}
```

---

## Admin-Facing Endpoints

All require `Authorization: Bearer <token>` with `admin` or `super_admin` role, except the approve/reject endpoint which requires `super_admin` only.

---

### GET /api/v1/admin/onboarding

List all providers and their onboarding status. Useful for the admin review queue.

**Auth:** Bearer + admin or super_admin role

**Query params** (all optional):

| Param | Type | Description |
|-------|------|-------------|
| `status` | string | Filter by onboarding status: `draft`, `submitted`, `approved`, `rejected` |
| `page` | number | Page number (default: 1) |
| `limit` | number | Results per page (default: 20) |

**Success — 200:**

```json
{
  "success": true,
  "data": {
    "items": [
      {
        "provider_id": "ee321d97-46ad-4ac2-8b74-02c69d947a99",
        "business_name": "Mehta Clinic",
        "display_name": "Dr. Arjun",
        "provider_status": "pending_verification",
        "first_name": "Arjun",
        "last_name": "Mehta",
        "email": "arjun@example.com",
        "onboarding_status": "submitted",
        "completed_sections": 12,
        "total_sections": 12,
        "submitted_at": "2026-05-10T08:30:00.000Z",
        "reviewed_at": null
      }
    ],
    "pagination": {
      "page": 1,
      "limit": 20,
      "total": 1,
      "totalPages": 1
    }
  }
}
```

---

### GET /api/v1/admin/onboarding/:providerId/documents

Get presigned view URLs for all documents uploaded by the provider. URLs expire in 15 minutes. Use these to render documents in the admin review UI without exposing permanent S3 URLs.

**Auth:** Bearer + admin or super_admin role

**Path param:** `providerId` — provider's user UUID

**Success — 200:**

```json
{
  "success": true,
  "data": [
    {
      "field": "govt_id_proof_url",
      "section": "license_verification",
      "public_url": "https://longeny-docs.s3.amazonaws.com/providers/ee321d97.../govt_id_proof_url.pdf",
      "view_url": "https://s3.amazonaws.com/longeny-docs/providers/ee321d97.../govt_id_proof_url.pdf?X-Amz-..."
    },
    {
      "field": "address_proof_url",
      "section": "license_verification",
      "public_url": "https://longeny-docs.s3.amazonaws.com/providers/ee321d97.../address_proof_url.pdf",
      "view_url": "https://s3.amazonaws.com/longeny-docs/providers/ee321d97.../address_proof_url.pdf?X-Amz-..."
    },
    {
      "field": "profile_photo_url",
      "section": "basic_identity",
      "public_url": "https://longeny-docs.s3.amazonaws.com/providers/ee321d97.../profile_photo_url.jpg",
      "view_url": "https://s3.amazonaws.com/longeny-docs/providers/ee321d97.../profile_photo_url.jpg?X-Amz-..."
    }
  ]
}
```

Fields with no uploaded document are omitted from the list.

---

### GET /api/v1/admin/onboarding/:providerId

View the full onboarding record for a provider.

**Path param:** `providerId` — provider's user UUID

**Success — 200:** Full onboarding object with all 12 sections and their data.

---

### GET /api/v1/admin/onboarding/:providerId/checks

Get the 10-item admin verification checklist. Auto-initializes on first call.

**Success — 200:**

```json
{
  "success": true,
  "data": [
    {
      "id": "...",
      "check_key": "credential_verified",
      "is_checked": false,
      "checked_by": null,
      "checked_at": null,
      "notes": null
    },
    ...
  ]
}
```

**10 check keys:**

| Key | What to verify |
|-----|---------------|
| `credential_verified` | Degree and university |
| `license_verified` | Medical registration number via council portal |
| `identity_verified` | Govt ID matches name |
| `banking_verified` | Bank account details |
| `profile_reviewed` | Bio, photo, headline quality |
| `fees_confirmed` | Fee structure reasonable |
| `availability_confirmed` | Schedule makes sense |
| `documents_reviewed` | All document URLs accessible |
| `compliance_confirmed` | All 15 consents granted |
| `admin_activated` | Final activation sign-off |

---

### PUT /api/v1/admin/onboarding/:providerId/checks

Tick or untick a checklist item.

**Request body:**

```json
{
  "check_key": "credential_verified",
  "is_checked": true,
  "notes": "Verified via MCI portal — registration number MH-2010-12345"
}
```

**Success — 200:** Updated check item with `checked_by` (admin user ID) and `checked_at` timestamp.

---

### PUT /api/v1/admin/onboarding/:providerId/status

Approve or reject the provider's onboarding. Only valid from `submitted` or `under_review` states.

**Auth:** Bearer + `super_admin` role only. `admin` role returns `403 FORBIDDEN`.

**Request body:**

```json
{
  "status": "approved",
  "reviewerNotes": "All verifications complete. Provider approved."
}
```

Valid `status` values: `approved`, `rejected`

**Success — 200:**

```json
{
  "success": true,
  "data": {
    "status": "approved",
    "reviewed_at": "2026-05-01T12:00:00.000Z",
    "reviewer_notes": "All verifications complete. Provider approved."
  }
}
```

On `approved` — provider's status in the `providers` table is automatically updated to `verified`.

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 403 | `FORBIDDEN` | Caller has `admin` role but not `super_admin` |
| 409 | `CONFLICT` | Onboarding not in submitted or under_review state |

---

## Check Key Validation

The `PUT /api/v1/admin/onboarding/:providerId/checks` endpoint only accepts the following 10 `check_key` values. Any other value returns `400 VALIDATION_ERROR`.

| `check_key` | What to verify |
|-------------|----------------|
| `credential_verified` | Degree and university |
| `license_verified` | Medical registration number via council portal |
| `identity_verified` | Govt ID matches legal name |
| `banking_verified` | Bank account details |
| `profile_reviewed` | Bio, photo, headline quality |
| `fees_confirmed` | Fee structure is reasonable |
| `availability_confirmed` | Schedule makes sense |
| `documents_reviewed` | All document URLs accessible |
| `compliance_confirmed` | All 15 consents granted |
| `admin_activated` | Final activation sign-off |

---

## Test Accounts

| Role | Email | Password | Notes |
|------|-------|----------|-------|
| Provider | `dr.demo@longeny.com` | `Demo@12345` | Provider role — can complete onboarding |
| Admin | `admin@longeny.com` | `Admin@12345` | Admin role — can view, check items, list providers. Cannot approve. |
| Super Admin | `superadmin@longeny.com` | `SuperAdmin123!@#` | Can approve or reject onboarding |

---

## State Machine

```
Provider onboarding:
  draft → submitted → under_review → approved
                    ↘                         ↘ rejected
                      (admin rejects)

Provider status:
  pending_verification → verified (on approved)
```

Once `approved` or `submitted`, sections cannot be edited. Any attempt returns `409 CONFLICT`.
