import { RATE_LIMIT_META, type RateLimitMeta } from './rate-limit.js';

export interface RouteLimiters {
  method: string;
  path: string;
  limiters: RateLimitMeta[];
}

interface HookEntry {
  fn?: unknown;
}

/**
 * Which limiters actually guard each route of a built Elysia app (V-W13-7).
 *
 * Reads the compiled route table, so it reports what a request will meet, not what a route file
 * intends: a limiter declared after its routes, or one a plugin boundary swallowed, shows up as
 * missing. `scripts/audit-rate-limits.ts` prints the table for docs/33 and the rate-limit suite
 * asserts that no public or account route is without one.
 */
export function auditRateLimits(app: unknown): RouteLimiters[] {
  const routes = (app as { routes?: Array<Record<string, unknown>> }).routes ?? [];
  return routes.map((route) => {
    const hooks = (route.hooks as { beforeHandle?: unknown } | undefined)?.beforeHandle;
    const list = (Array.isArray(hooks) ? hooks : hooks ? [hooks] : []) as Array<
      HookEntry | ((...args: unknown[]) => unknown)
    >;
    const limiters: RateLimitMeta[] = [];
    for (const entry of list) {
      const fn = typeof entry === 'function' ? entry : (entry as HookEntry).fn;
      const meta = (fn as { [RATE_LIMIT_META]?: RateLimitMeta } | undefined)?.[RATE_LIMIT_META];
      if (meta && !limiters.some((m) => m.keyPrefix === meta.keyPrefix)) limiters.push(meta);
    }
    return { method: String(route.method), path: String(route.path), limiters };
  });
}
