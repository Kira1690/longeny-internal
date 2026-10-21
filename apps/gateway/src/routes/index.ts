import { GATEWAY_DOWNSTREAMS, type GatewayDownstream } from '@longeny/config';
import { requireAuth, requireRole } from '@longeny/middleware';
import { UserRole } from '@longeny/types';
import Elysia from 'elysia';
import { getConfig } from '../config/index.js';
import { type Probe, summariseHealth } from '../health/summarise.js';
import { optionalAuth } from '../middleware/optional-auth.js';
import { proxyRequest } from '../proxy.js';

// biome-ignore lint/suspicious/noExplicitAny: Elysia's chained type cannot be expressed as bare Elysia
export function createRoutes(): any {
  const config = getConfig();

  const AUTH_URL = config.AUTH_SERVICE_URL;
  const USER_PROVIDER_URL = config.USER_PROVIDER_SERVICE_URL;
  const BOOKING_URL = config.BOOKING_SERVICE_URL;
  const AI_CONTENT_URL = config.AI_CONTENT_SERVICE_URL;
  const PAYMENT_URL = config.PAYMENT_SERVICE_URL;

  // ── Health ──
  //
  // /health/live is the gateway process alone: it answers, so it is up.
  // /health is the aggregate, and 503 only when a service that is supposed to
  // be deployed here is not healthy. See health/summarise.ts.
  const downstreamUrls: Record<GatewayDownstream, string> = {
    auth: AUTH_URL,
    'user-provider': USER_PROVIDER_URL,
    booking: BOOKING_URL,
    'ai-content': AI_CONTENT_URL,
    payment: PAYMENT_URL,
  };
  const absent = config.GATEWAY_ABSENT_SERVICES;

  const healthRoute = new Elysia()
    .get('/health/live', () => ({ gateway: 'healthy', timestamp: new Date().toISOString() }))
    .get('/health', async () => {
      // Absent services are not probed: a stray process on their port says
      // nothing about this environment.
      const toProbe = GATEWAY_DOWNSTREAMS.filter((name) => !absent.includes(name));
      const probes: Probe[] = await Promise.all(
        toProbe.map(async (name) => {
          try {
            const res = await fetch(`${downstreamUrls[name]}/health`, {
              signal: AbortSignal.timeout(3000),
            });
            return {
              name,
              status: res.ok ? ('healthy' as const) : ('unhealthy' as const),
              statusCode: res.status,
            };
          } catch {
            return { name, status: 'unreachable' as const };
          }
        }),
      );

      const report = summariseHealth(GATEWAY_DOWNSTREAMS, absent, probes);
      return new Response(JSON.stringify({ ...report, timestamp: new Date().toISOString() }), {
        status: report.status === 'healthy' ? 200 : 503,
        headers: { 'Content-Type': 'application/json' },
      });
    });

  // ── Auth routes (public — login, register, refresh, etc.) ──
  const authProxy = new Elysia().all('/api/v1/auth/*', (ctx) => proxyRequest(ctx, AUTH_URL));

  // ── Webhook routes (public — Stripe signature verification) ──
  const webhookProxy = new Elysia().all('/api/v1/payments/webhooks/*', (ctx) =>
    proxyRequest(ctx, PAYMENT_URL),
  );

  // ── User & Provider routes (require auth) ──
  const usersProxy = new Elysia()
    .use(requireAuth())
    .all('/api/v1/users/*', (ctx) => proxyRequest(ctx, USER_PROVIDER_URL));

  // `/users/*` does not match `/users`, the admin user list. Admin role at the edge, as for /admin/*.
  const usersListProxy = new Elysia()
    .use(requireAuth())
    .use(requireRole(UserRole.ADMIN, UserRole.SUPER_ADMIN))
    .all('/api/v1/users', (ctx) => proxyRequest(ctx, USER_PROVIDER_URL));

  // ── Provider & Marketplace routes (optional auth) ──
  const providersProxy = new Elysia()
    .use(optionalAuth())
    .all('/api/v1/providers', (ctx) => proxyRequest(ctx, USER_PROVIDER_URL))
    .all('/api/v1/providers/*', (ctx) => proxyRequest(ctx, USER_PROVIDER_URL))
    .all('/api/v1/marketplace', (ctx) => proxyRequest(ctx, USER_PROVIDER_URL))
    .all('/api/v1/marketplace/*', (ctx) => proxyRequest(ctx, USER_PROVIDER_URL));

  // ── Admin routes (require auth + admin role) ──
  const adminProxy = new Elysia()
    .use(requireAuth())
    .use(requireRole(UserRole.ADMIN, UserRole.SUPER_ADMIN))
    .all('/api/v1/admin/*', (ctx) => proxyRequest(ctx, USER_PROVIDER_URL));

  // ── RRO intake and AI results (require auth) ──
  //
  // ai-content holds the intake, the classifications and the reports; the
  // classifier itself is /internal and stays unreachable from here.
  const intakeProxy = new Elysia()
    .use(requireAuth())
    .all('/api/v1/intake', (ctx) => proxyRequest(ctx, AI_CONTENT_URL))
    .all('/api/v1/intake/*', (ctx) => proxyRequest(ctx, AI_CONTENT_URL))
    .all('/api/v1/rro/*', (ctx) => proxyRequest(ctx, AI_CONTENT_URL));

  // The reports timeline lives in ai-content while the rest of /profiles is
  // user-provider's, so this one path is routed before the profiles proxy.
  // Elysia matches in registration order, and a wildcard registered later does
  // not shadow a specific path registered earlier.
  const reportsProxy = new Elysia()
    .use(requireAuth())
    .all('/api/v1/profiles/:profileId/reports', (ctx) => proxyRequest(ctx, AI_CONTENT_URL))
    // One report by its own id: details, confirm upload, text, download, access log.
    .all('/api/v1/reports/:reportId', (ctx) => proxyRequest(ctx, AI_CONTENT_URL))
    .all('/api/v1/reports/:reportId/*', (ctx) => proxyRequest(ctx, AI_CONTENT_URL))
    // Values read out of reports and where they sit against the reference tiers.
    .all('/api/v1/profiles/:profileId/benchmarks', (ctx) => proxyRequest(ctx, AI_CONTENT_URL))
    .all('/api/v1/profiles/:profileId/readings', (ctx) => proxyRequest(ctx, AI_CONTENT_URL))
    .all('/api/v1/readings/:readingId', (ctx) => proxyRequest(ctx, AI_CONTENT_URL))
    .all('/api/v1/readings/:readingId/*', (ctx) => proxyRequest(ctx, AI_CONTENT_URL))
    .all('/api/v1/biomarkers/*', (ctx) => proxyRequest(ctx, AI_CONTENT_URL));

  // ── Profile routes — multi-profile / family (require auth) ──
  // The service re-verifies the token and owns the "is this profile yours"
  // check; the gateway only decides that the path is reachable at all.
  // /internal/* is deliberately absent: those routes are HMAC-only and must not
  // be reachable from outside.
  //
  // The care team (`/profiles/:pid/care-team`, `.../care-team/:mid`,
  // `.../care-team/:mid/consent`) and the care plans (`/profiles/:pid/care-plans`,
  // `.../care-plans/:id`, `.../versions/:v`, `.../approve`, `.../archive`) are
  // user-provider's and already fall under the wildcard below, so they need no
  // route of their own. The gateway does not narrow them by role: who may add a
  // member, approve a plan or read a draft depends on the caller's membership of
  // that profile, which only the service can see.
  //
  // The ai-content paths that live UNDER /profiles/:id are spelled out in `profileAiProxy` below and
  // are matched before this wildcard (G99). `/profiles/:id/outcome-review` and
  // `/profiles/:id/care-plan/tasks` stay user-provider's, so those two are never wildcarded.
  //
  // `/dashboard` (G121) is the account-level list (one card per profile of the caller); the
  // per-profile `/profiles/:id/dashboard` falls under the wildcard.
  const profilesProxy = new Elysia()
    .use(requireAuth())
    .all('/api/v1/profiles', (ctx) => proxyRequest(ctx, USER_PROVIDER_URL))
    .all('/api/v1/profiles/*', (ctx) => proxyRequest(ctx, USER_PROVIDER_URL))
    .all('/api/v1/dashboard', (ctx) => proxyRequest(ctx, USER_PROVIDER_URL));

  // ── ai-content routes nested under a profile (require auth) ──
  //
  // One entry per path, never a wildcard: user-provider owns the rest of /profiles/:id/*, including
  // paths that share a prefix with these (`outcome-review`, `care-plan/tasks`). Before this block the
  // wildcard sent all four to user-provider, which answered 404 (G99).
  //   POST /profiles/:id/outcome-review/narrative    generate (model call, outcome.narrative budget)
  //   GET  /profiles/:id/outcome-review/narratives   stored narratives
  //   POST /profiles/:id/care-plan/draft             care plan draft (model call, care_plan.draft budget)
  //   POST /profiles/:id/rro/domain-classification   domain classification (model call)
  const profileAiProxy = new Elysia()
    .use(requireAuth())
    .all('/api/v1/profiles/:profileId/outcome-review/narrative', (ctx) =>
      proxyRequest(ctx, AI_CONTENT_URL),
    )
    .all('/api/v1/profiles/:profileId/outcome-review/narratives', (ctx) =>
      proxyRequest(ctx, AI_CONTENT_URL),
    )
    .all('/api/v1/profiles/:profileId/care-plan/draft', (ctx) => proxyRequest(ctx, AI_CONTENT_URL))
    .all('/api/v1/profiles/:profileId/rro/domain-classification', (ctx) =>
      proxyRequest(ctx, AI_CONTENT_URL),
    );

  // ── Verified consent: the emailed link (PUBLIC, no login) ──
  //
  // The person who opens the link has no account. There is no auth middleware here by design: the
  // single-use token in the link is the credential, and user-provider checks it. Abuse is bounded
  // twice: the gateway's own per-address budget (RATE_LIMIT_MAX_REQUESTS, every route) and the
  // service's `consent-public` budget (20 a minute per address, docs/33), which answers with the
  // X-RateLimit-* headers a client sees. The gateway forwards the client address in X-Forwarded-For,
  // which is what the service counts (G144). Owner routes (`/profiles/:id/consent-verification*`)
  // are authenticated and fall under the profiles wildcard.
  const consentPublicProxy = new Elysia()
    .all('/api/v1/consent/verify', (ctx) => proxyRequest(ctx, USER_PROVIDER_URL))
    .all('/api/v1/consent/decline', (ctx) => proxyRequest(ctx, USER_PROVIDER_URL));

  // ── Care team: the provider's own patient list (require auth + provider role) ──
  //
  // The one care-team path that is not nested under a profile, so the profiles
  // proxy does not cover it. Only this exact path is routed: anything else under
  // /care-team stays unreachable until it is added here on purpose. Admins are
  // not let through; the list is the caller's own memberships, and an admin has
  // none. The service still resolves the caller's memberships itself.
  const careTeamProxy = new Elysia()
    .use(requireAuth())
    .use(requireRole(UserRole.PROVIDER))
    .all('/api/v1/care-team/my-patients', (ctx) => proxyRequest(ctx, USER_PROVIDER_URL));

  // ── Progress routes (require auth) ──
  const progressProxy = new Elysia()
    .use(requireAuth())
    .all('/api/v1/progress/*', (ctx) => proxyRequest(ctx, USER_PROVIDER_URL));

  // ── Booking routes (require auth) ──
  // The collection roots are spelled out: `/bookings/*` does not match `/bookings`, so
  // `POST /bookings` (create) and `GET /bookings` (list) — the two calls a client makes first —
  // fell through to the 404 catch-all. Same for `GET /notifications`.
  const bookingProxy = new Elysia()
    .use(requireAuth())
    .all('/api/v1/bookings', (ctx) => proxyRequest(ctx, BOOKING_URL))
    .all('/api/v1/bookings/*', (ctx) => proxyRequest(ctx, BOOKING_URL))
    .all('/api/v1/notifications', (ctx) => proxyRequest(ctx, BOOKING_URL))
    .all('/api/v1/notifications/*', (ctx) => proxyRequest(ctx, BOOKING_URL));

  // ── AI routes — patient onboarding and patient agent only ──
  const aiProxy = new Elysia()
    .use(requireAuth())
    .all('/api/v1/ai/onboarding', (ctx) => proxyRequest(ctx, AI_CONTENT_URL))
    .all('/api/v1/ai/onboarding/*', (ctx) => proxyRequest(ctx, AI_CONTENT_URL))
    .all('/api/v1/ai/sessions/*', (ctx) => proxyRequest(ctx, AI_CONTENT_URL))
    .all('/api/v1/ai/patient-agent/:patientId/session', (ctx) => proxyRequest(ctx, AI_CONTENT_URL))
    .all('/api/v1/ai/patient-agent/:patientId/answer', (ctx) => proxyRequest(ctx, AI_CONTENT_URL))
    .all('/api/v1/ai/patient-agent/:patientId/stream/:sessionId', (ctx) =>
      proxyRequest(ctx, AI_CONTENT_URL),
    );

  // ── Payment routes (require auth) ──
  const paymentProxy = new Elysia()
    .use(requireAuth())
    .all('/api/v1/payments/*', (ctx) => proxyRequest(ctx, PAYMENT_URL));

  return new Elysia()
    .use(healthRoute)
    .use(authProxy)
    .use(webhookProxy)
    .use(consentPublicProxy)
    .use(usersProxy)
    .use(usersListProxy)
    .use(providersProxy)
    .use(adminProxy)
    .use(intakeProxy)
    .use(reportsProxy)
    .use(profileAiProxy)
    .use(profilesProxy)
    .use(careTeamProxy)
    .use(progressProxy)
    .use(bookingProxy)
    .use(aiProxy)
    .use(paymentProxy);
}
