/**
 * No paid entry point runs in CI (P-W12-1). Real guard function and real CLI gates; the
 * environment is passed in, so the test works whether or not it runs inside CI.
 *
 *   bun test apps/ai-content-service/test/paid-run-guard.test.ts
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { parseArgs, runModel } from '../eval/run-eval.js';
import { isCi, paidRunRefusal } from '../src/config/paid-run-guard.js';

describe('paidRunRefusal', () => {
  test('not CI: allowed', () => {
    expect(paidRunRefusal('x', {})).toBeNull();
    expect(paidRunRefusal('x', { CI: 'false' })).toBeNull();
  });
  test('CI=true or GITHUB_ACTIONS=true: refused', () => {
    expect(paidRunRefusal('x', { CI: 'true' })).toContain('REFUSED');
    expect(paidRunRefusal('x', { GITHUB_ACTIONS: 'true' })).toContain('REFUSED');
    expect(isCi({ CI: '1' })).toBe(true);
  });
  test('only the explicit override lifts it', () => {
    expect(paidRunRefusal('x', { CI: 'true', ALLOW_PAID_RUN_IN_CI: '1' })).toBeNull();
    expect(paidRunRefusal('x', { CI: 'true', ALLOW_PAID_RUN_IN_CI: 'true' })).toContain('REFUSED');
  });
});

describe('the paid entry points refuse in CI', () => {
  test('bun run eval --model --spend: refused before any estimate-confirm, account check or provider', async () => {
    const lines: string[] = [];
    let touched = 0;
    const code = await runModel(parseArgs(['--model', '--spend', '--confirm-estimate=0.001']), {
      provider: 'bedrock',
      modelId: 'global.anthropic.claude-sonnet-4-5-20250929-v1:0',
      assertAccount: async () => {
        touched++;
        return { account: 'x', arn: 'x' };
      },
      createProvider: async () => {
        touched++;
        throw new Error('must not be built');
      },
      print: (l) => lines.push(l),
      env: { CI: 'true' },
    });
    expect(code).toBe(1);
    expect(touched).toBe(0);
    expect(lines.join('\n')).toContain('REFUSED');
  });

  test('a dry run is still allowed in CI (it calls nothing)', async () => {
    const code = await runModel(parseArgs(['--model']), {
      provider: 'rules',
      modelId: 'global.anthropic.claude-sonnet-4-5-20250929-v1:0',
      assertAccount: async () => {
        throw new Error('no');
      },
      createProvider: async () => {
        throw new Error('no');
      },
      print: () => {},
      env: { CI: 'true' },
    });
    expect(code).toBe(0);
  });

  test('run-e2e.sh --real exits 2 under CI=true, and the classifier eval refuses bedrock', () => {
    const root = join(import.meta.dir, '..', '..', '..');
    const e2e = spawnSync('bash', [join(root, 'scripts', 'run-e2e.sh'), '--real'], {
      env: { PATH: process.env.PATH ?? '', CI: 'true' },
      encoding: 'utf8',
    });
    expect(e2e.status).toBe(2);
    expect(e2e.stdout).toContain('--real refused');

    const cls = spawnSync(
      'bun',
      ['run', join(import.meta.dir, '..', 'eval', 'run-classifier-eval.ts'), 'bedrock'],
      { env: { ...process.env, CI: 'true' }, encoding: 'utf8' },
    );
    expect(cls.status).toBe(1);
    expect(cls.stderr).toContain('REFUSED');
  });
});
