# AI Agent API — Frontend Integration Reference

This document describes the AI endpoints for frontend integration: the onboarding assistant (Aria), patient/provider matching, provider profiles, scheduling, notifications, and knowledge-base queries. All AI features are consumed through the public API gateway.

---

## 1. Base URL & auth

**Base URL:** `https://api.longeny.com/api/v1`

Every AI endpoint (`/ai/*`) requires a **JWT** obtained from the auth service. Send it as a Bearer token on every request.

```
POST /api/v1/auth/login
Content-Type: application/json

{ "email": "<user email>", "password": "<password>" }
```

Response:

```json
{ "success": true, "data": { "user": { "id": "…", "role": "patient|provider", … }, "accessToken": "<jwt>" } }
```

Then on all subsequent calls:

```
Authorization: Bearer <accessToken>
```

> Identity is derived from the token. For endpoints that act on behalf of the logged-in user (provider profile, booking, matching), the user/provider/patient id comes from the JWT — do not send it in the body.

---

## 2. Response & error format

**Success** is always wrapped:

```json
{ "success": true, "data": { … } }
```

**Error** is always:

```json
{
  "success": false,
  "error": { "code": "NOT_FOUND", "message": "…" },
  "meta": { "timestamp": "…", "requestId": "…" }
}
```

Common codes: `UNAUTHORIZED` (401), `VALIDATION` (422), `NOT_FOUND` (404), `CONFLICT` (409).

---

## 3. Streaming responses (SSE)

The onboarding and post-onboarding **answer** endpoints return a **Server-Sent Events** stream — the assistant's reply arrives token-by-token, interleaved with tool events.

Because the browser's native `EventSource` cannot send an `Authorization` header, use `@microsoft/fetch-event-source` or a `fetch()` stream reader with `Accept: text/event-stream`.

| `event:` | `data:` | Meaning |
|---|---|---|
| `tool_call` | `{ "name": "record_signals", "input": { … } }` | Assistant invoked an internal tool (e.g. extracted symptoms) |
| `tool_result` | `{ "name": …, "captured": { … } }` | Tool returned |
| `token` | text chunk | One piece of the reply — concatenate in order |
| `message_done` | `{ "text": "full reply" }` | Reply complete; `text` is authoritative |
| `health_tips` | `[{ "category", "priority", "tip" }]` | Structured tips (patient flows) |
| `final_payload` | `{ … }` | Onboarding complete — match payload ready |

Example:

```
event: tool_call
data: {"name":"record_signals","input":{"symptoms":[{"name":"back pain","severity":"severe","duration_days":21}]}}

event: token
data: I'm

event: message_done
data: {"text":"I'm sorry to hear you're dealing with this back pain. Can you tell me what makes it better or worse?"}
```

---

## 4. Onboarding assistant (Aria)

### Start a session

```
POST /api/v1/ai/onboarding/start
→ { "success": true, "data": { "session_id": "…", "first_question": "Hi, I'm Aria — I'll help match you with the right doctor. …" } }
```

### Submit an answer (SSE stream)

```
POST /api/v1/ai/onboarding/step
Accept: text/event-stream

{ "session_id": "…", "answer": "Lower back pain for 3 weeks, about 6/10, worse in the morning." }
```

Loop `start → step → step …` until a `final_payload` event arrives (typically 5–8 turns). Supports English and Hindi.

### Session state

```
GET /api/v1/ai/onboarding/session/:id
```

---

## 5. Post-onboarding follow-up

```
POST /api/v1/ai/post-onboarding/start
{ "onboarding_session_id": "…" }

POST /api/v1/ai/post-onboarding/step          // SSE stream
{ "session_id": "…", "answer": "Tell me about follow-up exercises." }
```

---

## 6. Patient → provider matching

```
POST /api/v1/ai/matching/match
{ "session_id": "…" }                         // completed onboarding session

→ { "success": true, "data": {
     "match_id": "…",
     "providers": [ { "provider_id": "…", "score": 0.87, "reason": "…" } ]
} }

GET /api/v1/ai/matching/match/:matchId        // retrieve a stored result
```

---

## 7. Provider profiles

```
POST /api/v1/ai/provider/profile
{
  "specialties": ["physiotherapy"],            // required, ≥1
  "consultation_modes": ["online", "offline"], // required, ≥1
  "conditions_treated": ["back pain"],         // optional
  "languages": ["en", "hi"],                   // optional
  "city": "Mumbai",                            // optional
  "hourly_rate_inr": 1200,                     // optional
  "years_experience": 8,                       // optional
  "bio": "…"                                   // optional
}

GET  /api/v1/ai/provider/profile/:id
GET  /api/v1/ai/provider/profiles?specialty=neurology&city=Mumbai&mode=online
PUT  /api/v1/ai/provider/profile/:id/deactivate
```

`GET /profile/:id` returns the full profile incl. `rating`, `total_consultations`, `is_active`, timestamps.

---

## 8. Scheduling

```
POST /api/v1/ai/scheduling/check
{ "provider_id": "…", "date": "2026-07-10", "consultation_mode": "online" }   // "online" | "offline"
→ data.slots: [ { "start", "end", "available" }, … ]

POST /api/v1/ai/scheduling/book
{ "provider_id": "…", "slot_start": "2026-07-10T10:00:00Z", "slot_end": "2026-07-10T10:30:00Z",
  "consultation_mode": "online", "reason": "…" }
→ data.booking_id                              // 409 if the slot is taken

GET  /api/v1/ai/scheduling/:id
```

---

## 9. Provider notifications

Flow: `pending → viewed → accepted/declined`.

```
GET /api/v1/ai/notifications/pending
→ [ { "notification_id", "patient_summary", "match_score", "status" } ]

PUT /api/v1/ai/notifications/:id/status
{ "status": "accepted" }                       // "viewed" | "accepted" | "declined"
```

When a provider accepts, the patient can proceed to booking (§8).

---

## 10. Knowledge-base Q&A

```
POST /api/v1/ai/patient/query
{ "query": "How is lower back pain treated?", "k": 3 }
→ { "answer": "…", "citations": [ … ], "emergency": false }
```

---

## 11. Sessions

```
GET /api/v1/ai/sessions/history
GET /api/v1/ai/sessions/:id
```

---

## 12. Endpoint summary

| Method | Path (under `/api/v1`) | Auth | Streaming |
|---|---|---|---|
| POST | `/auth/login` | — | no |
| POST | `/ai/onboarding/start` | JWT | no |
| POST | `/ai/onboarding/step` | JWT | SSE |
| GET | `/ai/onboarding/session/:id` | JWT | no |
| POST | `/ai/post-onboarding/start` | JWT | no |
| POST | `/ai/post-onboarding/step` | JWT | SSE |
| POST | `/ai/matching/match` | JWT | no |
| GET | `/ai/matching/match/:matchId` | JWT | no |
| POST | `/ai/provider/profile` | JWT | no |
| GET | `/ai/provider/profile/:id` | JWT | no |
| GET | `/ai/provider/profiles` | JWT | no |
| PUT | `/ai/provider/profile/:id/deactivate` | JWT | no |
| POST | `/ai/scheduling/check` | JWT | no |
| POST | `/ai/scheduling/book` | JWT | no |
| GET | `/ai/scheduling/:id` | JWT | no |
| GET | `/ai/notifications/pending` | JWT | no |
| PUT | `/ai/notifications/:id/status` | JWT | no |
| POST | `/ai/patient/query` | JWT | no |
| GET | `/ai/sessions/history`, `/ai/sessions/:id` | JWT | no |
