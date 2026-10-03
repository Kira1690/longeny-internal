# Model access and data residency

Status as of 2026-10-03. Read this before real patient data goes through any model call.

## What runs where

| Use | Model id (server `.env`) | Profile type |
|---|---|---|
| Lab report extraction fallback | `BEDROCK_MODEL_ID_EXTRACTION` = `global.anthropic.claude-sonnet-4-5-20250929-v1:0` | `global.` |
| RRO classifier and summaries | `BEDROCK_MODEL_ID_RRO` = `global.anthropic.claude-sonnet-4-5-20250929-v1:0` | `global.` |
| OCR | Textract `AnalyzeDocument` (TABLES), ap-south-1 | regional |

Both model uses were moved to the same Sonnet 4.5 `global.` profile on 2026-10-03. The code default for `BEDROCK_MODEL_ID_RRO` is still the `apac.` Claude 3.5 profile; the server overrides it. Nothing else in code changed.

## Residency boundary (the thing to decide)

- A `global.` inference profile may serve a request from any region AWS chooses, including outside India. Region `ap-south-1` is where the call is made, not necessarily where it is processed.
- An `apac.` profile keeps processing inside Asia-Pacific. That is the better fit for patient data under DPDP.
- `apac.` profiles currently fail on this account with `INVALID_PAYMENT_INSTRUMENT` (AWS Marketplace subscription billing). That is a client billing item. Nothing in the repo can fix it, and it must not be worked around by changing payment details without the client's approval.
- Until the `apac.` billing is fixed, the dev server runs `global.`. This is acceptable for synthetic and test data only.

**Before real patient data is sent:** the client decides in writing either (a) `global.` is accepted, or (b) the `apac.` billing is fixed and both ids move to an `apac.` Sonnet profile. Changing it is a `.env` edit plus an IAM policy edit, no code change.

## How the service authenticates

The service signs with the EC2 instance role `longeny-dev-bedrock`. Never with a stored key.

- The AWS SDK reads `~/.aws/credentials` before the instance role. The dev box has an IAM user key there (left from setup). Without a guard, the service silently used that user instead of the role.
- Fix: the systemd drop-in `/etc/systemd/system/longeny-ai-content.service.d/aws-instance-role-only.conf` sets `AWS_SHARED_CREDENTIALS_FILE=/dev/null` and `AWS_CONFIG_FILE=/dev/null`. The same drop-in is in `infrastructure/ops/install-alerting.sh`.
- Check it any time: `bun run infrastructure/scripts/verify-model-access.ts` on the box. It fails if the service environment has a static key or if credentials do not resolve to temporary role credentials, and it invokes every configured model.
- Never pass a placeholder key in `.env`. An explicit credential silently beats the role.

## IAM

Role policies on `longeny-dev-bedrock`:
- `bedrock-invoke-sonnet-4-5-global`: invoke on that one inference profile and its foundation model only.
- `bedrock-invoke-rro`: the old `apac.` Claude 3.5 profile (kept until that path is retired).
- `textract-read-report-pages`, `reports-bucket-longeny-reports-836533914754`, `publish-ops-alerts` (publish to the one alert topic).
