# Admin console

Frontend-facing reference for Week 13 (V-W13-3). Base path through the gateway: `/api/v1` (the gateway already proxies everything under `/api/v1/admin/*` to user-provider-service after its own auth and admin-role check). Every route needs `Authorization: Bearer <JWT>` and answers with the usual envelope, `{ "success": true, "data": … }` or `{ "success": false, "error": { "code", "message", "details"? } }`.

Sources: week 10 plan section 10.3 "Admin console - pilot ops" (week-10-dashboards-reporting, moved to Week 13 as V-W13-3), diagram section "Shared infrastructure" (admin console, audit). The console is the pilot-ops screen: a row of cards (platform summary, provider verification queue, security audit trail). It is read-only; acting on what a card shows uses the admin routes that already exist.

Three read-only routes, all under `/admin/console`:

| Route | What |
|---|---|
| `GET /admin/console/summary` | the numbers behind the cards, **aggregates only**, small cells masked |
| `GET /admin/console/providers` | the provider verification queue (one state at a time) |
| `GET /admin/console/audit` | a page of the security-relevant audit rows, no payloads |

## What already existed (not changed, not duplicated)

`/admin/*` before this card (see the Swagger tag `Admin`): `GET /admin/dashboard` (user, provider, program, product, moderation, content-flag counters), `GET /admin/providers` and `GET /admin/providers/pending` (full provider rows with owner name and email and documents), `POST /admin/providers/{id}/verify`, `PATCH /admin/providers/{id}/status`, `PUT /admin/providers/{id}/suspend`, users, programs, moderation, analytics, settings, report export, content flags, and `GET /admin/audit-logs` (the raw `admin_actions` rows with their `details`). `GET /admin/reports/outcomes` (docs/30) is the platform outcome aggregate.

What the console adds, because none of it existed: RRO-aware cards (active profiles by stage, open red flags, pending reassessments, pending care team proposals), notification failures, a **suppressed** summary shape, a lighter provider queue that holds no personal contact data, and an audit trail that joins admin actions with denied and admin-read access rows. Existing screens keep using the old routes.

## Who may do what

| Caller | `/admin/console/*` |
|---|---|
| Admin | **200** |
| Super admin | **200** |
| Provider | **403** |
| Account holder (user role) | **403** |
| A custom role holding `admin_console:read` without the admin or super_admin role | **403** |
| No token, bad token | **401** |
| Revoked token (after `POST /auth/logout`) | **401** `TOKEN_REVOKED` |

Permission `admin_console:read` is **seeded, not migrated** (re-run `bun run db:seed` in auth-service on an existing database; it is idempotent). Admin and super_admin hold it because they hold every permission. The route also requires the role, so the permission alone is not enough.

Rate limit: **60 requests a minute per account**, one counter shared by the three console routes (`429 RATE_LIMITED`).

Every request is written to the access log (`phi_access_log`, resource `admin_console`, purpose `platform_administration`): a success row `admin.console.summary.read`, `admin.console.providers.read` or `admin.console.audit.read` carrying the counts the response reported (never data), and a denial row `admin.console.denied` (401, 403 and 400; a 429 is answered by the limiter and is not recorded) with the status code.

## 1. Summary

### `GET /admin/console/summary`

No parameter; an unknown one is `400 VALIDATION_ERROR`. Response `200`:

```json
{
  "success": true,
  "data": {
    "generated_at": "2026-11-12T09:30:00.000Z",
    "suppression": { "rule": "…", "threshold": 5, "mask": "<5" },
    "accounts": 5853,
    "profiles_by_stage": { "intake": 7144, "reverse": 302, "restore": 37, "optimise": "<5" },
    "providers_by_state": { "pending": "<5", "verified": 1743, "suspended": 0, "rejected": 0, "deactivated": 0 },
    "open_red_flags": 241,
    "pending_reassessments": 603,
    "pending_care_team_proposals": 117,
    "notification_failures_last_7d": { "sms": 74, "email": 627, "calendar": 21 },
    "sensitive_events_last_7d": {
      "since": "2026-11-05T09:30:00.000Z",
      "admin_actions_by_type": { "verify_provider": 12, "suspend_provider": "<5", "…": 0 },
      "access_denied": 395
    }
  }
}
```

| Field | Counts | Source |
|---|---|---|
| `accounts` | every account row | `users` |
| `profiles_by_stage` | **active** profiles by confirmed RRO stage | `rro_state` joined to `profiles` |
| `providers_by_state` | providers by state (`pending`, `verified`, `suspended`, `rejected`, `deactivated`) | `providers.status` |
| `open_red_flags` | open red flags on active profiles | `profile_red_flags` |
| `pending_reassessments` | pending reassessment triggers on active profiles | `reassessment_trigger` |
| `pending_care_team_proposals` | care team seats proposed and waiting for the account holder's consent (`pending_consent`) on active profiles | `care_team_member` |
| `notification_failures_last_7d` | `failed` notifications created in the last 7 days, by channel | `notification_log` |
| `sensitive_events_last_7d.admin_actions_by_type` | admin actions in the last 7 days by type | `admin_actions` |
| `sensitive_events_last_7d.access_denied` | refused requests recorded in the last 7 days | `phi_access_log` (`success = false`) |

**Small-cell suppression** (the rule of docs/30): a count of 1 to 4 is the **string** `"<5"`; `0` stays `0`; 5 and above is the integer. **No total is published next to a breakdown** (there is no sum of `providers_by_state`), so one masked cell cannot be recovered by subtraction. A frontend must treat every count as `number | "<5"`. The summary contains no id, name or free text of any profile or account.

## 2. Provider verification queue

### `GET /admin/console/providers?state=&limit=&offset=`

| Parameter | Meaning |
|---|---|
| `state` | `pending` (default), `verified`, `suspended`, `rejected` or `deactivated` |
| `limit` | 1-100, default 20 |
| `offset` | default 0 |

Providers in that state, **oldest registration first** (the queue drains fairly). Response `200`:

```json
{
  "success": true,
  "data": {
    "state": "pending",
    "items": [
      {
        "provider_id": "uuid",
        "name": "Meridian Wellness Clinic",
        "display_name": null,
        "state": "pending",
        "registered_at": "2026-11-10T08:00:00.000Z",
        "submitted_at": "2026-11-10T08:05:00.000Z",
        "last_reviewed_at": null,
        "documents": { "pending": 2, "approved": 0, "rejected": 0 }
      }
    ]
  },
  "meta": { "total": 9, "limit": 20, "offset": 0 }
}
```

`name` is the business name the provider registered. `submitted_at` is when the first verification document was uploaded (`null` when none yet). `last_reviewed_at` is the latest review of any document. There is no email, owner account, phone or admin note. To approve or reject, use the existing `POST /admin/providers/{id}/verify`, `PATCH /admin/providers/{id}/status` and `PUT /admin/providers/{id}/suspend`.

## 3. Audit trail

### `GET /admin/console/audit?type=&from=&to=&limit=&offset=`

| Parameter | Meaning |
|---|---|
| `type` | `admin_action`, `access_denied` or `admin_read`; omitted = all three |
| `from`, `to` | UTC dates `YYYY-MM-DD`, both inclusive. Default: the last 90 days ending today. At most 366 days |
| `limit` | 1-200, default 50 |
| `offset` | default 0 |

| `type` | Row means | Source |
|---|---|---|
| `admin_action` | a privileged action an admin took (verify, suspend, settings, export, refunds…) | `admin_actions` |
| `access_denied` | a request that was refused and recorded (401, 403, 400, including console denials) | `phi_access_log`, `success = false` |
| `admin_read` | a successful admin report or console read | `phi_access_log`, `success = true`, action `admin.*` |

Newest first (ties by id, descending). Response `200`:

```json
{
  "success": true,
  "data": {
    "range": { "from": "2026-08-15", "to": "2026-11-12", "days": 90 },
    "type": null,
    "items": [
      {
        "id": "uuid",
        "type": "admin_action",
        "at": "2026-11-12T09:12:00.000Z",
        "actor_id": "uuid",
        "actor_role": null,
        "action": "verify_provider",
        "target_type": "provider",
        "target_id": "uuid",
        "outcome": "success",
        "status_code": null
      }
    ]
  },
  "meta": { "total": 1759, "limit": 50, "offset": 0 }
}
```

A row has exactly these ten fields. `actor_id` is the authenticated account id (the JWT subject) in every row; an unauthenticated attempt is `anonymous`. For access rows `target_type` is the kind of resource (`admin_console`, `care_team`, `profile`…), `target_id` is always `null`, and `status_code` is the HTTP status. **Never returned:** the request path, a payload, the `details` of an admin action (notes, reasons, document ids), a profile id, IP address, user agent, or any patient data.

## Errors

| Status | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | unknown or malformed parameter (`state`, `type`, `limit`, `offset`, a date, an unknown name) |
| 400 | `INVALID_RANGE` | `from` after `to`, or more than 366 days |
| 401 | `UNAUTHORIZED` / `TOKEN_REVOKED` | no, bad or logged-out token |
| 403 | `FORBIDDEN` | not an admin or super admin, or the token lacks `admin_console:read` |
| 429 | `RATE_LIMITED` | more than 60 requests a minute from this account |

## Environment and deployment

No new environment variable. No migration. Seed `admin_console:read` (`bun run db:seed` in auth-service). The routes sit behind the existing gateway admin proxy.

## Tests

`apps/user-provider-service/test/admin-console.e2e.ts`: real logins and real admin routes; every card compared with independently written SQL (counting, ordering, merging and suppression); access rules (401, 403 for user, provider and permission without role, revoked token, 429); bad parameters; denial and success audit rows with their detail.
