/**
 * Every permission a route demands must exist in the database and be granted to
 * a role. A release that adds a `permissionGuard('x:y')` and ships without the
 * seed row answers 403 to a correctly built request, and no suite that mints its
 * own tokens will ever see it (that is how `intake:write` shipped missing).
 *
 * Reads the route code for the permissions it asks for and compares them with
 * the auth database. Run after the seed, before declaring a deploy healthy:
 *
 *   cd ~/longeny && set -a && . ./.env && set +a
 *   bun run infrastructure/ops/verify-permissions.ts
 *
 * Exits 1 listing every permission that is demanded but missing or ungranted.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';

const ROOT = join(import.meta.dir, '..', '..');
const url = process.env.AUTH_DATABASE_URL;
if (!url) {
  console.error('AUTH_DATABASE_URL is not set — source the service .env first.');
  process.exit(2);
}

const demanded = new Map<string, Set<string>>(); // permission → files that ask for it
const glob = new Bun.Glob('apps/*/src/**/*.ts');
for await (const rel of glob.scan({ cwd: ROOT })) {
  const text = readFileSync(join(ROOT, rel), 'utf8');
  for (const m of text.matchAll(/permissionGuard\(\s*['"`]([a-z_]+:[a-z_*]+)['"`]/g)) {
    const name = m[1] as string;
    demanded.set(name, (demanded.get(name) ?? new Set()).add(rel));
  }
}

const sql = postgres(url, { max: 1 });
const rows = await sql<{ name: string; roles: string[] | null }[]>`
  SELECT p.name, array_remove(array_agg(DISTINCT r.name), NULL) AS roles
    FROM permissions p
    LEFT JOIN role_permissions rp ON rp.permission_id = p.id
    LEFT JOIN roles r ON r.id = rp.role_id
   GROUP BY p.name`;
await sql.end();
const have = new Map(rows.map((r) => [r.name, r.roles ?? []]));

let bad = 0;
console.log(`permissions demanded by route code: ${demanded.size}`);
for (const [name, files] of [...demanded.entries()].sort()) {
  const roles = have.get(name);
  const where = [...files].map((f) => f.replace(/^apps\//, '')).join(', ');
  if (!roles) {
    bad++;
    console.log(`  ✗ ${name} — NOT IN THE DATABASE (asked for by ${where})`);
  } else if (roles.length === 0) {
    bad++;
    console.log(`  ✗ ${name} — exists but no role holds it (asked for by ${where})`);
  } else {
    console.log(`  ✓ ${name} — ${roles.sort().join(', ')}`);
  }
}
console.log(
  bad === 0
    ? '\nOK: every demanded permission is seeded and granted.'
    : `\n${bad} permission(s) would answer 403 in the wild.`,
);
process.exit(bad === 0 ? 0 : 1);
