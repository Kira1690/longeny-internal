/**
 * What a model call or an OCR page costs, in USD.
 *
 * VERSION 2026-10-03. Source: the list prices published for these models
 * (Sonnet 4.5: $3 in / $15 out per million tokens; Haiku 4.5: $1 / $5) and the
 * AWS Textract price list (AnalyzeDocument, TABLES feature: $0.015 per page).
 *
 * Not verified against the AWS Bedrock/Textract pricing pages for ap-south-1.
 * Bedrock may price regional (`apac.`) profiles above global ones (about 10%,
 * unconfirmed), and Textract can differ by region. Re-check before quoting a
 * number to a client, and bump PRICING_VERSION when a price changes.
 *
 * A model id with no entry costs `null`: unknown is never turned into a guess.
 */
export const PRICING_VERSION = '2026-10-03';

export interface TokenPrice {
  /** USD per million input tokens. */
  inputPerMillion: number;
  /** USD per million output tokens. */
  outputPerMillion: number;
}

/** Matched on the model family inside the id, so `global.`/`apac.`/`us.` prefixes all price the same. */
const MODEL_PRICES: { match: RegExp; price: TokenPrice }[] = [
  { match: /claude-sonnet-4-5/, price: { inputPerMillion: 3, outputPerMillion: 15 } },
  { match: /claude-haiku-4-5/, price: { inputPerMillion: 1, outputPerMillion: 5 } },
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
