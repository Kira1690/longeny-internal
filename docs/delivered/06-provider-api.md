# Provider API Reference

All requests go through the Gateway at `http://localhost:4001`. Provider management endpoints require `Authorization: Bearer <accessToken>` with `provider` role.

For the 12-section physician onboarding flow, see [07-provider-onboarding-api.md](./07-provider-onboarding-api.md).

---

## Response Envelope

```json
{
  "success": true | false,
  "data": { ... },
  "error": { "code": "ERROR_CODE", "message": "Human readable" },
  "meta": { "timestamp": "2026-05-01T10:00:00.000Z" }
}
```

---

## Public Endpoints (no auth required)

### GET /api/v1/providers

List all active providers.

**Query params** (all optional):

| Param | Type | Description |
|-------|------|-------------|
| `page` | number | Page number (default: 1) |
| `limit` | number | Results per page (default: 20, max: 100) |
| `category` | string | Filter by provider category |
| `sessionFormat` | string | `online`, `in_person`, or `both` |
| `maxFee` | number | Maximum consultation fee |

**Success — 200:**

```json
{
  "success": true,
  "data": [
    {
      "id": "ee321d97-46ad-4ac2-8b74-02c69d947a99",
      "user_id": "85588813-2a28-47a9-bcc6-763e25de1542",
      "business_name": "Wellness by Alice",
      "display_name": "Alice Tester",
      "bio": "Certified nutritionist with 8 years experience.",
      "status": "active",
      "consultation_fee": "1500.00",
      "currency": "INR",
      "is_accepting_clients": true,
      "average_rating": "4.8",
      "total_reviews": 24,
      "session_formats": ["online", "in_person"]
    }
  ],
  "meta": { "timestamp": "2026-05-01T10:00:00.000Z" }
}
```

---

### GET /api/v1/providers/categories

List all provider categories.

**Success — 200:**

```json
{
  "success": true,
  "data": [
    { "id": "...", "name": "Nutritionist", "slug": "nutritionist" },
    { "id": "...", "name": "Fitness Trainer", "slug": "fitness-trainer" }
  ]
}
```

---

### GET /api/v1/providers/:id

Get a provider's public profile.

**Success — 200:**

```json
{
  "success": true,
  "data": {
    "id": "ee321d97-...",
    "business_name": "Wellness by Alice",
    "display_name": "Alice Tester",
    "bio": "Certified nutritionist...",
    "status": "active",
    "consultation_fee": "1500.00",
    "currency": "INR",
    "years_experience": 8,
    "languages": ["en", "hi"],
    "is_accepting_clients": true,
    "session_formats": ["online", "in_person"],
    "average_rating": "4.8",
    "total_reviews": 24
  }
}
```

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 404 | `NOT_FOUND` | Provider not found |

---

## Authenticated Endpoints

### POST /api/v1/providers/register

Register as a provider. The authenticated user account must already exist.

**Auth:** Bearer token (any authenticated user)

**Request body:**

```json
{
  "businessName": "Wellness by Alice",
  "displayName": "Alice Tester",
  "bio": "Certified nutritionist with 8 years experience.",
  "practiceType": "individual",
  "yearsExperience": 8,
  "consultationFee": 1500,
  "currency": "INR",
  "languages": ["en", "hi"],
  "licenceNumber": "NUT-2018-001234",
  "sessionFormats": ["online", "in_person"],
  "isAcceptingClients": true
}
```

**Required fields:** `businessName`, `practiceType`, `yearsExperience`, `consultationFee`, `currency`, `sessionFormats`

**Success — 201:**

```json
{
  "success": true,
  "data": {
    "id": "ee321d97-...",
    "user_id": "85588813-...",
    "business_name": "Wellness by Alice",
    "status": "pending_verification"
  }
}
```

Provider starts in `pending_verification`. After completing the 12-section onboarding and admin approval, status becomes `verified`.

**Provider status flow:**

```
pending_verification
  → (onboarding submitted) → submitted
  → (admin reviewing) → under_review
  → (admin approves) → verified / (admin rejects) → rejected
```

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 400 | `VALIDATION_ERROR` | Missing required field |
| 409 | `CONFLICT` | Provider profile already exists for this user |

---

## Provider-Role Endpoints

All endpoints below require `provider` role.

### GET /api/v1/providers/me

Get own provider profile including private fields.

**Auth:** Bearer + provider role

**Success — 200:** Full provider object including private fields (licence number, bank details placeholder, etc.)

---

### PUT /api/v1/providers/me

Update own provider profile.

**Auth:** Bearer + provider role

**Request body:** Same fields as register, all optional.

**Success — 200:** Updated provider object.

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 400 | `VALIDATION_ERROR` | Invalid field value |
| 404 | `NOT_FOUND` | Provider profile not found |

---

## Next Steps After Registration

Once registered, the provider should complete the 12-section physician onboarding form before going live on the platform.

See [07-provider-onboarding-api.md](./07-provider-onboarding-api.md) for the full onboarding API.

**Onboarding flow:**
1. `POST /api/v1/providers/me/onboarding/init` — create onboarding record
2. `PUT /api/v1/providers/me/onboarding/sections/:section` — fill 12 sections
3. `POST /api/v1/providers/me/onboarding/submit` — submit for admin review
4. Admin reviews → approves → provider status becomes `verified`
