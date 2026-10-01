# Live report tests — real S3, real Textract, nothing faked

These run **on the dev server** against the deployed client-repo build, through the
gateway. They cost a few cents of Textract per run. Every account, profile, report,
audit row and page they create is removed at the end; the S3 object keys are written to
`/tmp/hier/keys.txt` (or printed as `KEYS=`) and removed afterwards with the project
AWS credentials.

| File | What |
|---|---|
| `make-reports.py` | Builds realistic lab reports from HTML (headless Chromium + Pillow): digital PDFs, screenshots, tilted phone photos, image-only "scanned" PDFs, a TIFF, a dark photo, a DICOM stand-in. Each report carries a unique patient and sample ID. |
| `reports.json` | The 15 reports: which account and family member owns each, the format, and what the reader must produce. |
| `hierarchical.live.ts` | 3 accounts, 7 profiles, 15 reports. Checks each report lands on the right person with that person's care stage, is read the right way (text layer / OCR / mixed / failed / not applicable), its text holds its own values and no other report's sample ID, every timeline holds exactly its own reports, every cross-account read, write and upload is 404, the same PDF from two accounts stays two reports, filters, download, retry, delete, access log, audit rows. |
| `smoke.live.ts` | A shorter pass over the same path. |

## Run

```bash
python3 make-reports.py        # writes ./out (needs Playwright's Chromium + Pillow)
# copy reports.json and out/ to the server as /tmp/hier, the script into
# /home/ubuntu/longeny/apps/ai-content-service/, then on the server:
cd /home/ubuntu/longeny && set -a && . ./.env && set +a
cd apps/ai-content-service && bun run hierarchical.live.ts   # then delete the copy
```

Provider-with-booking paths are not covered here: booking is not deployed on the dev
server. They are covered by `reports.e2e.ts` locally.

Last run 2026-09-18: 170/172 before the fix for audit rows on deleted reports.

## Week 9 — lab values and benchmarks (`biomarkers.live.ts`)

The real, no-mocks validation of readings, extraction and benchmarks. Real accounts (registered
through the gateway, so permissions come from the seeded role map), real S3, real Textract, real
Bedrock (Sonnet), real Postgres. Costs a few Textract pages and one or two Sonnet calls per run.

| File | What |
|---|---|
| `make-biomarker-reports.py` | Builds the inputs (needs Pillow): the report content and truth, the scanned/screenshot images, the 85-value tier sweep, and the oracle's answers. |
| `biomarkers-oracle.py` | An independent reading of the RAW client CSV (own parser, no product code). Gives the expected tier and distance to Optimal for any value, and dumps every sheet row with its structural problems. |
| `biomarkers.live.ts` | The suite: 18 sections, ~260 checks. Cleans up after itself and lists leftovers. |

```bash
# 1. locally
python3 make-biomarker-reports.py /tmp/w9        # reads prep/client-documents/week9-inputs/*.csv
scp -r /tmp/w9 ubuntu@13.126.33.146:/tmp/w9
scp biomarkers.live.ts ubuntu@13.126.33.146:/home/ubuntu/longeny/apps/ai-content-service/

# 2. on the server (booking-service is not deployed there: start one for the provider section)
cd /home/ubuntu/longeny/apps/ai-content-service
set -a; . ../../.env; set +a
( cd ../booking-service && nohup bun run src/index.ts > /tmp/booking-temp.log 2>&1 & )   # optional, then BOOKING_TEMP=1
LIVE_REAL_AWS=1 BOOKING_TEMP=1 GATEWAY_URL=http://localhost:4001 bun run biomarkers.live.ts
# afterwards: stop the temporary booking-service and delete the copied script
```

Without `LIVE_REAL_AWS=1` the Textract/Sonnet sections are printed as SKIPPED (never passed); without
a running booking-service the booked-provider section is SKIPPED. `STRICT_GAPS=1` also fails on
off-grid tier divergences (otherwise reported as FINDINGS). The auth login limit is 5 per 15 minutes
per address: the suite normally logs in zero times (it refreshes tokens), but if a refresh is refused it falls back to login.
