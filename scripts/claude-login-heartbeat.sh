#!/usr/bin/env bash
# Posts a once-daily "the login monitor is alive" message to Slack.
#
# Why this exists on top of check-claude-login.sh: that script is silent when
# healthy, which is correct for alerting but means its silence is
# indistinguishable from it being completely dead — cron disabled, disk full,
# docker removed, .env clobbered, the whole VPS off. Retrying failed deliveries
# fixes losing an alert we tried to send; it cannot tell you about an alert
# nobody ever attempted. A periodic positive signal makes liveness observable:
# if the heartbeat stops arriving, the monitor itself needs attention.
#
# Deliberately reports the last state the checker COMMITTED rather than probing
# auth again. It is a liveness signal for the monitoring chain, so it should
# stay cheap (no container spin-up) and should surface exactly what the checker
# believes — including a stale state file, which is itself the symptom worth
# seeing.
#
# Requires the same .env vars as check-claude-login.sh.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$SCRIPT_DIR"

STATE_FILE="${CLAUDE_LOGIN_STATE_FILE:-$SCRIPT_DIR/.openclaw-data/claude-login-state}"
CHECK_LOG="${CLAUDE_LOGIN_CHECK_LOG:-$SCRIPT_DIR/.openclaw-data/claude-login-check.log}"

log()  { printf '[%s] %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$1"; }
fail() { printf '[%s] ERROR: %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$1" >&2; exit 1; }

[[ -f .env ]] || fail ".env not found in $SCRIPT_DIR — run ./setup.sh first."
set -a
# shellcheck disable=SC1091
source .env
set +a

[[ -n "${SLACK_BOT_TOKEN:-}" ]] || fail "SLACK_BOT_TOKEN not set in .env."
[[ -n "${SLACK_ALERT_CHANNEL_ID:-}" ]] || fail "SLACK_ALERT_CHANNEL_ID not set in .env."

STATE="unknown (no state file yet)"
[[ -f "$STATE_FILE" ]] && STATE="$(cat "$STATE_FILE")"

# How long since the 5-minute checker last wrote anything? A heartbeat saying
# "ok" while the checker has been stuck for hours would be actively
# misleading, so surface the staleness instead of hiding it.
LAST_RUN="never"
STALE_NOTE=""
if [[ -f "$CHECK_LOG" ]]; then
  LOG_MTIME=$(date -u -r "$CHECK_LOG" +'%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || echo "unknown")
  LAST_RUN="$LOG_MTIME"
  NOW_EPOCH=$(date +%s)
  LOG_EPOCH=$(date -r "$CHECK_LOG" +%s 2>/dev/null || echo "$NOW_EPOCH")
  AGE_MIN=$(( (NOW_EPOCH - LOG_EPOCH) / 60 ))
  # The checker runs every 5 min; >20 min of silence means it is not running.
  if (( AGE_MIN > 20 )); then
    STALE_NOTE=" :warning: The 5-minute check has not logged for ${AGE_MIN} min — the checker itself may not be running (check cron)."
  fi
fi

TEXT=":heartbeat: Claude login monitor alive on \`$(hostname)\` (project: \`${COMPOSE_PROJECT_NAME:-openclaw-deploy}\`).
Last committed login state: \`${STATE}\` · last check logged: \`${LAST_RUN}\`.${STALE_NOTE}"

RESPONSE=$(curl -sS -X POST 'https://slack.com/api/chat.postMessage' \
  -H "Authorization: Bearer ${SLACK_BOT_TOKEN}" \
  -H 'Content-Type: application/json; charset=utf-8' \
  --data "$(jq -n --arg channel "$SLACK_ALERT_CHANNEL_ID" --arg text "$TEXT" \
    '{channel: $channel, text: $text}')" 2>&1) \
  || fail "Heartbeat HTTP call failed: ${RESPONSE}"

if [[ "$(printf '%s' "$RESPONSE" | jq -r '.ok // false' 2>/dev/null || echo false)" == "true" ]]; then
  log "Heartbeat posted (state=${STATE}, last check=${LAST_RUN})."
else
  fail "Heartbeat rejected by Slack — error=$(printf '%s' "$RESPONSE" | jq -r '.error // "unparseable"' 2>/dev/null || echo unparseable)"
fi
