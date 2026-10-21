/**
 * Which guards actually protect each route of a built Elysia app (V-W14-2).
 *
 * The same idea as `rate-limit-audit.ts`: read the COMPILED route table, so the answer is what a
 * request meets, not what a route file intends. A guard function carries a marker (`GUARD_META`),
 * set where the guard is created (`requireAuth`, `requireRole`, `permissionGuard`, `verifyHmac`,
 * the gateway's `optionalAuth`). The cross-service negative matrix (testing/route-matrix.e2e.ts)
 * uses it as the ORACLE for "a user without this permission must get 403 here".
 */

export const GUARD_META = Symbol.for('longeny.guard');

export type GuardMeta =
  | { kind: 'auth' }
  | { kind: 'optional-auth' }
  | { kind: 'role'; roles: string[] }
  | { kind: 'permission'; permissions: string[] }
  | { kind: 'hmac' };

/** Mark a guard function. Returns the same function. */
export function tagGuard<T extends (...args: never[]) => unknown>(fn: T, meta: GuardMeta): T {
  Object.defineProperty(fn, GUARD_META, { value: meta });
  return fn;
}

export interface RouteGuards {
  method: string;
  path: string;
  /** a verified bearer token is required */
  auth: boolean;
  /** the token is read when present but not required */
  optionalAuth: boolean;
  /** every `requireRole(...)` on the route; each is "any one of these roles" */
  roles: string[][];
  /** every permission list; all of each list is required */
  permissions: string[][];
  /** an HMAC service signature is required */
  hmac: boolean;
}

interface HookEntry {
  fn?: unknown;
}

export function auditGuards(app: unknown): RouteGuards[] {
  const routes = (app as { routes?: Array<Record<string, unknown>> }).routes ?? [];
  return routes.map((route) => {
    // Guards live in `transform` (ahead of body validation) or, for the route-level
    // `permissionGuard`, in `beforeHandle`.
    const h = route.hooks as { beforeHandle?: unknown; transform?: unknown } | undefined;
    const listOf = (x: unknown) => (Array.isArray(x) ? x : x ? [x] : []);
    const list = [...listOf(h?.transform), ...listOf(h?.beforeHandle)] as Array<
      HookEntry | ((...args: unknown[]) => unknown)
    >;
    const out: RouteGuards = {
      method: String(route.method),
      path: String(route.path),
      auth: false,
      optionalAuth: false,
      roles: [],
      permissions: [],
      hmac: false,
    };
    for (const entry of list) {
      const fn = typeof entry === 'function' ? entry : (entry as HookEntry).fn;
      const meta = (fn as { [GUARD_META]?: GuardMeta } | undefined)?.[GUARD_META];
      if (!meta) continue;
      if (meta.kind === 'auth') out.auth = true;
      else if (meta.kind === 'optional-auth') out.optionalAuth = true;
      else if (meta.kind === 'role') out.roles.push(meta.roles);
      else if (meta.kind === 'permission') out.permissions.push(meta.permissions);
      else if (meta.kind === 'hmac') out.hmac = true;
    }
    return out;
  });
}
