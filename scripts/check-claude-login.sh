#!/usr/bin/env bash
# Detects whether the Claude CLI's login inside the openclaw-cli/gateway
# container has gone down, and notifies a Slack channel on transition.
#
# Intended to run periodically from the HOST (cron/launchd), not from inside
# the OpenClaw gateway itself: if the thing that died is Claude auth, an
# in-gateway agent task that itself depends on Claude to reason may not be
# able to run its own check. A host-side script has no such dependency.
#
# Only posts to Slack on a state TRANSITION (was ok -> now down, or down ->
# recovered), tracked via a small state file, so a 5-minute cron cadence
# doesn't spam the channel every tick while the outage is ongoing.
#
# Requires in .env: SLACK_BOT_TOKEN (xoxb-...), SLACK_ALERT_CHANNEL_ID
# (e.g. C0123ABCD — a channel ID, not a #name; the bot must be invited to it).
# Reuses the same token setup.sh's Slack step already wires into .env.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$SCRIPT_DIR"

STATE_FILE="${CLAUDE_LOGIN_STATE_FILE:-$SCRIPT_DIR/.openclaw-data/claude-login-state}"

log()  { printf '[%s] %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$1"; }
fail() { printf '[%s] ERROR: %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$1" >&2; exit 1; }

[[ -f .env ]] || fail ".env not found in $SCRIPT_DIR — run ./setup.sh first."
set -a
# shellcheck disable=SC1091
source .env
set +a

[[ -n "${SLACK_BOT_TOKEN:-}" ]] || fail "SLACK_BOT_TOKEN not set in .env."
[[ -n "${SLACK_ALERT_CHANNEL_ID:-}" ]] || fail "SLACK_ALERT_CHANNEL_ID not set in .env (a channel ID like C0123ABCD, not a #name)."

notify_slack() {
  local text="$1"
  curl -fsS -X POST 'https://slack.com/api/chat.postMessage' \
    -H "Authorization: Bearer ${SLACK_BOT_TOKEN}" \
    -H 'Content-Type: application/json; charset=utf-8' \
    --data "$(jq -n --arg channel "$SLACK_ALERT_CHANNEL_ID" --arg text "$text" \
      '{channel: $channel, text: $text}')" \
    | jq -e '.ok == true' >/dev/null \
    || log "WARNING: Slack API call did not confirm ok:true — check bot token/channel invite."
}

STATUS_JSON=$(docker compose run --rm --entrypoint sh openclaw-cli -lc \
  '/home/node/.local/bin/claude auth status' 2>/dev/null) || STATUS_JSON=""

if [[ "$STATUS_JSON" == *'"loggedIn": true'* ]]; then
  CURRENT_STATE="ok"
else
  CURRENT_STATE="down"
fi

PREV_STATE="unknown"
[[ -f "$STATE_FILE" ]] && PREV_STATE="$(cat "$STATE_FILE")"

log "Claude login state: $CURRENT_STATE (previous: $PREV_STATE)"

if [[ "$CURRENT_STATE" == "down" && "$PREV_STATE" != "down" ]]; then
  log "Transition to DOWN — notifying Slack"
  notify_slack ":rotating_light: Claude CLI login is DOWN on \`$(hostname)\` (project: \`${COMPOSE_PROJECT_NAME:-openclaw-deploy}\`).
\`\`\`
${STATUS_JSON:-<no response — auth status call itself failed>}
\`\`\`
Fix: \`docker compose run --rm -it --entrypoint sh openclaw-cli -lc '/home/node/.local/bin/claude auth login'\`"
elif [[ "$CURRENT_STATE" == "ok" && "$PREV_STATE" == "down" ]]; then
  log "Transition to RECOVERED — notifying Slack"
  notify_slack ":white_check_mark: Claude CLI login recovered on \`$(hostname)\` (project: \`${COMPOSE_PROJECT_NAME:-openclaw-deploy}\`)."
fi

mkdir -p "$(dirname "$STATE_FILE")"
printf '%s' "$CURRENT_STATE" > "$STATE_FILE"
