# LONGENY — Frontend Developer Documentation

## Gateway Swagger UI (primary testing tool)

| Resource | URL |
|----------|-----|
| Aggregated Swagger | [http://localhost:4001/docs](http://localhost:4001/docs) |
| Swagger JSON | [http://localhost:4001/docs/json](http://localhost:4001/docs/json) |
| Health Check (aggregated) | [http://localhost:4001/health](http://localhost:4001/health) |

The Gateway at port 4001 is the single entry point for all API calls. Login once in Swagger, test everything from one place.

## Documentation Index

| # | Document | Description |
|---|----------|-------------|
| 00 | [Getting Started](./00-getting-started.md) | Setup, install, run locally, ports, test accounts |
| 01 | [Auth API Reference](./01-auth-api.md) | Auth endpoints — login, register, sessions, RBAC |
| 02 | [Integration Guide](./02-integration-guide.md) | Service-to-service integration patterns |
| 03 | [Health & Monitoring](./03-health-monitoring.md) | Health check endpoints, status codes |
| 04 | [Swagger Testing Guide](./04-swagger-testing-guide.md) | End-to-end test flows via Swagger UI |
| 05 | [User API Reference](./05-user-api.md) | User profile, health profile, preferences |
| 06 | [Provider API Reference](./06-provider-api.md) | Provider registration, profile management |
| 07 | [Provider Onboarding API](./07-provider-onboarding-api.md) | 12-section physician onboarding + admin review |
| 08 | [JWT Token Guide](./08-jwt-token-guide.md) | Token structure, refresh flow, React interceptor |
| 09 | [Error Handling](./09-error-handling.md) | Error formats, codes, validation errors |
| 10 | [Frontend Integration Examples](./10-frontend-integration-examples.md) | AuthContext, login page, protected routes |
| 13 | [Marketplace API Reference](./13-marketplace-api.md) | Unified search, featured, trending, saved items, recommendations |
| 14 | [Provider Onboarding Demo Guide](./14-onboarding-demo-guide.md) | End-to-end walkthrough for testing the full onboarding + admin review flow |
| 16 | [Family Profiles API](./16-family-profiles-api.md) | One account, many people — profiles, consent, care stage, reaching a dependent |
| 17 | [Adding a Family Member](./17-adding-family-members.md) | The one call that adds a person to an account, and what happens on its own |
| 18 | [Intake and RRO AI](./18-intake-and-rro-ai.md) | The intake questionnaire, the care-stage result the model produces, the pre-consult summary, and a person's report timeline |
| 19 | [Reports API](./19-reports-api.md) | Upload a report for yourself or a family member, track its care stage and reading status, read its text (OCR for scans and photos), download, correct, remove, see who opened it |
| 20 | [Lab values and benchmarks](./20-readings-and-benchmarks.md) | Read values out of a report, see where each sits against the reference tiers, the table API by panel, and how a clinician confirms, rejects or corrects a value |

## What's Live (Week 6)

| Service | Port | Status | Endpoints |
|---------|------|--------|-----------|
| Gateway | 4001 | Live — aggregated Swagger + routing | All below |
| Auth Service | 4002 | Live — all auth endpoints | Login, register, sessions, RBAC, consents |
| User/Provider | 4003 | Live — users, providers, onboarding, marketplace, family profiles | Users, providers, 12-section onboarding, marketplace search, profiles + consent + care stage |
| Booking | 4004 | Not yet | — |
| AI/Content | 4005 | Not yet | — |
| Payment | 4006 | Not yet | — |

## Endpoint Summary

### Auth (`/api/v1/auth/`)
| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/v1/auth/register` | No | Create account |
| POST | `/api/v1/auth/login` | No | Login → accessToken + refreshToken |
| POST | `/api/v1/auth/refresh` | No | Rotate tokens |
| POST | `/api/v1/auth/logout` | Bearer | Revoke current session |
| POST | `/api/v1/auth/logout-all` | Bearer | Revoke all sessions |
| POST | `/api/v1/auth/google` | No | Google OAuth |
| POST | `/api/v1/auth/verify-email` | No | Verify email token |
| POST | `/api/v1/auth/forgot-password` | No | Request password reset |
| POST | `/api/v1/auth/reset-password` | No | Reset with token |
| POST | `/api/v1/auth/verify-token` | No | Validate a token |
| POST | `/api/v1/auth/change-password` | Bearer | Change password |
| GET | `/api/v1/auth/sessions` | Bearer | List active sessions |
| DELETE | `/api/v1/auth/sessions/:id` | Bearer | Revoke a session |
| GET/POST | `/api/v1/auth/consents` | Bearer | GDPR consents |
| DELETE | `/api/v1/auth/consents/:type` | Bearer | Revoke consent |
| GET | `/api/v1/auth/audit-log` | Admin | Auth audit trail |
| GET/POST | `/api/v1/auth/roles` | Admin | Role management |
| GET/PUT | `/api/v1/auth/roles/:id/permissions` | Admin | Role permissions |
| GET/PUT | `/api/v1/auth/users/:userId/roles` | Admin | Assign roles |

### Users (`/api/v1/users/`)
| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET/PUT/DELETE | `/api/v1/users/me` | Bearer | Own profile |
| GET/PUT | `/api/v1/users/me/health-profile` | Bearer | Health profile |
| GET/PUT | `/api/v1/users/me/preferences` | Bearer | Preferences |
| GET/POST | `/api/v1/users/me/onboarding` | Bearer | User onboarding state |
| GET | `/api/v1/users/me/consents` | Bearer | Consent flags (read-only) |
| GET | `/api/v1/users` | Admin | List all users |
| GET | `/api/v1/users/:id` | Admin | Get user by ID |

### Providers (`/api/v1/providers/`)
| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/v1/providers` | No | List active providers |
| GET | `/api/v1/providers/categories` | No | Provider categories |
| GET | `/api/v1/providers/:id` | No | Provider public profile |
| POST | `/api/v1/providers/register` | Bearer | Register as provider |
| GET/PUT | `/api/v1/providers/me` | Provider | Own profile |
| GET | `/api/v1/providers/me/availability` | Provider | Own availability slots |
| PUT | `/api/v1/providers/me/availability` | Provider | Update availability |

### Marketplace (`/api/v1/marketplace/`)
| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/v1/marketplace/search` | No | Unified search with filters |
| GET | `/api/v1/marketplace/search/suggestions` | No | Autocomplete suggestions |
| GET | `/api/v1/marketplace/featured` | No | Featured listings |
| GET | `/api/v1/marketplace/trending` | No | Trending by popularity |
| GET | `/api/v1/marketplace/providers` | No | Search providers |
| GET | `/api/v1/marketplace/providers/:slug` | No | Provider detail by slug |
| GET | `/api/v1/marketplace/programs` | No | Search programs |
| GET | `/api/v1/marketplace/programs/:id` | No | Program detail |
| GET | `/api/v1/marketplace/products` | No | Search products |
| GET | `/api/v1/marketplace/products/:id` | No | Product detail |
| GET | `/api/v1/marketplace/categories` | No | All categories with children |
| GET | `/api/v1/marketplace/categories/:slug` | No | Category detail + providers |
| GET | `/api/v1/marketplace/facets` | No | Dynamic filter counts |
| GET | `/api/v1/marketplace/recommendations` | Bearer | Personalized recommendations |
| POST | `/api/v1/marketplace/saved` | Bearer | Save an item |
| GET | `/api/v1/marketplace/saved` | Bearer | List saved items |
| DELETE | `/api/v1/marketplace/saved/:id` | Bearer | Remove saved item |

### Provider Onboarding (`/api/v1/providers/me/onboarding/`)
| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/v1/providers/me/onboarding/init` | Provider | Create onboarding record |
| GET | `/api/v1/providers/me/onboarding/` | Provider | Full onboarding state |
| GET | `/api/v1/providers/me/onboarding/progress` | Provider | Completion summary |
| GET/PUT | `/api/v1/providers/me/onboarding/sections/:section` | Provider | Get/save a section |
| POST | `/api/v1/providers/me/onboarding/upload-url` | Provider | Get presigned S3 upload URL for a document |
| POST | `/api/v1/providers/me/onboarding/submit` | Provider | Submit for admin review |

### Admin Onboarding Review (`/api/v1/admin/onboarding/`)
| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/v1/admin/onboarding` | Admin / Super Admin | List all providers + onboarding status |
| GET | `/api/v1/admin/onboarding/:providerId` | Admin / Super Admin | View provider onboarding |
| GET | `/api/v1/admin/onboarding/:providerId/documents` | Admin / Super Admin | Presigned view URLs for uploaded documents |
| GET/PUT | `/api/v1/admin/onboarding/:providerId/checks` | Admin / Super Admin | 10-item verification checklist |
| PUT | `/api/v1/admin/onboarding/:providerId/status` | Super Admin only | Approve or reject |

## Test Accounts

| Role | Email | Password | Notes |
|------|-------|----------|-------|
| Provider | `dr.demo@longeny.com` | `Demo@12345` | Provider role — onboarding access |
| Admin | `admin@longeny.com` | `Admin@12345` | Admin role — can view/check, cannot approve |
| Super Admin | `superadmin@longeny.com` | `SuperAdmin123!@#` | Super admin — can approve/reject onboarding |

Create new accounts via `POST /api/v1/auth/register`.

## Base URL

```
http://localhost:4001
All endpoints: /api/v1/...
Authorization: Bearer <accessToken>
```
