import { config } from './index.js';

/**
 * Explicit AWS keys, only when there are real ones.
 *
 * `AWS_ACCESS_KEY_ID` defaults to the literal `'test'` for LocalStack, and an
 * explicit credential — even a placeholder — wins over every other source in
 * the SDK's chain. Passing it unconditionally silently disables IAM roles: the
 * dev box has an instance role, and Bedrock still answered
 * `UnrecognizedClientException` because the client was signing with the word
 * "test". S3 had the same defect, which made every presigned report upload URL
 * on the dev box invalid.
 *
 * With no real keys the SDK's default chain is used, which is what makes an
 * instance role work in deployment while a developer's `.env` keys still work
 * locally. Every AWS client in this service takes its credentials from here.
 */
export function explicitAwsCredentials() {
  const hasRealKeys =
    config.AWS_ACCESS_KEY_ID !== 'test' && config.AWS_SECRET_ACCESS_KEY !== 'test';
  return hasRealKeys
    ? {
        credentials: {
          accessKeyId: config.AWS_ACCESS_KEY_ID,
          secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
        },
      }
    : {};
}

export const hasExplicitAwsKeys = () => 'credentials' in explicitAwsCredentials();

/**
 * Refuse to run paid AWS providers against the wrong account.
 *
 * `explicitAwsCredentials()` deliberately hands over to the SDK's default
 * chain when `.env` holds the LocalStack placeholders. Deployed, that chain
 * finds the instance role. On a developer machine it finds `~/.aws`, and the
 * machine's default profile is not necessarily this project's account. A
 * Bedrock call made that way is billed to — and sends patient text to — an
 * account nobody chose.
 *
 * One STS call at boot, only when a provider that costs money is switched on.
 * A mismatch is fatal: there is no safe way to continue.
 */
export async function assertProjectAwsAccount(): Promise<{ account: string; arn: string }> {
  const { GetCallerIdentityCommand, STSClient } = await import('@aws-sdk/client-sts');
  // The regional STS endpoint is named outright: a developer `.env` exports
  // AWS_ENDPOINT_URL for LocalStack, and the SDK would otherwise send this
  // call there and answer "sts is not enabled" instead of the real account.
  const sts = new STSClient({
    region: config.AWS_BEDROCK_REGION,
    endpoint: `https://sts.${config.AWS_BEDROCK_REGION}.amazonaws.com`,
    ...explicitAwsCredentials(),
  });
  const identity = await sts.send(new GetCallerIdentityCommand({}));
  const account = identity.Account ?? '';
  if (account !== config.AWS_ACCOUNT_ID) {
    throw new Error(
      `AWS credentials resolve to account ${account || 'unknown'} (${identity.Arn ?? 'no arn'}); this service may only use ${config.AWS_ACCOUNT_ID}. Source the project credentials or set explicit keys for this account.`,
    );
  }
  return { account, arn: identity.Arn ?? '' };
}

/** Whether any provider that signs real AWS requests for money is enabled. */
export function paidAwsProviderEnabled(): boolean {
  return config.RRO_AI_PROVIDER === 'bedrock' || config.REPORT_OCR_PROVIDER === 'textract';
}
