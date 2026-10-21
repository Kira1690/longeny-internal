/**
 * Where the two published-password accounts may exist (V-W14-2, docs/38).
 *
 * `admin@longeny.com` and `superadmin@longeny.com` are created with a password that is either
 * committed to this repository (the development defaults) or supplied by the operator. They are
 * for a developer machine and the e2e runner. In production and staging the seeder creates
 * NEITHER, with any password, so a deployment can never boot with a public administrator password:
 * administrators there are made by registering and assigning the role through the RBAC routes.
 *
 * A pure function so the rule is tested without a database. `seed.ts` asks it twice: once to
 * decide whether to seed, and again inside `seedTestCredentials` as a second lock that throws.
 */
const LOCAL_ENVIRONMENTS = new Set(['development', 'test']);

export function testCredentialsAllowed(nodeEnv: string): boolean {
  return LOCAL_ENVIRONMENTS.has(nodeEnv);
}
