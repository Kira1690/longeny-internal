#!/usr/bin/env bash
#
# Run every end-to-end suite against real infrastructure, in dependency order.
#
# The rules this follows are in prep/testing/README.md: real Postgres and Redis,
# no mocks, database-first verification, each suite responsible for its own data.
# Auth must pass before the services that trust its tokens.
#
# Usage:
#   ./scripts/run-e2e.sh              # start what is needed, run everything, stop what it started
#   ./scripts/run-e2e.sh --keep       # leave the services running afterwards
#   ./scripts/run-e2e.sh --real       # DRY RUN of the paid real-pipeline acceptance: prints the cost estimate, exits 0
#   ./scripts/run-e2e.sh --real --yes-spend
#                                     # runs ONLY test/real-pipeline.e2e.ts against real Textract + Bedrock (paid);
#                                     # never part of the default run
#
# It never stops a service it did not start, so a dev server you already have on
# :3002 survives the run.

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

KEEP=0
REAL=0
YES_SPEND=0
for arg in "$@"; do
  case "$arg" in
    --keep) KEEP=1 ;;
    --real) REAL=1 ;;
    --yes-spend) YES_SPEND=1 ;;
    *) ;;  # anything else is ignored, as before
  esac
done

RED=$'\033[31m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; BOLD=$'\033[1m'; OFF=$'\033[0m'

# ── --real: guards and the cost banner (before anything else is touched) ────────────────────

# internal-notes/ lives next to the repo (BraveLabs/internal-notes), never inside it.
REAL_ENV_FILE="../internal-notes/aws/env.sh"
[[ -f "$REAL_ENV_FILE" ]] || REAL_ENV_FILE="internal-notes/aws/env.sh"
if [[ $YES_SPEND -eq 1 && $REAL -ne 1 ]]; then
  echo "${RED}--yes-spend only makes sense together with --real${OFF}"
  exit 2
fi
# Paid runs never run in CI (P-W12-1). Same rule as apps/ai-content-service/src/config/paid-run-guard.ts.
if [[ $REAL -eq 1 && ( "${CI:-}" == "true" || "${CI:-}" == "1" || "${GITHUB_ACTIONS:-}" == "true" ) && "${ALLOW_PAID_RUN_IN_CI:-}" != "1" ]]; then
  echo "${RED}${BOLD}--real refused: CI=true. Paid runs never run in CI (override deliberately with ALLOW_PAID_RUN_IN_CI=1). Nothing was sent.${OFF}"
  exit 2
fi
if [[ $REAL -eq 1 ]]; then
  if [[ ! -f "$REAL_ENV_FILE" ]]; then
    echo "${RED}${BOLD}--real refused: internal-notes/aws/env.sh not found (the project AWS credentials)${OFF}"
    exit 1
  fi
  echo "${RED}${BOLD}REAL PIPELINE RUN: this makes PAID calls to AWS Textract and Bedrock (Sonnet 4.5).${OFF}"
  # The estimate is printed by the suite itself so the numbers have one source (no services, no AWS).
  bun run apps/ai-content-service/test/real-pipeline.e2e.ts --estimate | while IFS= read -r line; do
    echo "${RED}${BOLD}${line}${OFF}"
  done
  echo "${RED}${BOLD}Hard ceiling: the suite aborts above \$${PIPELINE_COST_CEILING_USD:-3.00} of metered cost (PIPELINE_COST_CEILING_USD).${OFF}"
  if [[ $YES_SPEND -ne 1 ]]; then
    echo
    echo "${YELLOW}Dry run: nothing was started, no AWS credentials were loaded, no AWS call was made.${OFF}"
    echo "To spend this money:  ./scripts/run-e2e.sh --real --yes-spend"
    exit 0
  fi
fi

STARTED_PIDS=()
LOG_DIR="$(mktemp -d)"
FAILED_SUITES=()
PASSED_SUITES=()

cleanup() {
  if [[ $KEEP -eq 1 ]]; then
    echo "${YELLOW}--keep: leaving ${#STARTED_PIDS[@]} service(s) running${OFF}"
    return
  fi
  for pid in "${STARTED_PIDS[@]:-}"; do
    [[ -n "$pid" ]] && kill "$pid" 2>/dev/null
  done
}
trap cleanup EXIT

# ── Preconditions ────────────────────────────────────────────────────────────

if [[ ! -f .env ]]; then
  echo "${RED}.env not found — the suites need JWT_ACCESS_SECRET and HMAC_SECRET${OFF}"
  exit 1
fi
set -a; source .env; set +a

# Foreign services. Bun lets two listeners share a port, and every service here subscribes to the
# same Redis, so a bun left over from an earlier session (another agent's ports, a --keep run)
# silently splits traffic, doubles event handling and takes the ports some suites need. Refuse
# to start while any bun process listens on a runner or default service port; print the pids.
FOREIGN=$(ss -lntpH 2>/dev/null | awk '{print $4, $NF}' | grep '"bun"' | while read -r addr proc; do
  port=${addr##*:}
  if [[ $port -ge 3000 && $port -le 3099 ]] || [[ $port -ge 3190 && $port -le 3199 ]] || [[ $port -ge 3961 && $port -le 3962 ]]; then
    echo "  :$port $(grep -oE 'pid=[0-9]+' <<< "$proc" | head -1)"
  fi
done)
if [[ -n "$FOREIGN" ]]; then
  echo "${RED}${BOLD}Refusing to start: bun services are already listening on runner/default ports:${OFF}"
  echo "$FOREIGN"
  echo "Stop them (kill <pid>) and run again; a leftover service shares Redis with this run and corrupts it."
  exit 1
fi

# w7mail is a real SMTP server. The calendar-invite suite reads the delivered
# message out of it — a fake transport would let a broken send pass.
# w8s3 is LocalStack S3 with signature validation ON, so "S3 refused the
# upload" is S3 checking the signed size and type, not LocalStack ignoring them.
for container in w7pg w7redis w7mail w8s3; do
  if ! docker ps --format '{{.Names}}' | grep -qx "$container"; then
    echo "${RED}container '$container' is not running${OFF}"
    if [[ "$container" == "w8s3" ]]; then
      echo "  docker run -d --name w8s3 -p 4566:4566 -e SERVICES=s3 -e S3_SKIP_SIGNATURE_VALIDATION=0 localstack/localstack:3"
      echo "  docker start w8s3   # if it already exists"
    elif [[ "$container" == "w7mail" ]]; then
      echo "  docker run -d --name w7mail -p 1026:1025 -p 8026:8025 axllent/mailpit:latest"
      echo "  docker start w7mail   # if it already exists"
    else
      echo "  docker start $container"
    fi
    exit 1
  fi
done

export MAILPIT_URL="${MAILPIT_URL:-http://localhost:8026}"
# The report reader polls every 5 s in production; tests wait on it, so poll fast.
export REPORT_READER_POLL_MS="${REPORT_READER_POLL_MS:-300}"
export REPORT_OCR_PROVIDER="${REPORT_OCR_PROVIDER:-fake}"
# Request budgets (V-W13-7, docs/33-rate-limits.md). Suites make hundreds of requests from one
# account, so every budget introduced by V-W13-7 is multiplied for the services started here.
# Budgets older suites assert at their exact number ignore it. The "rate limits" suite below starts
# its OWN instances without this variable and proves the production numbers.
export LIMITS_MULTIPLIER="${E2E_LIMITS_MULTIPLIER:-1000}"
# Who may tell a service the client's address (G42, V-W14-2, docs/38). Empty is the production default
# (trust nothing: the socket address is the client). The suites run client -> gateway -> service all on
# 127.0.0.1 and give each call its own X-Forwarded-For, so loopback is the one trusted proxy here.
# The G42 suite starts its own instances and sets this itself.
export TRUSTED_PROXY_CIDRS="${TRUSTED_PROXY_CIDRS-127.0.0.1/32,::1/128}"

# ── Service management ───────────────────────────────────────────────────────

# already_listening <port>
already_listening() { ss -lntH "sport = :$1" 2>/dev/null | grep -q .; }

# healthy_service <port> <expected-name>
# Bun binds with SO_REUSEPORT, so a second listener on a busy port succeeds and
# traffic is split silently. A plain 200 therefore proves nothing — the health
# body has to name the service we expect.
healthy_service() {
  local body
  body=$(curl -sf --max-time 3 "http://localhost:$1/health" 2>/dev/null) || return 1
  # The gateway aggregates downstream health and names itself differently; its
  # own status is "healthy" even while it reports the whole stack as degraded.
  if [[ "$2" == "gateway" ]]; then
    grep -q '"gateway":"healthy"' <<< "$body"
  else
    grep -q "\"service\":\"$2\"" <<< "$body"
  fi
}

# start_service <dir> <port-var> <port> <label>
start_service() {
  local dir=$1 port_var=$2 port=$3 label=$4
  local service_name=$dir

  if already_listening "$port"; then
    if healthy_service "$port" "$service_name"; then
      echo "  ${label}: already on :${port}, using it"
      return 0
    fi
    echo "${RED}  ${label}: :${port} is held by something that is not ${service_name}${OFF}"
    echo "    ss -lptn 'sport = :${port}'   # find it, stop it by pid, re-run"
    return 1
  fi

  ( cd "apps/$dir" && env "$port_var=$port" bun run src/index.ts > "$LOG_DIR/$label.log" 2>&1 & )
  sleep 6

  for _ in $(seq 1 10); do
    if healthy_service "$port" "$service_name"; then
      # Record the pid so cleanup only stops what this script started.
      local pid
      pid=$(ss -lptnH "sport = :$port" 2>/dev/null | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2)
      STARTED_PIDS+=("$pid")
      echo "  ${label}: started on :${port} (pid $pid)"
      return 0
    fi
    sleep 2
  done

  echo "${RED}  ${label}: failed to become healthy on :${port}${OFF}"
  tail -5 "$LOG_DIR/$label.log"
  return 1
}

# run_suite <label> <base-url> <command...>
# The base URL is passed explicitly because each suite defaults to the port its
# author developed against; the runner owns the real ports.
run_suite() {
  local label=$1 base=$2; shift 2
  echo
  echo "${BOLD}── $label${OFF}"
  local out
  out=$(TEST_BASE_URL="$base" "$@" 2>&1)
  local status=$?
  echo "$out" | tail -25
  if [[ $status -eq 0 ]]; then
    PASSED_SUITES+=("$label")
  else
    FAILED_SUITES+=("$label")
  fi
}

# ── Phase 1 — schemas ────────────────────────────────────────────────────────

echo "${BOLD}Phase 1 — schema${OFF}"
( cd apps/user-provider-service && bunx drizzle-kit migrate >/dev/null 2>&1 ) \
  && echo "  user-provider: migrations applied" \
  || echo "${YELLOW}  user-provider: migrate reported an issue — continuing${OFF}"

( cd apps/ai-content-service && bunx drizzle-kit migrate >/dev/null 2>&1 ) \
  && echo "  ai-content: migrations applied" \
  || echo "${YELLOW}  ai-content: migrate reported an issue — continuing${OFF}"

( cd apps/booking-service && bunx drizzle-kit migrate >/dev/null 2>&1 ) \
  && echo "  booking: migrations applied" \
  || echo "${YELLOW}  booking: migrate reported an issue — continuing${OFF}"

( cd apps/payment-service && bunx drizzle-kit migrate >/dev/null 2>&1 ) \
  && echo "  payment: migrations applied" \
  || echo "${YELLOW}  payment: migrate reported an issue — continuing${OFF}"

# Roles and permissions are seeded data, not migrated (CARRY-FORWARD D11). A fresh database
# has none of the Week 11 permissions until this runs; it is idempotent.
( cd apps/auth-service && bun run db:seed >/dev/null 2>&1 ) \
  && echo "  auth: roles and permissions seeded (idempotent)" \
  || echo "${YELLOW}  auth: seed reported an issue — continuing${OFF}"

docker exec -i w7pg psql -U longeny -d longeny_core \
  < apps/user-provider-service/src/db/enforce-append-only.sql >/dev/null 2>&1 \
  && echo "  audit tables (core): append-only triggers installed"

docker exec -i w7pg psql -U longeny -d longeny_ai_content \
  < apps/ai-content-service/src/db/enforce-append-only.sql >/dev/null 2>&1 \
  && echo "  audit tables (ai-content): append-only triggers installed"

# ── --real: the paid acceptance run, nothing else ────────────────────────────────────────────
#
# Only reached with --real --yes-spend. It starts fresh services (ai-content with the PAID
# providers), runs ONLY test/real-pipeline.e2e.ts in real mode, prints its summary and cost,
# and stops what it started. Report storage stays on LocalStack (S3_ENDPOINT_URL); no AWS
# resource is created. The project profile comes from env.sh, loaded in subshells for the
# ai-content service and the suite only, so no other service ever sees AWS credentials.

BEDROCK_SONNET="global.anthropic.claude-sonnet-4-5-20250929-v1:0"

# Runs "$@" with the real-AWS environment. AWS_ENDPOINT_URL is unset because the SDK sends
# every client (Textract, Bedrock, STS) to it when set; the LocalStack placeholder keys are
# unset because they would shadow the profile.
with_real_aws() {
  (
    # shellcheck disable=SC1090
    source "$REAL_ENV_FILE"
    unset AWS_ENDPOINT_URL AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
    export RRO_AI_PROVIDER=bedrock REPORT_OCR_PROVIDER=textract
    export BEDROCK_MODEL_ID_RRO="$BEDROCK_SONNET" BEDROCK_MODEL_ID_EXTRACTION="$BEDROCK_SONNET"
    export TEXTRACT_REGION=ap-south-1 AWS_ACCOUNT_ID=836533914754
    export S3_ENDPOINT_URL="${S3_ENDPOINT_URL:-http://localhost:4566}"
    "$@"
  )
}

start_ai_content_real() {
  if already_listening 3004; then
    echo "${RED}  ai-content: :3004 is already in use. A real run needs its own ai-content with the paid providers; stop it and re-run.${OFF}"
    return 1
  fi
  with_real_aws env AI_CONTENT_SERVICE_PORT=3004 \
    bash -c 'cd apps/ai-content-service && exec bun run src/index.ts' > "$LOG_DIR/ai-content.log" 2>&1 &
  for _ in $(seq 1 20); do
    sleep 2
    if healthy_service 3004 ai-content-service; then
      local pid
      pid=$(ss -lptnH "sport = :3004" 2>/dev/null | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2)
      STARTED_PIDS+=("$pid")
      echo "  ai-content (Textract + Bedrock, report storage on LocalStack): started on :3004 (pid $pid)"
      return 0
    fi
  done
  echo "${RED}  ai-content: failed to become healthy (an AWS account guard failure also ends here)${OFF}"
  tail -8 "$LOG_DIR/ai-content.log"
  return 1
}

if [[ $REAL -eq 1 ]]; then
  echo
  echo "${BOLD}Real pipeline — services${OFF}"
  export LOGIN_RATE_LIMIT_MAX="${E2E_LOGIN_RATE_LIMIT_MAX:-1000}"
  start_service auth-service          AUTH_SERVICE_PORT          3001 auth          || exit 1
  start_service user-provider-service USER_PROVIDER_SERVICE_PORT 3002 user-provider || exit 1
  start_ai_content_real || exit 1
  unset LOGIN_RATE_LIMIT_MAX

  echo
  echo "${BOLD}Real pipeline — suite (this is the paid part)${OFF}"
  # bun loads the repo .env (LocalStack placeholders) into any variable that is unset, so the
  # suite gets them back; an explicitly empty value is kept and counts as unset for the SDK.
  with_real_aws env AWS_ENDPOINT_URL= AWS_ACCESS_KEY_ID= AWS_SECRET_ACCESS_KEY= AWS_SESSION_TOKEN= PIPELINE_MODE=real \
    AUTH_URL=http://localhost:3001 USER_PROVIDER_URL=http://localhost:3002 TEST_BASE_URL=http://localhost:3004 \
    PIPELINE_COST_CEILING_USD="${PIPELINE_COST_CEILING_USD:-3.00}" \
    bun run apps/ai-content-service/test/real-pipeline.e2e.ts
  REAL_STATUS=$?
  echo
  if [[ $REAL_STATUS -eq 0 ]]; then
    echo "${GREEN}Real pipeline passed.${OFF}"
  else
    echo "${RED}Real pipeline FAILED (exit $REAL_STATUS). Service logs: $LOG_DIR${OFF}"
  fi
  exit $REAL_STATUS
fi

# ── Phase 2 — services ───────────────────────────────────────────────────────

echo
echo "${BOLD}Phase 2 — services${OFF}"
start_service auth-service          AUTH_SERVICE_PORT          3001 auth
start_service user-provider-service USER_PROVIDER_SERVICE_PORT 3002 user-provider
start_service booking-service       BOOKING_SERVICE_PORT       3003 booking
start_service ai-content-service    AI_CONTENT_SERVICE_PORT    3004 ai-content
start_service payment-service       PAYMENT_SERVICE_PORT       3005 payment
start_service gateway               GATEWAY_PORT               3000 gateway
# Part 1 of verified consent (V-W13-4) is the OPT-IN behaviour: a dependent is only asked when someone
# asks. Since V-W14-1 the default is to ask at creation (CONSENT_AUTO_REQUEST), so that suite runs
# against its own user-provider with the switch off. consent-part-2 proves the default and the switch.
CONSENT_AUTO_REQUEST=false start_service user-provider-service USER_PROVIDER_SERVICE_PORT 3012 "user-provider (consent opt-in)"

# ── Phase 3 — suites, in dependency order ────────────────────────────────────

echo
echo "${BOLD}Phase 3 — suites${OFF}"

# Auth first, since the rest trust its tokens. It runs against the production login
# limit (5 per 15 minutes): auth-rbac asserts the sixth attempt is refused.
run_suite "auth+rbac" "http://localhost:3001" bun run apps/auth-service/test/auth-rbac.e2e.ts

# Every later suite registers and logs in real accounts from one address, which the
# production limit would throttle. Restart auth with the limit raised (LOGIN_RATE_LIMIT_MAX,
# read by auth-service config). Only possible when this script started auth itself.
AUTH_PID=$(ss -lptnH "sport = :3001" 2>/dev/null | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2)
if printf '%s\n' "${STARTED_PIDS[@]:-}" | grep -qx "$AUTH_PID"; then
  kill "$AUTH_PID" 2>/dev/null; sleep 2
  LOGIN_RATE_LIMIT_MAX="${E2E_LOGIN_RATE_LIMIT_MAX:-1000}" start_service auth-service AUTH_SERVICE_PORT 3001 "auth (login limit raised)"
else
  echo "${YELLOW}  auth was not started by this run: login limit unchanged, suites that log in many accounts may be throttled${OFF}"
fi

# label | base url | path
for suite in \
  "profiles+rro (opt-in consent instance)|http://localhost:3012|apps/user-provider-service/test/profiles-rro.e2e.ts" \
  "profile scoping|http://localhost:3002|apps/user-provider-service/test/profile-scoping.e2e.ts" \
  "self profile unique|http://localhost:3002|apps/user-provider-service/test/self-profile-unique.e2e.ts" \
  "compliance|http://localhost:3002|apps/user-provider-service/test/compliance.e2e.ts" \
  "care team schema|http://localhost:3002|apps/user-provider-service/test/care-team-schema.e2e.ts" \
  "care team|http://localhost:3002|apps/user-provider-service/test/care-team.e2e.ts" \
  "care plans|http://localhost:3002|apps/user-provider-service/test/care-plan.e2e.ts" \
  "rro domain schema|http://localhost:3002|apps/user-provider-service/test/rro-domain-schema.e2e.ts" \
  "rro confirm gate|http://localhost:3002|apps/user-provider-service/test/rro-confirm.e2e.ts" \
  "care plan tasks+notes|http://localhost:3002|apps/user-provider-service/test/care-plan-tasks.e2e.ts" \
  "check-ins+reminders|http://localhost:3002|apps/user-provider-service/test/check-ins.e2e.ts" \
  "adherence+outcomes|http://localhost:3002|apps/user-provider-service/test/adherence.e2e.ts" \
  "red flags|http://localhost:3002|apps/user-provider-service/test/red-flags.e2e.ts" \
  "transition review|http://localhost:3002|apps/user-provider-service/test/transition-review.e2e.ts" \
  "change team+outcome review+reassessment|http://localhost:3002|apps/user-provider-service/test/change-team-outcome-review.e2e.ts" \
  "provider queue+case detail|http://localhost:3002|apps/user-provider-service/test/provider-queue-case.e2e.ts" \
  "health map|http://localhost:3002|apps/user-provider-service/test/health-map.e2e.ts" \
  "user dashboard (opt-in consent instance)|http://localhost:3012|apps/user-provider-service/test/dashboard.e2e.ts" \
  "outcomes+reporting|http://localhost:3002|apps/user-provider-service/test/outcomes-reporting.e2e.ts" \
  "admin console|http://localhost:3002|apps/user-provider-service/test/admin-console.e2e.ts" \
  "family flows (opt-in consent instance)|http://localhost:3012|apps/user-provider-service/test/family-flows.e2e.ts" \
  "verified consent part 1 (opt-in instance)|http://localhost:3012|apps/user-provider-service/test/verified-consent.e2e.ts" \
  "verified consent part 2|http://localhost:3002|apps/user-provider-service/test/consent-part-2.e2e.ts" \
  "gdpr export+erase (all services)|http://localhost:3002|apps/user-provider-service/test/gdpr-export-erase.e2e.ts" \
  "internal jobs (timers' client)|http://localhost:3002|infrastructure/ops/test/internal-jobs.e2e.ts" \
  "rate limits (own production-limit instances)|http://localhost:3002|apps/user-provider-service/test/rate-limits.e2e.ts" \
  "intake+rro|http://localhost:3004|apps/ai-content-service/test/intake-rro.e2e.ts" \
  "ai classify+summary|http://localhost:3004|apps/ai-content-service/test/ai-classify.e2e.ts" \
  "ai guardrails|http://localhost:3004|apps/ai-content-service/test/guardrails.e2e.ts" \
  "reports timeline|http://localhost:3004|apps/ai-content-service/test/reports-timeline.e2e.ts" \
  "report storage|http://localhost:3004|apps/ai-content-service/test/report-storage.e2e.ts" \
  "reports|http://localhost:3004|apps/ai-content-service/test/reports.e2e.ts" \
  "biomarkers|http://localhost:3004|apps/ai-content-service/test/biomarkers.e2e.ts" \
  "report sections|http://localhost:3004|apps/ai-content-service/test/report-sections.e2e.ts" \
  "marker domain+config|http://localhost:3004|apps/ai-content-service/test/marker-domain.e2e.ts" \
  "domain engine|http://localhost:3004|apps/ai-content-service/test/domain-engine.e2e.ts" \
  "domain provider fallback|http://localhost:3004|apps/ai-content-service/test/domain-provider-fallback.e2e.ts" \
  "care plan draft|http://localhost:3004|apps/ai-content-service/test/care-plan-draft.e2e.ts" \
  "care plan draft fallback|http://localhost:3004|apps/ai-content-service/test/care-plan-draft-fallback.e2e.ts" \
  "section 7 flow|http://localhost:3004|apps/ai-content-service/test/section7-flow.e2e.ts" \
  "outcome narrative|http://localhost:3004|apps/ai-content-service/test/outcome-narrative.e2e.ts" \
  "internal ai service limit|http://localhost:3004|apps/ai-content-service/test/internal-ai-limit.e2e.ts" \
  "usage metering|http://localhost:3004|apps/ai-content-service/test/usage.e2e.ts" \
  "booking profiles+invite|http://localhost:3003|apps/booking-service/test/booking-profile.e2e.ts" \
  "payments rbac|http://localhost:3005|apps/payment-service/test/payments-rbac.e2e.ts" \
  "bookings ownership|http://localhost:3003|apps/booking-service/test/bookings-ownership.e2e.ts" \
  "gateway routing|http://localhost:3000|apps/gateway/test/gateway-routing.e2e.ts" \
  "gateway health|http://localhost:3000|apps/gateway/test/gateway-health.e2e.ts" \
; do
  IFS='|' read -r label base path <<< "$suite"
  [[ -f "$path" ]] && run_suite "$label" "$base" bun run "$path"
done

# bun test files (assertion-style, not the plain-script style)
[[ -f apps/ai-content-service/test/rro-domain-config.test.ts ]] && \
  run_suite "rro domain config" "http://localhost:3004" \
    bun test apps/ai-content-service/test/rro-domain-config.test.ts

[[ -f apps/ai-content-service/test/domain-engine.test.ts ]] && \
  run_suite "domain engine unit" "http://localhost:3004" \
    bun test apps/ai-content-service/test/domain-engine.test.ts

# Every ai-content unit test file in one run (parser, extraction logic + store on real
# Postgres, guardrails, domain engine/eval/assessment, care-plan draft, usage metering, ...).
run_suite "ai-content unit tests" "http://localhost:3004" \
  bun test apps/ai-content-service/test/*.test.ts

[[ -f apps/ai-content-service/test/domain-assessment.test.ts ]] && \
  run_suite "domain assessment unit" "http://localhost:3004" \
    bun test apps/ai-content-service/test/domain-assessment.test.ts

[[ -f apps/ai-content-service/test/domain-eval.test.ts ]] && \
  run_suite "domain eval fixtures" "http://localhost:3004" \
    bun test apps/ai-content-service/test/domain-eval.test.ts

[[ -f apps/ai-content-service/test/care-plan-draft.test.ts ]] && \
  run_suite "care plan draft unit" "http://localhost:3004" \
    bun test apps/ai-content-service/test/care-plan-draft.test.ts

[[ -f apps/ai-content-service/test/functional-intake.test.ts ]] && \
  run_suite "functional intake" "http://localhost:3004" \
    bun test apps/ai-content-service/test/functional-intake.test.ts

[[ -f apps/user-provider-service/test/adherence.test.ts ]] && \
  run_suite "adherence unit" "http://localhost:3002" \
    bun test apps/user-provider-service/test/adherence.test.ts

[[ -f apps/user-provider-service/test/red-flags.test.ts ]] && \
  run_suite "red flags unit" "http://localhost:3002" \
    bun test apps/user-provider-service/test/red-flags.test.ts

[[ -f apps/user-provider-service/test/transition-criteria.test.ts ]] && \
  run_suite "transition criteria unit" "http://localhost:3002" \
    bun test apps/user-provider-service/test/transition-criteria.test.ts

[[ -f apps/user-provider-service/test/change-team-outcome-review.test.ts ]] && \
  run_suite "change team+outcome review unit" "http://localhost:3002" \
    bun test apps/user-provider-service/test/change-team-outcome-review.test.ts

[[ -f apps/user-provider-service/test/health-map.test.ts ]] && \
  run_suite "health map unit" "http://localhost:3002" \
    bun test apps/user-provider-service/test/health-map.test.ts

[[ -f apps/user-provider-service/test/dashboard.test.ts ]] && \
  run_suite "user dashboard unit" "http://localhost:3002" \
    bun test apps/user-provider-service/test/dashboard.test.ts

[[ -f apps/user-provider-service/test/outcomes-reporting.test.ts ]] && \
  run_suite "outcomes reporting unit" "http://localhost:3002" \
    bun test apps/user-provider-service/test/outcomes-reporting.test.ts

[[ -f apps/user-provider-service/test/rate-limits.test.ts ]] && \
  run_suite "rate limits unit" "http://localhost:3002" \
    bun test apps/user-provider-service/test/rate-limits.test.ts

[[ -f apps/user-provider-service/test/verified-consent.test.ts ]] && \
  run_suite "verified consent unit" "http://localhost:3002" \
    bun test apps/user-provider-service/test/verified-consent.test.ts

# GDPR registry completeness (V-W14-1): fails when a table exists in a database that its registry does not list.
for svc in user-provider ai-content booking payment auth; do
  [[ -f apps/$svc-service/test/gdpr-registry.test.ts ]] && \
    run_suite "gdpr registry: $svc" "http://localhost:3002" \
      bun test apps/$svc-service/test/gdpr-registry.test.ts
done

[[ -f apps/user-provider-service/test/provider-queue.test.ts ]] && \
  run_suite "provider queue unit" "http://localhost:3002" \
    bun test apps/user-provider-service/test/provider-queue.test.ts

[[ -f apps/booking-service/test/calendar-oauth-state.test.ts ]] && \
  run_suite "calendar oauth state" "http://localhost:3003" \
    bun test apps/booking-service/test/calendar-oauth-state.test.ts

[[ -f apps/ai-content-service/test/report-reader.test.ts ]] && \
  run_suite "report reader" "http://localhost:3004" \
    bun test apps/ai-content-service/test/report-reader.test.ts

[[ -f apps/gateway/test/health-summary.test.ts ]] && \
  run_suite "gateway health rules" "http://localhost:3000" \
    bun test apps/gateway/test/health-summary.test.ts

[[ -f apps/ai-content-service/test/eval-scoring.test.ts ]] && \
  run_suite "eval scorers" "http://localhost:3004" \
    bun test apps/ai-content-service/test/eval-scoring.test.ts

[[ -f apps/ai-content-service/test/guardrails.test.ts ]] && \
  run_suite "ai guardrails unit" "http://localhost:3004" \
    bun test apps/ai-content-service/test/guardrails.test.ts

# The AI quality gate (rules provider: free, no model, no AWS). Thresholds: eval/thresholds.ts.
[[ -f apps/ai-content-service/eval/run-eval.ts ]] && \
  run_suite "ai eval (rules, free)" "http://localhost:3004" \
    bash -c 'cd apps/ai-content-service && bun run eval'

# ── V-W14-2 security (docs/38) ────────────────────────────────────────────────
run_suite "security: middleware unit (trusted proxy, headers, errors)" "http://localhost:3002" bun test packages/middleware/test
run_suite "security: G42 forged X-Forwarded-For (own instances)" "http://localhost:3002" bun run testing/security-ratelimit.e2e.ts
run_suite "security: headers + CORS (all services, gateway)" "http://localhost:3002" bun run testing/security-headers.e2e.ts
run_suite "security: route matrix (every route of every service)" "http://localhost:3002" bun run testing/route-matrix.e2e.ts
run_suite "security: production seeds no published-password account" "http://localhost:3001" bun test apps/auth-service/test/seed-guard.test.ts

# ── Summary ──────────────────────────────────────────────────────────────────

echo
echo "${BOLD}════ Summary ════${OFF}"
for s in "${PASSED_SUITES[@]:-}"; do [[ -n "$s" ]] && echo "  ${GREEN}pass${OFF}  $s"; done
for s in "${FAILED_SUITES[@]:-}"; do [[ -n "$s" ]] && echo "  ${RED}FAIL${OFF}  $s"; done

if [[ ${#FAILED_SUITES[@]} -gt 0 ]]; then
  echo
  echo "${RED}${#FAILED_SUITES[@]} suite(s) failed. Service logs: $LOG_DIR${OFF}"
  exit 1
fi

echo
echo "${GREEN}All suites passed.${OFF}"
