# 38. Security review (V-W14-2)

Internal. Scope: the six services, the shared middleware, the gateway, the repository (secrets,
dependencies), and the infrastructure definitions (read only). Every claim below is backed by a suite
that runs against real services with real logins (no mocks, no seeded rows); how to run each is in
the last section.

## 1. Threat model

| Asset | Who can reach it | Main threats | Where it is defended |
|-------|------------------|--------------|----------------------|
| Patient health data (profiles, reports, care plans) | Browser through ALB, gateway, services | Broken access control (another profile, another role), token theft or forgery, over-long sessions | JWT HS256 pinned, Redis revocation, role and permission guards on every route, profile-scoped queries, route matrix (section 5) |
| Login, registration, reset, consent links | Anyone on the internet | Brute force, credential stuffing, enumeration, rate-limit evasion by spoofed addresses | Address-keyed budgets keyed on the trusted client address (G42, section 2), per-account budgets |
| Service-to-service `/internal/*` | Other services only | Forged callers, replay | HMAC over method, path, timestamp and body; not routed by the gateway; scoped rate budget per service name |
| Secrets (JWT, HMAC, encryption, payment, AWS) | Repository readers, CI logs | Commit of a key, a published default in production | `scripts/security-scan.sh`, production refuses the default administrator password (section 6) |
| Browser sessions | Any site the user visits | Cross-origin reads, clickjacking, MIME sniffing, caching of PHI | CORS allow-list, security headers, `Cache-Control: no-store` (section 3) |
| Dependencies | Supply chain | Known vulnerable packages | `bun audit`, overrides (section 7) |

Out of scope here and listed in section 9: TLS termination, WAF, secrets manager, rotation of the
development credentials.

## 2. G42: who is the caller (trusted proxy)

**Defect.** `clientAddress` took the first `X-Forwarded-For` value, then `X-Real-IP`. Both are
written by the caller. One socket could send a fresh value per request and never reach a limit
(login, register, consent link, public provider search), could fill another person's budget, and
could write any address into `audit_logs.ip_address`. The gateway also forwarded the raw header
unchanged.

**Design** (`packages/middleware/src/trusted-proxy.ts`).

1. `requestContext()` records the TCP peer of every request (`server.requestIP`).
2. `TRUSTED_PROXY_CIDRS` (comma separated CIDRs or addresses, IPv4 and IPv6) lists the proxies we run.
   **Empty (the default) trusts nothing**: the client is the socket address and both headers are
   ignored. A malformed entry stops the service at boot.
3. If the peer is a trusted proxy, the chain `X-Forwarded-For entries + peer` is walked from the
   right; the first hop that is not trusted is the client. A forged leftmost entry is never reached.
   A malformed entry stops the walk at the proxy that forwarded it. `X-Real-IP` is used only from a
   trusted peer with no `X-Forwarded-For`.
4. Unknown peer (not a socket request) is the literal `unknown`: one shared bucket, fail closed.
5. All addresses are 128-bit values, so `::ffff:10.0.0.5` and `10.0.0.5` are the same hop.

Every consumer calls the same function: rate limits, request audit (`audit.ts`), auth login and RBAC
controllers (`getIp`), and the gateway, which now rewrites `X-Forwarded-For` and `X-Real-IP` to the
resolved client instead of forwarding the claim.

**Configuration.**

| Environment | `TRUSTED_PROXY_CIDRS` |
|-------------|-----------------------|
| Local, e2e runner (`scripts/run-e2e.sh` exports it) | `127.0.0.1/32,::1/128` |
| AWS | the VPC CIDR the ALB and the gateway live in. The ALB reaches the services in private subnets, so the peer is always a VPC address |
| Not set | no proxy trusted. Behind a load balancer this makes every user share the balancer's address: set it |

**Proof** (`testing/security-ratelimit.e2e.ts`, own service instances, real exploit through
`curl --interface 127.0.0.N` so the socket address really differs):

- Untrusted peer rotating a forged `X-Forwarded-For` and `X-Real-IP` on every request: five 401s,
  then 429. Before the fix every request got a 401. No counter exists under any forged address.
- Independent real addresses each have their own budget.
- Malformed and chained headers are ignored; with a trusted peer the right-most untrusted hop is
  counted (the chain "claim, real" counts "real").
- Loopback-trusted peer does rotate by header (this is the documented trust, used by the runner).
- Through the gateway the real client address reaches auth; `audit_logs.ip_address` stores the
  socket address, not the claim.
- `auth-rbac` e2e §8 passes against the production login limit (5 per 15 minutes), twice.
- 29 unit tests of the parser and the walk (`packages/middleware/test/trusted-proxy.test.ts`).

## 3. Header hardening and CORS

Sent by every service and the gateway (`packages/middleware/src/security-headers.ts`, composed into
`cors()`):

| Header | Value |
|--------|-------|
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `no-referrer` |
| `X-Frame-Options` | `DENY` |
| `Content-Security-Policy` | `frame-ancestors 'none'` (the services return JSON, not pages) |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=(), payment=(), usb=()` |
| `Cache-Control` | `no-store` (health data is never cached by a browser or shared cache) |
| `Strict-Transport-Security` | **only when `HSTS_MAX_AGE_SECONDS` > 0.** Leave unset until the ALB serves HTTPS (section 9); HSTS over plain HTTP is ignored by browsers and would be wrong to promise |

No `Server` or `X-Powered-By` is sent.

CORS (`cors.ts`): `CORS_ORIGIN` is an exact-match list; `*` and `null` are rejected at boot. The
`Access-Control-Allow-*` headers are sent only to an allowed `Origin`, with `Vary: Origin`; another
origin gets nothing it can use; an origin that merely starts with the allowed one is refused. Allowed
request headers include `Authorization` and `X-Active-Profile-Id`; the HMAC headers are not allowed
from a browser. `OPTIONS` is answered with a 204 before any route guard runs. Found and fixed: the
gateway answered a preflight on an authenticated path with 401.

Error bodies: SQLSTATE class 22 (bad uuid or value) is now 400 `VALIDATION_ERROR` everywhere (it was
500); an unreachable dependency is 503 `UPSTREAM_UNAVAILABLE`; no stack, SQL or path in any body
(checked on 9 request kinds per service).

Proof: `testing/security-headers.e2e.ts` (218 checks) and `packages/middleware/test/headers-and-errors.test.ts`.

## 4. Token handling

HS256 only (`algorithms: ['HS256']` in `auth.ts`, the gateway `optional-auth.ts` and `token.service.ts`);
the algorithm in the token header is never trusted. Checked on every guarded route, direct and through
the gateway: no token, garbage, wrong scheme, wrong secret, edited payload, `alg: none`, HS512, a real
expired token (a separate auth instance with a 1 second expiry), a token revoked by real logout.

Lifecycle (route-matrix section J, real flows): logout-all, password change and role change invalidate
older tokens on all services. A suspended or deactivated credential (internal auth status route)
loses its tokens at once (`includeCurrentSecond`) and cannot refresh or log in.

Guards now run before body validation (`onTransform`), so an unauthenticated caller sees 401 and never
a 400 that describes the schema.

## 5. RBAC and negative matrix

`testing/route-matrix.e2e.ts` reads the compiled route table of each service
(`scripts/security-routes.ts`, guard metadata from `guard-audit.ts`) and attacks every route.

| Service | Routes | In the matrix | HMAC internal | Health/docs | Requests |
|---------|-------:|--------------:|--------------:|------------:|---------:|
| auth | 32 | 24 | 5 | 3 | 361 |
| user-provider | 217 | 186 | 28 | 3 | 3069 |
| booking | 38 | 30 | 5 | 3 | 502 |
| ai-content | 103 | 85 | 15 | 3 | 1507 |
| payment | 31 | 24 | 4 | 3 | 396 |
| gateway (same routes, public entry) | 349 | 300 | n/a | | |

Per route: A no token; B garbage and wrong scheme; C forged and expired tokens; D revoked token;
E a plain account and an account with a role holding no permission against the guard's own role and
permission list (403 required); F no 5xx, stack, SQL; G wrong method; H malformed JSON; I hostile path
parameters; W any self-service 2xx write is recorded and justified. Destructive routes run on
disposable accounts. Gateway extras: forged `X-User-*` headers, path traversal to `/internal`. HMAC
section: unsigned, bad signature, stale and future timestamps, non-numeric timestamp, signature for
another path, none reachable through the gateway.

Findings from the matrix are in section 8.

## 6. Secrets scan and the production seed guard

`scripts/security-scan.sh [--history] [--seed-test]` (CI step `security-scan`, full history):
tracked key/env/state files, `.gitignore` coverage, 9 high-risk patterns in the tree and in every
branch's history. Output is `file:line` and the pattern name only. Allowlist:
`scripts/security-scan.allow` (path, pattern, reason).

Result today: clean. No private key, live payment key, token or JWT literal in the tree or history; no
key or env file was ever added except `.env.example` and `infrastructure/terraform/plan.tfplan`
(allowlisted, G183). The only AWS-shaped string is the invalid sentinel `AKIAEXAMPLEDEADLOCAL` that
tests assert never appears in output (8 test files).

Known committed credentials (development only): `longeny_dev_password` (CI database,
docker-compose), seed defaults for `admin@longeny.com` and `superadmin@longeny.com`. **Production
guard** (`apps/auth-service/src/db/seed-guard.ts`): the seeder creates these accounts only when
`NODE_ENV` is `development` or `test`, and `seedTestCredentials` throws if called otherwise, so a
deployment cannot boot with the published password. Tested by running the real seeder with
`NODE_ENV=production` (`apps/auth-service/test/seed-guard.test.ts`).

## 7. Dependency audit

`bun audit` before: 56 findings (20 high, 34 moderate, 2 low). After overrides in the root
`package.json` (no new package; same major lines; typecheck 15/15 and every suite re-run):

| Package | Was | Now | Reason |
|---------|-----|-----|--------|
| elysia | 1.4.28 | 1.4.30 | high: algorithmic complexity |
| drizzle-orm | 0.36.4 | 0.45.4 | high: SQL injection through unescaped identifiers (we do not build identifiers from input; fixed anyway) |
| nodemailer | 9.0.5 | 10.1.7 | 2 high, 5 moderate (address parser DoS, domain bypass) |
| axios (razorpay) | 1.14.0 | 1.20.0 | 34 advisories |
| form-data, follow-redirects, qs, nanoid, fast-xml-parser, fast-xml-builder | | latest patch | high/moderate |
| turbo (dev) | 2.9.4 | 2.11.10 | low, moderate |

**Accepted (2 moderate, G179):** `esbuild <=0.24.2` pulled by `drizzle-kit` (a developer tool: the
advisory is the esbuild dev server, which we never run) and `uuid <11.1.1` pulled by `googleapis`
(exploitable only when a caller passes its own buffer to v3/v5/v6; not our call path). Revisit when
`drizzle-kit` and `googleapis` release.

## 8. Findings

| ID | Severity | Finding | Status | G row |
|----|----------|---------|--------|-------|
| F-01 | High | Rate-limit and audit address spoofable by `X-Forwarded-For` / `X-Real-IP` (G42) | Fixed, proven | G176 |
| F-02 | High | Admin suspend/deactivate (`user-provider admin.service.updateUserStatus`) only sets `users.status`; the account keeps logging in and its token keeps working | **Open** in user-provider (not my file). Auth side built and tested: `PUT /internal/auth/credentials/:id/status` revokes sessions and tokens. Patch in the report | G181 |
| F-03 | Medium | Public `POST /auth/logout` blacklisted an unverified `jti`: anyone who knew a jti could log that user out | Fixed (signature verified) | G177 |
| F-04 | Medium | Guards ran after body validation: unauthenticated callers received schema details | Fixed (`onTransform`) | G177 |
| F-05 | Medium | Refresh of a suspended or deactivated account was allowed | Fixed | G177 |
| F-06 | Medium | booking notification preferences: mass assignment of `user_id` and 500 | Fixed | G177 |
| F-07 | Low | HMAC accepted a non-numeric timestamp (NaN age) | Fixed | G177 |
| F-08 | Low | 500 on a bad uuid in a path (all services); 500 on `verify-email` with a bad token | Fixed centrally (SQLSTATE 22 to 400) | G177 |
| F-09 | Low | Revocation key TTL was a literal 900 s, not the access expiry | Fixed | G177 |
| F-10 | Low | CORS: wildcard configurable; gateway preflight 401 | Fixed | G178 |
| F-11 | Medium | Default administrator password could be seeded in any environment | Fixed (guard) | G180 |
| F-12 | Low | `progress` review and reminder routes: empty body gives 500 (user-provider) | Open, patch given | G182 |
| F-13 | Low | `plan.tfplan` tracked; `.gitignore` lacks `.env.*`, `*.pem`, `*.tfstate*`, `*.tfplan` | Open (infra owner) | G183 |
| F-14 | Medium | `DELETE /users/me` and `/users/me/gdpr-erase` act on a bare access token, no re-authentication or confirmation | Open (user-provider) | G184 |
| F-15 | Low | Duplicate X-Forwarded-For parsing in 6 user-provider / ai-content files bypasses the fixed function | Open, patch given | G185 |
| F-16 | Info | `requireConsent` (middleware) calls `/internal/consents` without HMAC; apparently unused | Open | G187 |

## 9. Accepted risks and production residuals (not done by this card)

- TLS: the ALB listeners are HTTP only today. Add an ACM certificate and HTTPS listener, redirect
  80 to 443, then set `HSTS_MAX_AGE_SECONDS` (start at 300, then 31536000) (Milan).
- WAF in front of the ALB (rate rules, managed rule sets).
- Secrets manager for `JWT_*`, `HMAC_SECRET`, `ENCRYPTION_KEY`, payment keys instead of files on the box.
- Rotate the development credentials that were shared or committed; set `TRUSTED_PROXY_CIDRS` to the
  VPC range in every environment file.
- Services listen on all interfaces; confirm the security groups allow only the ALB and the gateway.
- AI agent (`:8000`) and its routes are outside this matrix; they return 503 when the agent is down.
All tracked as G188.

## 10. How to run

```
set -a; source .env; set +a
scripts/security-stack.sh up        # private stack on 3350-3355, trusts loopback
bun run testing/route-matrix.e2e.ts
bun run testing/security-headers.e2e.ts
bun run testing/security-ratelimit.e2e.ts
bun test packages/middleware/test
bun test apps/auth-service/test/seed-guard.test.ts
scripts/security-stack.sh down
scripts/security-scan.sh --history
bun audit
```

`scripts/run-e2e.sh` runs the five security suites in its "V-W14-2 security" block.
