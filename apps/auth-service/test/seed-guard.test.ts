/**
 * V-W14-2: the published-password accounts (admin@longeny.com, superadmin@longeny.com) are seeded
 * in development and test only. Pure rule + the real seeder run with NODE_ENV=production.
 */
import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { testCredentialsAllowed } from '../src/db/seed-guard.js';

describe('seed guard', () => {
  test('development and test only', () => {
    expect(testCredentialsAllowed('development')).toBe(true);
    expect(testCredentialsAllowed('test')).toBe(true);
    for (const env of ['production', 'staging', 'prod', 'Production', '', 'preview']) {
      expect(testCredentialsAllowed(env)).toBe(false);
    }
  });

  test('the real seeder, run with NODE_ENV=production, creates no test account and says so', async () => {
    // Real run of src/db/seed.ts: roles and permissions are idempotent upserts into the dev
    // database; the point is that the credential step is skipped. Secrets are set to non-default
    // values so the production config check passes and the seeder actually runs.
    const proc = Bun.spawn(['bun', 'run', 'src/db/seed.ts'], {
      cwd: resolve(import.meta.dir, '..'),
      env: {
        ...process.env,
        NODE_ENV: 'production',
        HMAC_SECRET: 'not-the-default-hmac-secret-for-the-guard-test',
        ENCRYPTION_KEY: 'not-the-default-encryption-key-for-the-guard-test',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const code = await proc.exited;
    const text = `${out}\n${err}`;
    expect(text).not.toContain('Creating test admin credential');
    expect(text).not.toContain('Creating test super_admin credential');
    expect(text).not.toContain('development default password');
    expect(code).toBe(0);
    expect(text).toContain('Skipping test credentials: NODE_ENV=production');
  }, 120_000);
});
