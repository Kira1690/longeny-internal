#!/usr/bin/env bash
#
# Writes the .env the e2e runner needs, for CI, from .env.example.
#
# The runner expects the four containers it names on fixed host ports:
#   w7pg 5434, w7redis 6380, w7mail SMTP 1026 / UI 8026, w8s3 4566.
# .env.example points at the compose defaults (5432 / 6379 / 1025), so those
# three values are rewritten. Nothing here is a real secret: CI uses throwaway
# values generated per run, and the file is never committed.
#
# Usage: scripts/ci-env.sh [output-path]    (default: .env)

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
OUT="${1:-.env}"

cp .env.example "$OUT"

set_var() { # set_var KEY VALUE — replace the line, or append when absent
  if grep -q "^$1=" "$OUT"; then
    sed -i "s#^$1=.*#$1=$2#" "$OUT"
  else
    echo "$1=$2" >> "$OUT"
  fi
}

sed -i 's#@localhost:5432/#@localhost:5434/#' "$OUT"
set_var POSTGRES_PORT 5434
set_var REDIS_HOST localhost
set_var REDIS_PORT 6380
set_var REDIS_PASSWORD ""
set_var SMTP_HOST localhost
set_var SMTP_PORT 1026

# LocalStack stands in for S3 only; placeholder keys, never real AWS.
set_var AWS_REGION us-east-1
set_var AWS_ACCESS_KEY_ID test
set_var AWS_SECRET_ACCESS_KEY test
set_var AWS_ENDPOINT_URL http://localhost:4566
set_var S3_UPLOADS_BUCKET longeny-uploads
set_var S3_DOCUMENTS_BUCKET longeny-documents

# Providers that must never sign a real request in the default run.
set_var RRO_AI_PROVIDER rules
set_var REPORT_OCR_PROVIDER fake
set_var NODE_ENV development

rand() { head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c "${1:-48}"; }
set_var JWT_ACCESS_SECRET "$(rand 48)"
set_var JWT_REFRESH_SECRET "$(rand 48)"
set_var HMAC_SECRET "$(rand 48)"
set_var HMAC_TOLERANCE_SECONDS 30
set_var ENCRYPTION_KEY "$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"

echo "wrote $OUT"
