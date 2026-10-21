#!/usr/bin/env bash
#
# Signed client for the daily internal jobs of user-provider (M-W13-1; G73, G127, G145).
#
#   internal-job.sh reassessment-scan   POST /internal/reassessment-scan   daily 02:00 IST (docs/25)
#   internal-job.sh outcomes-compute    POST /internal/outcomes/compute    daily 02:30 IST (docs/22, docs/30)
#   internal-job.sh consent-scan        POST /internal/consent-scan        daily 03:00 IST (docs/32)
#
# One signing function for all three, the same way every other internal caller signs
# (X-Service-Name, X-Timestamp, X-Signature = HMAC-SHA256 over "METHOD\nPATH\nTIMESTAMP_MS\nsha256(body)",
# hex). Each job has its own systemd service and timer (infrastructure/ops/longeny-<job>.{service,timer}).
# Every route is idempotent, so a repeat or a catch-up run after downtime is harmless.
#
# NEVER send "asOf": it is the test clock of the scan routes and would evaluate a date that is not
# today. This script never does.
#
# outcomes-compute needs a period, and a stored period is never recomputed, so the period must be a
# fixed grid or every day would store a new overlapping row per profile. The grid is the calendar
# week, Monday..Sunday UTC. The job computes the most recent COMPLETE week (the last Sunday strictly
# before today UTC) and, with OUTCOMES_WEEKS=N, the N-1 weeks before it as well (a backfill after
# downtime longer than a week: existing rows are left exactly as stored, only missing ones are
# created). Run on any day of the same week the period is the same, so a rerun answers created: 0.
#
# Exit 0 when every call answered 2xx. Non-zero on anything else (401 bad secret or clock, 502
# ai-content down, connection refused), so systemd marks the unit failed and it shows in
# `systemctl --failed`.
#
# Config, from the environment or /etc/longeny-internal-jobs.env (or the older
# /etc/longeny-reassessment-scan.env, same variables); never committed:
#   HMAC_SECRET                required, the shared internal-call secret
#   USER_PROVIDER_SERVICE_URL  required, e.g. http://127.0.0.1:4003
#   SCAN_SERVICE_NAME          optional, default longeny-scheduler
#   SCAN_TIMEOUT_SEC           optional, per call; default 300 (reassessment-scan: 27 s at 14,000 profiles),
#                              120 (consent-scan: 5 s) and 900 (outcomes-compute: 121 s, it measures every
#                              active profile in one request); numbers in docs/35-performance.md
#   OUTCOMES_WEEKS             optional, outcomes-compute only, default 1, 1..52
#   OUTCOMES_TODAY_UTC         optional, outcomes-compute only, YYYY-MM-DD: replay as if it were that day
#   OUTCOMES_DRY_RUN=1         optional, outcomes-compute only: print the periods it would send, call nothing
set -uo pipefail

JOB="${1:-}"
case "$JOB" in
  reassessment-scan) PATH_="/internal/reassessment-scan"; DEFAULT_TIMEOUT=300 ;;
  consent-scan)      PATH_="/internal/consent-scan";      DEFAULT_TIMEOUT=120 ;;
  outcomes-compute)  PATH_="/internal/outcomes/compute";  DEFAULT_TIMEOUT=900 ;;
  *) echo "usage: internal-job.sh reassessment-scan|outcomes-compute|consent-scan" >&2; exit 2 ;;
esac

if [[ -z "${HMAC_SECRET:-}" ]]; then
  for f in /etc/longeny-internal-jobs.env /etc/longeny-reassessment-scan.env; do
    # shellcheck disable=SC1090
    [[ -f "$f" ]] && { . "$f"; break; }
  done
fi

log() { echo "$JOB: $*"; logger -t "longeny-$JOB" -- "$*" 2>/dev/null || true; }

if [[ "${OUTCOMES_DRY_RUN:-}" != "1" ]]; then
  : "${HMAC_SECRET:?HMAC_SECRET is not set}"
  : "${USER_PROVIDER_SERVICE_URL:?USER_PROVIDER_SERVICE_URL is not set}"
fi
HMAC_SECRET="${HMAC_SECRET:-}"; USER_PROVIDER_SERVICE_URL="${USER_PROVIDER_SERVICE_URL:-}"
SERVICE="${SCAN_SERVICE_NAME:-longeny-scheduler}"
BASE="${USER_PROVIDER_SERVICE_URL%/}"
TIMEOUT="${SCAN_TIMEOUT_SEC:-$DEFAULT_TIMEOUT}"

OUT="$(mktemp)"; trap 'rm -f "$OUT"' EXIT

# post_signed <body>  -> prints "ok" or "FAILED" line, returns 0 on 2xx
post_signed() {
  local body="$1" ts body_hash sig code
  ts="$(( $(date +%s) * 1000 ))"
  body_hash="$(printf '%s' "$body" | openssl dgst -sha256 -hex | awk '{print $NF}')"
  sig="$(printf 'POST\n%s\n%s\n%s' "$PATH_" "$ts" "$body_hash" \
    | openssl dgst -sha256 -hmac "$HMAC_SECRET" -hex | awk '{print $NF}')"
  code="$(curl -sS -o "$OUT" -w '%{http_code}' --max-time "$TIMEOUT" \
    -X POST "$BASE$PATH_" \
    -H 'Content-Type: application/json' \
    -H "X-Service-Name: $SERVICE" -H "X-Timestamp: $ts" -H "X-Signature: $sig" \
    --data "$body")" || { log "FAILED: could not reach $BASE (curl exit $?)"; return 1; }
  if [[ "$code" =~ ^2[0-9][0-9]$ ]]; then
    # counts only; the routes return no patient data
    log "ok http=$code${2:+ $2} $(tr -d '\n' < "$OUT" | head -c 600)"
    return 0
  fi
  log "FAILED http=$code${2:+ $2} $(tr -d '\n' < "$OUT" | head -c 300)"
  return 1
}

if [[ "$JOB" != "outcomes-compute" ]]; then
  post_signed '{}' && exit 0
  exit 1
fi

# ── outcomes-compute: the last complete Monday..Sunday UTC weeks ──────────────────────────────
WEEKS="${OUTCOMES_WEEKS:-1}"
[[ "$WEEKS" =~ ^[0-9]+$ && "$WEEKS" -ge 1 && "$WEEKS" -le 52 ]] || { log "FAILED: OUTCOMES_WEEKS must be 1..52"; exit 1; }
# OUTCOMES_TODAY_UTC (YYYY-MM-DD) is for the operator replaying a day; unset, it is today UTC.
TODAY="${OUTCOMES_TODAY_UTC:-$(date -u +%F)}"
DOW="$(date -u -d "$TODAY" +%u)"                       # 1=Monday .. 7=Sunday
BACK=$(( DOW == 7 ? 7 : DOW ))                         # days since the last Sunday strictly before TODAY
STATUS=0
for (( i = WEEKS - 1; i >= 0; i-- )); do               # oldest week first
  END="$(date -u -d "$TODAY - $(( BACK + 7 * i )) days" +%F)"
  START="$(date -u -d "$END - 6 days" +%F)"
  if [[ "${OUTCOMES_DRY_RUN:-}" == "1" ]]; then echo "period=$START..$END"; continue; fi
  post_signed "{\"periodStart\":\"$START\",\"periodEnd\":\"$END\"}" "period=$START..$END" || STATUS=1
done
exit "$STATUS"
