#!/usr/bin/env bash
#
# Pages someone when the model, OCR, the audit trail or an internal call breaks.
#
# Run every two minutes by longeny-alert-check.timer. It looks back over a short
# window, decides which conditions are firing, and publishes to an SNS topic when
# one STARTS firing (and again when it clears). While it keeps firing it repeats
# only after a cooldown, so a long outage is one page and a reminder, not a flood.
#
# What it watches, and why each one matters:
#   model_errors      a model call failed or timed out, so reports go unextracted
#   textract_errors   OCR failed, so scanned reports stay unread
#   reports_failed    reports that could not be read at all
#   hmac_rejected     internal calls refused: a signing bug, clock skew, or probing
#   audit_failed      an audit row could not be written: a health-data access went unrecorded
#   metering_failed   cost rows could not be written, so spend is no longer known
#   service_down      a service or the gateway is not answering
#
# Nothing patient-identifying is read or sent: counts, error codes and ids only.
#
#   alert-check.sh            normal run
#   alert-check.sh --test     publish one test message and exit (proves the channel)
#   alert-check.sh --dry-run  say what would be sent, send nothing
#
# Config (all optional except the topic) comes from the environment or
# /etc/longeny-alerts.env:
#   ALERT_TOPIC_ARN, ALERT_WINDOW_MIN=10, ALERT_COOLDOWN_MIN=30, ALERT_STATE_DIR,
#   ALERT_MODEL_ERRORS=2, ALERT_HMAC=5, AWS_REGION=ap-south-1
set -uo pipefail

[[ -f /etc/longeny-alerts.env ]] && . /etc/longeny-alerts.env

TOPIC="${ALERT_TOPIC_ARN:-}"
REGION="${AWS_REGION:-ap-south-1}"
WINDOW="${ALERT_WINDOW_MIN:-10}"
COOLDOWN=$(( ${ALERT_COOLDOWN_MIN:-30} * 60 ))
STATE_DIR="${ALERT_STATE_DIR:-/var/lib/longeny-alerts}"
MODEL_ERR_MIN="${ALERT_MODEL_ERRORS:-2}"
HMAC_MIN="${ALERT_HMAC:-5}"
PG_CONTAINER="${ALERT_PG_CONTAINER:-longeny-postgres}"
HOST="$(hostname)"
MODE="run"
[[ "${1:-}" == "--test" ]] && MODE="test"
[[ "${1:-}" == "--dry-run" ]] && MODE="dry"

log() { logger -t longeny-alert -p "user.$1" -- "$2"; }

publish() { # subject message
  local subject="$1" message="$2"
  log crit "$subject :: $message"
  [[ "$MODE" == "dry" ]] && { echo "WOULD SEND: $subject :: $message"; return 0; }
  if [[ -z "$TOPIC" ]]; then log crit "ALERT DELIVERY FAILED: ALERT_TOPIC_ARN is not set"; return 1; fi
  if ! aws sns publish --region "$REGION" --topic-arn "$TOPIC" \
        --subject "${subject:0:99}" --message "$message" >/dev/null 2>&1; then
    log crit "ALERT DELIVERY FAILED: could not publish '$subject' to SNS"
    return 1
  fi
}

if [[ "$MODE" == "test" ]]; then
  publish "[LONGENY TEST] alert channel on $HOST" "This is a test from alert-check.sh. If you can read it, paging works. $(date -u +%FT%TZ)"
  exit $?
fi

mkdir -p "$STATE_DIR" 2>/dev/null || { log crit "ALERT CHECK BROKEN: cannot create $STATE_DIR"; exit 2; }

psql_q() { docker exec -i "$PG_CONTAINER" psql -U longeny -d longeny_ai_content -At -F'|' -c "$1" 2>&1; }

# ── Gather what is firing: one "key|summary" line per firing condition ──────
FIRING=()
fire() { FIRING+=("$1|$2"); }

# Model and OCR calls, from the metering table.
if out=$(psql_q "SELECT kind, status, count(*) FROM ai_usage WHERE occurred_at > now() - interval '${WINDOW} minutes' AND status <> 'ok' GROUP BY 1,2" ); then
  model_fail=0; model_timeout=0; tx_fail=0
  while IFS='|' read -r kind status n; do
    [[ -z "$kind" ]] && continue
    [[ "$kind" == "model" && "$status" == "error" ]] && model_fail=$n
    [[ "$kind" == "model" && "$status" == "timeout" ]] && model_timeout=$n
    [[ "$kind" == "textract" ]] && tx_fail=$(( tx_fail + n ))
  done <<< "$out"
  codes=$(psql_q "SELECT error_code||' x'||count(*) FROM ai_usage WHERE occurred_at > now() - interval '${WINDOW} minutes' AND status <> 'ok' GROUP BY error_code ORDER BY count(*) DESC LIMIT 3" | paste -sd, -)
  if (( model_fail + model_timeout >= MODEL_ERR_MIN || model_timeout >= 1 )); then
    fire model_errors "model calls failing in the last ${WINDOW} min: ${model_fail} errors, ${model_timeout} timeouts (${codes:-no code}). Reports cannot be extracted until this clears."
  fi
  (( tx_fail >= MODEL_ERR_MIN )) && fire textract_errors "OCR (Textract) failing: ${tx_fail} failures in the last ${WINDOW} min (${codes:-no code}). Scanned reports will stay unread."
elif grep -q 'does not exist' <<< "$out"; then
  :  # metering not deployed here yet: skip, do not page for it
else
  fire alert_check_broken "cannot query the database: ${out:0:160}"
fi

failed=$(psql_q "SELECT count(*) FROM documents WHERE processing_status = 'failed' AND updated_at > now() - interval '${WINDOW} minutes'" | head -1)
[[ "$failed" =~ ^[0-9]+$ ]] && (( failed >= MODEL_ERR_MIN )) && fire reports_failed "${failed} reports could not be read in the last ${WINDOW} min."

# Log-based signals: stable message strings emitted by the services.
J="journalctl -u longeny-ai-content -u longeny-user-provider -u longeny-auth -u longeny-gateway --since=-${WINDOW}min -o cat --no-pager"
count_log() { $J 2>/dev/null | grep -c -- "$1"; }
hm=$(count_log 'HMAC rejected');            (( hm >= HMAC_MIN )) && fire hmac_rejected "${hm} internal calls refused in ${WINDOW} min (HMAC rejected). A signing bug, clock skew, or someone probing."
af=$(( $(count_log 'Audit sink write failed') + $(count_log 'Extraction audit write failed') ))
(( af >= 1 )) && fire audit_failed "${af} audit rows could not be written in ${WINDOW} min. Health-data access went unrecorded."
mf=$(count_log 'usage metering write failed'); (( mf >= 1 )) && fire metering_failed "${mf} usage rows could not be written in ${WINDOW} min. Model and OCR spend is no longer being recorded."

# Services.
for unit in longeny-auth longeny-user-provider longeny-ai-content longeny-gateway; do
  state=$(systemctl is-active "$unit" 2>/dev/null)
  [[ "$state" != "active" ]] && fire "service_down_${unit#longeny-}" "$unit is ${state:-unknown}."
done
curl -sf --max-time 5 -o /dev/null http://localhost:4001/health || fire service_down_gateway_health "the gateway health check is failing (a downstream service is unhealthy or the gateway is down)."

# ── Decide what to send ─────────────────────────────────────────────────────
now=$(date +%s); sent_failed=0
declare -A NOW_FIRING=()
for item in "${FIRING[@]}"; do
  key="${item%%|*}"; msg="${item#*|}"; NOW_FIRING[$key]=1
  f="$STATE_DIR/$key"
  last=0; [[ -f "$f" ]] && last=$(cat "$f" 2>/dev/null || echo 0)
  if (( last == 0 )) ; then
    publish "[LONGENY ALERT] $key on $HOST" "$msg" && echo "$now" > "$f" || sent_failed=1
  elif (( now - last >= COOLDOWN )); then
    publish "[LONGENY ALERT, still firing] $key on $HOST" "$msg" && echo "$now" > "$f" || sent_failed=1
  fi
done

for f in "$STATE_DIR"/*; do
  [[ -f "$f" ]] || continue
  key=$(basename "$f")
  if [[ -z "${NOW_FIRING[$key]:-}" ]]; then
    publish "[LONGENY RESOLVED] $key on $HOST" "$key is no longer firing as of $(date -u +%FT%TZ)." && rm -f "$f" || sent_failed=1
  fi
done

exit $sent_failed
