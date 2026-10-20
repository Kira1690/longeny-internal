#!/usr/bin/env bash
#
# Daily observation-period reassessment scan (docs/25, G73).
#
# Signs and sends POST /internal/reassessment-scan to user-provider, the same way every
# other internal caller signs (X-Service-Name, X-Timestamp, X-Signature = HMAC-SHA256 over
# "METHOD\nPATH\nTIMESTAMP_MS\nsha256(body)", hex). Run once a day by
# longeny-reassessment-scan.timer. The route is idempotent per profile and period, so a
# repeat or a catch-up run after downtime is harmless.
#
# The body is always {}. NEVER send "asOf": it is the test clock and would queue
# reassessments for a date that is not today.
#
# Exit 0 on a 2xx. Non-zero on anything else (401 bad secret/clock, 502 ai-content down,
# connection refused), so systemd marks the unit failed and it shows in `systemctl --failed`.
#
# Config, from the environment or /etc/longeny-reassessment-scan.env (never committed):
#   HMAC_SECRET                required, the shared internal-call secret
#   USER_PROVIDER_SERVICE_URL  required, e.g. http://127.0.0.1:4003
#   SCAN_SERVICE_NAME          optional, default longeny-scheduler
#   SCAN_TIMEOUT_SEC           optional, default 60
set -uo pipefail

[[ -f /etc/longeny-reassessment-scan.env && -z "${HMAC_SECRET:-}" ]] && . /etc/longeny-reassessment-scan.env

log() { echo "reassessment-scan: $*"; logger -t longeny-reassessment-scan -- "$*" 2>/dev/null || true; }

: "${HMAC_SECRET:?HMAC_SECRET is not set}"
: "${USER_PROVIDER_SERVICE_URL:?USER_PROVIDER_SERVICE_URL is not set}"
SERVICE="${SCAN_SERVICE_NAME:-longeny-scheduler}"
BASE="${USER_PROVIDER_SERVICE_URL%/}"
PATH_="/internal/reassessment-scan"
BODY='{}'

TS="$(( $(date +%s) * 1000 ))"
BODY_HASH="$(printf '%s' "$BODY" | openssl dgst -sha256 -hex | awk '{print $NF}')"
SIG="$(printf 'POST\n%s\n%s\n%s' "$PATH_" "$TS" "$BODY_HASH" \
  | openssl dgst -sha256 -hmac "$HMAC_SECRET" -hex | awk '{print $NF}')"

OUT="$(mktemp)"; trap 'rm -f "$OUT"' EXIT
CODE="$(curl -sS -o "$OUT" -w '%{http_code}' --max-time "${SCAN_TIMEOUT_SEC:-60}" \
  -X POST "$BASE$PATH_" \
  -H 'Content-Type: application/json' \
  -H "X-Service-Name: $SERVICE" -H "X-Timestamp: $TS" -H "X-Signature: $SIG" \
  --data "$BODY")" || { log "FAILED: could not reach $BASE (curl exit $?)"; exit 1; }

if [[ "$CODE" =~ ^2[0-9][0-9]$ ]]; then
  # counts only: evaluated, due, queued, already_queued, not_due, no_reference
  log "ok http=$CODE $(tr -d '\n' < "$OUT" | head -c 600)"
  exit 0
fi
log "FAILED http=$CODE $(tr -d '\n' < "$OUT" | head -c 300)"
exit 1
