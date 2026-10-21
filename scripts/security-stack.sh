#!/usr/bin/env bash
#
# A private copy of the whole stack on its own ports, for the V-W14-2 security suites. It never
# touches the runner's ports (3000-3005) and stops only the processes it started (pid file).
#
#   set -a; source .env; set +a
#   scripts/security-stack.sh up      # auth 3351, user-provider 3352, booking 3353, ai-content 3354,
#                                     # payment 3355, gateway 3350
#   scripts/security-stack.sh down
#
# TRUSTED_PROXY_CIDRS is set to the loopback pair (the topology of a local run: client -> gateway ->
# service all on 127.0.0.1) unless the caller exports it. LOGIN_RATE_LIMIT_MAX is raised for this
# stack (the suites log in dozens of accounts); auth-rbac section 8 runs on its OWN auth instance
# without it (see scripts/run-e2e.sh and docs/38).
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
PIDFILE="${SECURITY_STACK_PIDFILE:-${TMPDIR:-/tmp}/longeny-security-stack.pids}"

up() {
  [[ -f .env ]] || { echo ".env missing" >&2; exit 1; }
  : > "$PIDFILE"
  export TRUSTED_PROXY_CIDRS="${TRUSTED_PROXY_CIDRS-127.0.0.1/32,::1/128}"
  export LOGIN_RATE_LIMIT_MAX="${LOGIN_RATE_LIMIT_MAX:-1000}"
  export REPORT_READER_POLL_MS="${REPORT_READER_POLL_MS:-300}" REPORT_OCR_PROVIDER="${REPORT_OCR_PROVIDER:-fake}"
  export LIMITS_MULTIPLIER="${LIMITS_MULTIPLIER:-1000}"
  export AUTH_SERVICE_URL=http://localhost:3351 USER_PROVIDER_SERVICE_URL=http://localhost:3352
  export BOOKING_SERVICE_URL=http://localhost:3353 AI_CONTENT_SERVICE_URL=http://localhost:3354
  export PAYMENT_SERVICE_URL=http://localhost:3355
  start() { # dir portvar port log
    if ss -lntH "sport = :$3" | grep -q .; then echo "port $3 busy; not starting $1" >&2; return 1; fi
    ( cd "apps/$1" && env "$2=$3" bun run src/index.ts > "${TMPDIR:-/tmp}/security-stack-$1.log" 2>&1 & echo $! >> "$PIDFILE" )
  }
  start auth-service AUTH_SERVICE_PORT 3351
  start user-provider-service USER_PROVIDER_SERVICE_PORT 3352
  start booking-service BOOKING_SERVICE_PORT 3353
  start ai-content-service AI_CONTENT_SERVICE_PORT 3354
  start payment-service PAYMENT_SERVICE_PORT 3355
  start gateway GATEWAY_PORT 3350
  for p in 3351 3352 3353 3354 3355 3350; do
    for _ in $(seq 1 40); do curl -sf --max-time 2 "http://localhost:$p/health" >/dev/null 2>&1 && break; sleep 1; done
    curl -sf --max-time 2 "http://localhost:$p/health" >/dev/null 2>&1 && echo "up :$p" || echo "NOT healthy :$p" >&2
  done
}

down() {
  [[ -f "$PIDFILE" ]] || exit 0
  while read -r pid; do
    [[ -n "$pid" ]] || continue
    # bun run forks the server: stop the recorded pid and its children only
    pkill -P "$pid" 2>/dev/null; kill "$pid" 2>/dev/null
  done < "$PIDFILE"
  rm -f "$PIDFILE"
}

case "${1:-}" in up) up ;; down) down ;; *) echo "usage: $0 up|down" >&2; exit 2 ;; esac
