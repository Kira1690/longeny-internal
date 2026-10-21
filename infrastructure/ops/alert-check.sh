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
# Added for Weeks 10-13 (M-W13-1; docs/35-performance.md section "Monitoring"):
#   job_timer_*       a daily internal job (reassessment-scan, outcomes-compute, consent-scan) has its
#                     timer missing or stopped, its last run failed, or it has not succeeded in
#                     ALERT_JOB_MAX_AGE_H (36) hours. These are the three silent failures of G73,
#                     G127 and G145: nothing else notices a scheduler that never runs.
#   reassessments_growing   pending reassessments grew by ALERT_REASSESS_GROWTH_PCT (50) percent and at
#                     least ALERT_REASSESS_GROWTH_MIN (50) over the sample 24 h ago: the clinicians are
#                     not keeping up, or the scan is queueing a flood.
#   outcomes_data_stale     the newest profile_outcome.computed_at is older than
#                     ALERT_OUTCOMES_MAX_AGE_H (192 = 8 days) hours. Rows are WEEKLY (docs/22), so on
#                     6 days of 7 a healthy job creates nothing; the 36 hour rule belongs to the job
#                     (job_timer_outcomes-compute), this one to the data it should have produced.
#   consent_overdue   verified-consent requests still `pending` more than a day past their 14-day
#                     expiry: the consent scan is not expiring them, so they block a profile for ever.
#   red_flag_open_long      red flags open for ALERT_REDFLAG_DAYS (7) days or more on an active profile
#                     (count and age only): the lead has not cleared them, and the patient is paused.
#   errors_5xx        ALERT_5XX (10) or more 5xx answers in the window, from the services' own request log.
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
#   ALERT_MODEL_ERRORS=2, ALERT_HMAC=5, AWS_REGION=ap-south-1,
#   ALERT_JOB_TIMERS="reassessment-scan outcomes-compute consent-scan" (empty disables the job checks),
#   ALERT_JOB_MAX_AGE_H=36, ALERT_OUTCOMES_MAX_AGE_H=192, ALERT_REASSESS_GROWTH_PCT=50,
#   ALERT_REASSESS_GROWTH_MIN=50, ALERT_REDFLAG_DAYS=7, ALERT_5XX=10, ALERT_CORE_DB=longeny_core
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
JOB_TIMERS="${ALERT_JOB_TIMERS-reassessment-scan outcomes-compute consent-scan}"
JOB_MAX_AGE_H="${ALERT_JOB_MAX_AGE_H:-36}"
OUTCOMES_MAX_AGE_H="${ALERT_OUTCOMES_MAX_AGE_H:-192}"
REASSESS_GROWTH_PCT="${ALERT_REASSESS_GROWTH_PCT:-50}"
REASSESS_GROWTH_MIN="${ALERT_REASSESS_GROWTH_MIN:-50}"
REDFLAG_DAYS="${ALERT_REDFLAG_DAYS:-7}"
ERR_5XX_MIN="${ALERT_5XX:-10}"
CORE_DB="${ALERT_CORE_DB:-longeny_core}"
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
core_q() { docker exec -i "$PG_CONTAINER" psql -U longeny -d "$CORE_DB" -At -F'|' -c "$1" 2>&1; }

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
count_log_re() { $J 2>/dev/null | grep -cE -- "$1"; }
now_s=$(date +%s)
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

# ── Weeks 10-13: the daily jobs, the clinical backlog and server errors ─────
# 5xx answers, from the request log line every service writes ("status":500). A rate, not a single
# error: one failed call is a user's problem, ten in ten minutes is ours.
e5=$(count_log_re '"status":5[0-9][0-9]')
(( e5 >= ERR_5XX_MIN )) && fire errors_5xx "${e5} server errors (5xx) in the last ${WINDOW} min across auth, user-provider, ai-content and the gateway."

# The three daily jobs (infrastructure/ops/internal-job.sh). `Result` is systemd's verdict on the last
# run; the journal tag holds the job's own "ok http=200" line, so a timer that fires but never reaches
# the service is caught as well.
for job in $JOB_TIMERS; do
  timer="longeny-${job}.timer"; svc="longeny-${job}.service"
  if [[ "$(systemctl show -p LoadState --value "$timer" 2>/dev/null)" != "loaded" ]]; then
    fire "job_timer_${job}" "$timer is not installed. ${job} never runs, so its work is silently not done (infrastructure/ops/internal-job.sh, runbook section 11)."
    continue
  fi
  if [[ "$(systemctl is-active "$timer" 2>/dev/null)" != "active" ]]; then
    fire "job_timer_${job}" "$timer is not active. ${job} is not scheduled."
    continue
  fi
  if [[ "$(systemctl show -p Result --value "$svc" 2>/dev/null)" == "exit-code" || "$(systemctl is-failed "$svc" 2>/dev/null)" == "failed" ]]; then
    fire "job_timer_${job}" "the last run of ${job} FAILED (journalctl -t longeny-${job} -n 20). 401 is a wrong HMAC_SECRET or clock skew, 502 is ai-content down, 'could not reach' is the wrong URL."
    continue
  fi
  # Grace for a timer installed less than the allowed age ago: it has not had its chance yet.
  since_epoch=$(date -d "$(systemctl show -p ActiveEnterTimestamp --value "$timer" 2>/dev/null)" +%s 2>/dev/null || echo 0)
  if (( since_epoch > 0 && now_s - since_epoch > JOB_MAX_AGE_H * 3600 )); then
    okc=$(journalctl -t "longeny-${job}" --since "-${JOB_MAX_AGE_H}h" -o cat --no-pager 2>/dev/null | grep -c ' ok http=')
    (( okc == 0 )) && fire "job_timer_${job}" "${job} has not succeeded in ${JOB_MAX_AGE_H} hours (no 'ok http=' line in the journal)."
  fi
done

# Database-backed signals. A database that cannot be read is not paged here (the model check above
# already pages for that); these only fire on an answer.
if out=$(core_q "SELECT count(*) FROM reassessment_trigger r JOIN profiles p ON p.id = r.profile_id WHERE r.status = 'pending' AND p.status = 'active'") && [[ "$out" =~ ^[0-9]+$ ]]; then
  pend=$out
  mkdir -p "$STATE_DIR/metrics" 2>/dev/null
  echo "$now_s $pend" >> "$STATE_DIR/metrics/reassessments_pending"
  # keep two days of samples; compare with the newest sample that is at least 24 h old
  tail -n 1500 "$STATE_DIR/metrics/reassessments_pending" > "$STATE_DIR/metrics/reassessments_pending.tmp" && mv "$STATE_DIR/metrics/reassessments_pending.tmp" "$STATE_DIR/metrics/reassessments_pending"
  base=$(awk -v cut=$(( now_s - 86400 )) '$1 <= cut { v = $2 } END { if (v != "") print v }' "$STATE_DIR/metrics/reassessments_pending")
  if [[ -n "$base" ]] && (( pend - base >= REASSESS_GROWTH_MIN )) && (( pend * 100 >= base * (100 + REASSESS_GROWTH_PCT) )); then
    fire reassessments_growing "pending reassessments grew from ${base} to ${pend} in 24 h (limit +${REASSESS_GROWTH_PCT}% and +${REASSESS_GROWTH_MIN}). Clinicians are not keeping up, or the scan is queueing a flood."
  fi
fi

if out=$(core_q "SELECT COALESCE(floor(extract(epoch FROM now() - max(computed_at)) / 3600)::int, -1) FROM profile_outcome") && [[ "$out" =~ ^-?[0-9]+$ ]]; then
  if (( out < 0 )); then
    : # no outcome row exists yet: the job checks above cover a job that never ran
  elif (( out > OUTCOMES_MAX_AGE_H )); then
    fire outcomes_data_stale "the newest stored outcome was computed ${out} hours ago (limit ${OUTCOMES_MAX_AGE_H}). The admin adherence figures are stale (compare adherence.computed_at in GET /admin/reports/outcomes)."
  fi
fi

if out=$(core_q "SELECT count(*) FROM consent_verification WHERE status = 'pending' AND expires_at < now() - interval '1 day'") && [[ "$out" =~ ^[0-9]+$ ]] && (( out >= 1 )); then
  fire consent_overdue "${out} verified-consent request(s) are still pending more than a day past their expiry. The consent scan is not expiring them."
fi

if out=$(core_q "SELECT count(*) || '|' || COALESCE(floor(max(extract(epoch FROM now() - f.raised_at)) / 86400)::int, 0) FROM profile_red_flags f JOIN profiles p ON p.id = f.profile_id WHERE f.status = 'open' AND p.status = 'active' AND f.raised_at < now() - interval '${REDFLAG_DAYS} days'") && [[ "$out" =~ ^[0-9]+\|[0-9]+$ ]]; then
  rf_n=${out%%|*}; rf_days=${out##*|}
  (( rf_n >= 1 )) && fire red_flag_open_long "${rf_n} red flag(s) have been open ${REDFLAG_DAYS} days or more (the oldest ${rf_days} days). Those patients are paused until the lead clears them."
fi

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
