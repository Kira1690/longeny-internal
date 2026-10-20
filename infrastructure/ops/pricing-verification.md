# Pricing verification (M-W10-5)

Checked 2026-10-07 against the AWS Price List API (`aws pricing get-products`,
endpoint region us-east-1, AWS account 836533914754, read-only) for the
`ap-south-1` price list. The figures live in
`apps/ai-content-service/src/services/usage/pricing.ts`.

Pricing version in code: `2026-10-07` (was `2026-10-03`).

## Method

```bash
source internal-notes/aws/env.sh
# Textract
aws pricing get-products --region us-east-1 --service-code AmazonTextract \
  --filters Type=TERM_MATCH,Field=regionCode,Value=ap-south-1
# Claude on Bedrock (service code AmazonBedrockFoundationModels, one product family per model)
aws pricing get-products --region us-east-1 --service-code AmazonBedrockFoundationModels \
  --filters Type=TERM_MATCH,Field=regionCode,Value=ap-south-1 \
            "Type=TERM_MATCH,Field=servicename,Value=Claude Sonnet 4.5 (Amazon Bedrock Edition)"
```

On-demand terms only. `_Global` usage types are the `global.` inference profile;
the same usage type without `_Global` is the in-region / geographic price.
Prices are USD per million tokens unless stated.

## Results

| Figure in code | Service code | Product (servicename) | SKU | Usage type | AWS price | Effective | Result |
|---|---|---|---|---|---|---|---|
| Sonnet 4.5 input $3 | AmazonBedrockFoundationModels | Claude Sonnet 4.5 (Amazon Bedrock Edition) | G7PWT5JMAXV9FN54 | APS3-MP:APS3_InputTokenCount_Global-Units | 3.00 | 2026-09-01 | Verified (global profile) |
| Sonnet 4.5 output $15 | same | same | KYGEN2HDCZVND47J | APS3-MP:APS3_OutputTokenCount_Global-Units | 15.00 | 2026-09-01 | Verified (global profile) |
| Haiku 4.5 input $1 | same | Claude Haiku 4.5 (Amazon Bedrock Edition) | SJG3VCYZMUAV79E8 | APS3-MP:APS3_InputTokenCount_Global-Units | 1.00 | 2026-09-01 | Verified (global profile only) |
| Haiku 4.5 output $5 | same | same | YSK9V27BX3Y5Q4GW | APS3-MP:APS3_OutputTokenCount_Global-Units | 5.00 | 2026-09-01 | Verified (global profile only) |
| Haiku 4.5, not global: input | same | same | FNJPM4E389P8R7K4 | APS3-MP:APS3_InputTokenCount-Units | **1.10** | 2026-09-01 | **Differs from $1: corrected** |
| Haiku 4.5, not global: output | same | same | AXM8Q9RYEVCZ3VC3 | APS3-MP:APS3_OutputTokenCount-Units | **5.50** | 2026-09-01 | **Differs from $5: corrected** |
| Claude 3.5 Sonnet v2 input $3 (RRO classifier) | same | Claude 3.5 Sonnet v2 (Amazon Bedrock Edition) | KVU2WQPZ5F8ZVPEZ | APS3-MP:APS3_InputTokenCount-Units | 3.00 | 2026-07-01 | Verified |
| Claude 3.5 Sonnet v2 output $15 | same | same | U2JAGANSRTR4C7UK | APS3-MP:APS3_OutputTokenCount-Units | 15.00 | 2026-07-01 | Verified |
| Textract tables $0.015/page | AmazonTextract | SyncTablesPagesProcessed | P2ZY3CYC9G238THZ | APS3-SyncTablesPagesProcessed | 0.015 per page for 0-1M pages a month ($0.010 above 1M) | 2024-10-01 | Verified |

Textract rows used by this service: the reader calls `AnalyzeDocument` with
`FeatureTypes: ['TABLES']`, i.e. the synchronous TABLES price. For reference,
sync text-only (`APS3-SyncTextPagesProcessed`, SKU E27VSQBBUM95FCXK) is $0.0015
per page, sync forms $0.05, sync forms plus tables (no such product used here).

## What changed in `pricing.ts`

Haiku 4.5 now has two entries: `global.`-prefixed ids stay $1 / $5; every other
Haiku 4.5 id prices at $1.10 / $5.50, the Mumbai in-region / geographic price.
Nothing in the repo configures Haiku yet, so no recorded cost changes today.
`PRICING_VERSION` is `2026-10-07`, and the Haiku test in
`test/usage-metering.test.ts` covers both prices.

## Not verified

- **Sonnet 4.5 through a non-global profile (`apac.`, `us.`, `eu.`).** The
  ap-south-1 price list has no non-global Sonnet 4.5 SKU. For comparison,
  us-east-1 lists non-global Sonnet 4.5 at $3.30 input / $16.50 output
  (SKUs SSK4DT4JBRUQJYP5 and 3YN5KGC2HJU9VC5A), a 10% premium over global.
  `pricing.ts` still prices an `apac.` Sonnet 4.5 id at the global $3 / $15
  and an existing test asserts that, so such a call is probably under-stated by
  about 10%. The deployed extraction model is the `global.` id, which is
  verified. Confirm the cross-region profile pricing from the Bedrock console
  before quoting a figure for an `apac.` Sonnet 4.5 call.
- Cache read/write, batch, provisioned-throughput and flex/priority tiers are
  not modelled in `pricing.ts` and were not checked.
- Textract volume tiers above 1M pages a month ($0.010) are not modelled; the
  code uses the first-tier price, which is right at current volume.
