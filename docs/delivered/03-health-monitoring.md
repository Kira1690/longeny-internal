# Health Monitoring

## Gateway Health Endpoint

```
GET http://localhost:4001/health
```

No authentication required.

### Response Format

A service can be marked as not deployed in an environment (backend variable `GATEWAY_ABSENT_SERVICES`, e.g. `booking,payment`). It is reported as `not_deployed`, is not probed, and does not make the gateway unhealthy.

**Every expected service healthy — 200 OK:**

```json
{
  "status": "healthy",
  "gateway": "healthy",
  "services": [
    { "name": "auth",          "expected": true,  "status": "healthy", "statusCode": 200 },
    { "name": "user-provider", "expected": true,  "status": "healthy", "statusCode": 200 },
    { "name": "booking",       "expected": false, "status": "not_deployed" },
    { "name": "ai-content",    "expected": true,  "status": "healthy", "statusCode": 200 },
    { "name": "payment",       "expected": false, "status": "not_deployed" }
  ],
  "failing": [],
  "notDeployed": ["booking", "payment"],
  "timestamp": "2026-09-18T10:00:00.000Z"
}
```

**An expected service down — 503 Service Unavailable:**

```json
{
  "status": "unhealthy",
  "gateway": "healthy",
  "services": [
    { "name": "auth",          "expected": true,  "status": "healthy",     "statusCode": 200 },
    { "name": "user-provider", "expected": true,  "status": "unreachable" },
    { "name": "booking",       "expected": false, "status": "not_deployed" },
    { "name": "ai-content",    "expected": true,  "status": "unhealthy",   "statusCode": 503 },
    { "name": "payment",       "expected": false, "status": "not_deployed" }
  ],
  "failing": ["user-provider", "ai-content"],
  "notDeployed": ["booking", "payment"],
  "timestamp": "2026-09-18T10:00:00.000Z"
}
```

### Field Meanings

| Field | Values | Meaning |
|-------|--------|---------|
| `status` (top-level) | `healthy` / `unhealthy` | `healthy` only when every expected service is healthy |
| `gateway` | `healthy` | Gateway itself is always `healthy` if responding |
| `services[].expected` | `true` / `false` | Whether the service is deployed in this environment |
| `services[].status` | `healthy` | Service responded with 2xx |
| `services[].status` | `unhealthy` | Service responded but with non-2xx status |
| `services[].status` | `unreachable` | Connection refused, timeout (3s), or DNS failure |
| `services[].status` | `not_deployed` | Not deployed in this environment; not probed, not a fault |
| `failing` | names | Expected services that are not healthy — the thing to act on |
| `notDeployed` | names | Services not deployed here |

### Liveness only

```
GET http://localhost:4001/health/live
```

Answers 200 whenever the gateway process is up, without checking anything behind it.

Each service probe has a 3-second timeout. If a service takes longer than 3 seconds to respond, it is reported as `unreachable`.

---

## Auth Service Health (Direct)

```
GET http://localhost:4002/health
```

```json
{
  "status": "ok",
  "service": "auth-service",
  "timestamp": "2026-04-11T06:00:00.000Z"
}
```

Always returns 200 if the auth service process is running. Does not check database or Redis connectivity.

---

## Week 1 Expected State

During Week 1, only `auth` is a real service. The other four services may be skeleton processes (responding with 200 from a health endpoint but not implementing business logic) or completely absent.

Expected Week 1 gateway health result:

- `status`: `"unhealthy"` (if any expected non-auth service is unreachable) or `"healthy"`
- `auth.status`: `"healthy"` — must be healthy for any auth flows to work

---

## Frontend Handling of Degraded State

```js
async function checkHealth() {
  const res = await fetch('http://localhost:4001/health');
  const body = await res.json();

  const authService = body.services?.find(s => s.name === 'auth');

  if (authService?.status !== 'healthy') {
    // Auth is down — disable login/register UI, show maintenance banner
    showMaintenanceBanner('Authentication service is temporarily unavailable.');
    return;
  }

  if (body.status === 'unhealthy') {
    // Some non-auth services are down — show partial availability warning
    // `failing` lists only expected services; not-deployed ones are left out
    console.warn('Unavailable services:', body.failing);
    // Optionally disable features that depend on those services
  }
}
```

Recommended: poll `/health` every 30–60 seconds in the background, or check once on app startup and when network connectivity is restored.

---

## HTTP Status Codes

| HTTP Status | Meaning |
|-------------|---------|
| 200 | Every expected downstream service is healthy |
| 503 | Gateway is up but at least one downstream service is unhealthy or unreachable |
