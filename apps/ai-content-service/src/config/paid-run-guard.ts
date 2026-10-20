/**
 * P-W12-1: no paid entry point may run in CI.
 *
 * Every script that can spend money (Bedrock, Textract) calls `paidRunRefusal` before it builds
 * a client. CI sets CI=true (GitHub Actions also sets GITHUB_ACTIONS=true); in either case the
 * run is refused unless ALLOW_PAID_RUN_IN_CI=1 is set explicitly. Dry runs (estimates) call
 * nothing and are not guarded. scripts/run-e2e.sh --real applies the same rule in shell.
 */
export const PAID_RUN_CI_OVERRIDE = 'ALLOW_PAID_RUN_IN_CI';

type Env = Readonly<Record<string, string | undefined>>;

const isTrue = (v: string | undefined): boolean => v === 'true' || v === '1';

export function isCi(env: Env = process.env): boolean {
  return isTrue(env.CI) || isTrue(env.GITHUB_ACTIONS);
}

/** Returns the refusal message when a paid run must not start, otherwise null. */
export function paidRunRefusal(what: string, env: Env = process.env): string | null {
  if (!isCi(env)) return null;
  if (env[PAID_RUN_CI_OVERRIDE] === '1') return null;
  return `REFUSED: ${what} spends money and CI=true. Paid runs never run in CI; to override deliberately set ${PAID_RUN_CI_OVERRIDE}=1. Nothing was sent.`;
}
