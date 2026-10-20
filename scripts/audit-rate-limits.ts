/**
 * Prints, for one service, every route and the limiters that guard it.
 *
 *   set -a; source .env; set +a
 *   bun run scripts/audit-rate-limits.ts user-provider|ai-content|auth [--missing | --markdown]
 *
 *   (no flag)   one line per route
 *   --missing   only routes with no limiter
 *   --markdown  the route table of docs/33-rate-limits.md (route, limiter, limit/window, key, and
 *               whether the route had a limiter before V-W13-7)
 *
 * The app is built, not started: no port is opened. Needs Postgres and Redis reachable. Run it with
 * no LIMITS_* in the environment to print production numbers.
 */
import { LIMIT_POLICIES, auditRateLimits } from '@longeny/middleware';

const [service, flag] = process.argv.slice(2);

async function build(): Promise<unknown> {
  if (service === 'user-provider') {
    const { createApp } = await import('../apps/user-provider-service/src/app.js');
    return createApp().app;
  }
  if (service === 'ai-content') {
    const { createApp } = await import('../apps/ai-content-service/src/app.js');
    return createApp();
  }
  if (service === 'auth') {
    return (await import('../apps/auth-service/src/app.js')).default;
  }
  throw new Error(
    'usage: audit-rate-limits.ts user-provider|ai-content|auth [--missing | --markdown]',
  );
}

const rows = auditRateLimits(await build()).filter((r) => r.method !== 'OPTIONS');

/** Budgets that existed before V-W13-7 are the registry entries that are not `relaxable`, plus login. */
const existedBefore = (prefix: string) =>
  prefix === 'login' ||
  (prefix in LIMIT_POLICIES &&
    !(LIMIT_POLICIES as Record<string, { relaxable: boolean }>)[prefix].relaxable);

const fmt = (l: {
  keyPrefix: string;
  max: number;
  windowMs: number;
  by: string;
  methods: string;
}) =>
  `${l.max}/${l.windowMs >= 60_000 ? `${l.windowMs / 60_000} min` : `${l.windowMs / 1000} s`}${l.methods === 'writes' ? ' writes' : ''}`;

if (flag === '--markdown') {
  console.log('| Route | Limiter key | Limit / window | Counted per | Limited before V-W13-7 |');
  console.log('|---|---|---|---|---|');
  for (const r of rows) {
    const internal = r.path.startsWith('/internal/');
    const exempt = internal || ['/health', '/docs', '/docs/json'].includes(r.path);
    if (!r.limiters.length) {
      console.log(
        `| \`${r.method} ${r.path}\` | none | ${internal ? 'HMAC-signed service call: exempt by design' : 'exempt (liveness or documentation)'} | - | ${exempt ? 'exempt' : 'NO'} |`,
      );
      continue;
    }
    const before = r.limiters.filter((l) => existedBefore(l.keyPrefix));
    console.log(
      `| \`${r.method} ${r.path}\` | ${r.limiters.map((l) => `\`${l.keyPrefix}\``).join(' + ')} | ${r.limiters.map(fmt).join(' + ')} | ${[...new Set(r.limiters.map((l) => l.by))].join(' + ')} | ${before.length ? `yes (${before.map((l) => `\`${l.keyPrefix}\``).join(', ')})` : '**NO**'} |`,
    );
  }
  process.exit(0);
}

for (const r of rows) {
  if (flag === '--missing' && r.limiters.length) continue;
  const lim = r.limiters
    .map(
      (l) =>
        `${l.keyPrefix}[${l.max}/${l.windowMs / 1000}s,${l.by}${l.methods === 'writes' ? ',writes' : ''}]`,
    )
    .join(' + ');
  console.log(`${r.method.padEnd(7)} ${r.path}  =>  ${lim || 'NONE'}`);
}
process.exit(0);
