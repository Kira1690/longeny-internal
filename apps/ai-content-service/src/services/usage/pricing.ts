/**
 * What a model call or an OCR page costs, in USD.
 *
 * VERSION 2026-10-07. Checked against the AWS Price List API for ap-south-1 on
 * 2026-10-07; the evidence (service codes, SKUs, prices) is in
 * infrastructure/ops/pricing-verification.md.
 *
 *  - Sonnet 4.5, `global.` profile: $3 in / $15 out per million tokens. Verified.
 *  - Haiku 4.5, `global.` profile: $1 / $5. Verified. Any other Haiku 4.5 id
 *    (in-region or a geographic profile) is $1.10 / $5.50 in Mumbai: the 10%
 *    regional premium. Verified.
 *  - Claude 3.5 Sonnet v2 (the RRO classifier's current model): $3 / $15. Verified.
 *  - Textract synchronous AnalyzeDocument, TABLES feature: $0.015 per page for
 *    the first million pages a month. Verified.
 *
 * NOT verified: Sonnet 4.5 through a non-global profile (`apac.`, `us.`). AWS
 * lists no such SKU for ap-south-1, and in us-east-1 the non-global price is
 * 10% above global ($3.30 / $16.50). It is priced here at the global figure, so
 * it is likely to under-state the cost by about 10%. Re-check before quoting
 * it, and bump PRICING_VERSION when a price changes.
 *
 * A model id with no entry costs `null`: unknown is never turned into a guess.
 */
export const PRICING_VERSION = '2026-10-07';

export interface TokenPrice {
  /** USD per million input tokens. */
  inputPerMillion: number;
  /** USD per million output tokens. */
  outputPerMillion: number;
}

/**
 * Matched in order on the model family inside the id. Sonnet prices do not vary
 * with the profile prefix in the figures verified so far; Haiku 4.5 does, so its
 * `global.` entry comes first.
 */
const MODEL_PRICES: { match: RegExp; price: TokenPrice }[] = [
  { match: /claude-sonnet-4-5/, price: { inputPerMillion: 3, outputPerMillion: 15 } },
  { match: /^global\..*claude-haiku-4-5/, price: { inputPerMillion: 1, outputPerMillion: 5 } },
  { match: /claude-haiku-4-5/, price: { inputPerMillion: 1.1, outputPerMillion: 5.5 } },
  // The RRO classifier's current model: same list price as Sonnet 4.5.
  { match: /claude-3-5-sonnet/, price: { inputPerMillion: 3, outputPerMillion: 15 } },
];

/** Textract AnalyzeDocument with the TABLES feature, per page. */
export const TEXTRACT_TABLES_USD_PER_PAGE = 0.015;

export function priceFor(modelId: string): TokenPrice | null {
  return MODEL_PRICES.find((p) => p.match.test(modelId))?.price ?? null;
}

/** Cost of one model call, or null when the model has no known price. */
export function modelCostUsd(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
): number | null {
  const price = priceFor(modelId);
  if (!price) return null;
  return (
    (inputTokens * price.inputPerMillion) / 1_000_000 +
    (outputTokens * price.outputPerMillion) / 1_000_000
  );
}

export function textractCostUsd(pages: number): number {
  return pages * TEXTRACT_TABLES_USD_PER_PAGE;
}
