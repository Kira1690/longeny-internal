/**
 * Prints the compiled route table of one service as JSON, with the guards that protect each route
 * (V-W14-2). The input of the cross-service negative matrix (testing/route-matrix.e2e.ts); also
 * useful on its own:
 *
 *   set -a; source .env; set +a
 *   bun run scripts/security-routes.ts auth|user-provider|booking|ai-content|payment|gateway [--table]
 *
 * The app is built, not started: no port is opened (the same approach as audit-rate-limits.ts).
 * Needs Postgres and Redis reachable, like the services themselves.
 */
import { auditGuards, auditRateLimits } from '@longeny/middleware';

const [service, flag] = process.argv.slice(2);

async function build(): Promise<unknown> {
  if (service === 'user-provider') {
    return (await import('../apps/user-provider-service/src/app.js')).createApp().app;
  }
  if (service === 'ai-content') {
    return (await import('../apps/ai-content-service/src/app.js')).createApp();
  }
  if (service === 'auth') return (await import('../apps/auth-service/src/app.js')).default;
  if (service === 'booking')
    return (await import('../apps/booking-service/src/app.js')).createApp().app;
  if (service === 'payment') return (await import('../apps/payment-service/src/app.js')).default;
  if (service === 'gateway') return (await import('../apps/gateway/src/app.js')).createApp();
  throw new Error(
    'usage: security-routes.ts auth|user-provider|booking|ai-content|payment|gateway',
  );
}

const app = await build();
const limiters = new Map(
  auditRateLimits(app).map((r) => [`${r.method} ${r.path}`, r.limiters.map((l) => l.keyPrefix)]),
);
const rows = auditGuards(app)
  .filter((r) => r.method !== 'OPTIONS')
  .map((r) => ({ service, ...r, limiters: limiters.get(`${r.method} ${r.path}`) ?? [] }));

if (flag === '--table') {
  for (const r of rows) {
    const g = [
      r.hmac && 'hmac',
      r.auth && 'auth',
      r.optionalAuth && 'optional-auth',
      ...r.roles.map((x) => `role(${x.join('|')})`),
      ...r.permissions.map((x) => `perm(${x.join('&')})`),
    ].filter(Boolean);
    console.log(`${r.method.padEnd(7)} ${r.path}  =>  ${g.join(' + ') || 'NONE'}`);
  }
} else {
  console.log(JSON.stringify(rows));
}
process.exit(0);
