#!/usr/bin/env bash
# Detects whether the agent has stopped answering on Slack, by posting a real
# message that mentions the bot and checking that a reply comes back.
#
# Why a synthetic round-trip and not a cheaper check: the outage this was
# written for (2026-08-22, ~16h on hunter-dev) left EVERY cheap signal green.
# The container was `Up (healthy)`, `[slack] socket mode connected` was in the
# log with no reconnect or error after it, both tokens passed auth.test, the
# bot was in the channel, event subscriptions were intact, and outbound
# chat.postMessage worked on the first try. Inbound events reached the agent
# and the model ran to completion — the turn simply produced no reply payload
# ("visible channel turn dispatched with no queued reply payloads") and nothing
# was ever sent back. The only observable difference between healthy and broken
# was that messages went unanswered, so the monitor has to actually ask.
#
# It also recovered on its own with no config change, which is why this runs
# hourly rather than daily: the fault is intermittent and self-healing, so a
# once-a-day probe could sample only the good windows and report all clear
# through a multi-hour outage.
#
# Runs from the HOST (cron), like check-claude-login.sh, and for the same
# reason: a probe that lives inside the thing it watches goes quiet exactly
# when the thing breaks. This one is stricter still — it does not touch docker
# at all, only the Slack Web API, so it stays valid even if the stack is down.
#
# TWO CHANNELS, deliberately:
#   SLACK_PROBE_CHANNEL_ID  where the ping/pong traffic goes. A dedicated
#                           channel nobody reads (~48 msgs/day at hourly).
#                           MUST NOT be the agent's working channel, or real
#                           output gets buried under probe chatter.
#   SLACK_ALERT_CHANNEL_ID  where alerts go. The same channel the Claude login
#                           monitor already posts to, so there is one place to
#                           watch and nothing new to remember.
# Silent while healthy: posts to the alert channel only on a state TRANSITION.
#
# THE PROBE IS POSTED BY A SEPARATE BOT, not the agent's own. Slack does not
# deliver app_mention when a bot mentions itself (a loop guard), so a probe sent
# with SLACK_BOT_TOKEN reaches the channel and is never routed to the agent —
# the monitor then reports an outage that isn't real. Observed live 2026-08-23:
# the probe timed out after 180s while a human message in the same channel got
# an immediate reply.
#
# So this needs a second, minimal Slack app ("prober") whose only job is
# posting. To Slack it is an ordinary third party, so its @mention is delivered
# normally. One prober app can serve every deployment on the host — it is not
# tied to any agent, and unlike a user token it is not tied to a person who can
# leave or revoke it.
#
# Requires in .env:
#   SLACK_BOT_TOKEN         the AGENT's token — used only to resolve the agent's
#                           identity (auth.test), never to post the probe
#   SLACK_PROBE_BOT_TOKEN   the PROBER app's xoxb- token — posts the probe and
#                           reads history. Scopes: chat:write + channels:history
#                           (groups:history for a private probe channel)
#   SLACK_ALERT_CHANNEL_ID  where alerts go
#   SLACK_PROBE_CHANNEL_ID  where probes go (both bots must be invited)
#
# Setting up the prober app (once per workspace, reused by every deployment):
#   1. api.slack.com/apps -> Create New App -> From scratch
#   2. OAuth & Permissions -> bot scopes: chat:write, channels:history
#   3. Install to Workspace, copy the xoxb- token
#   4. /invite it to each probe channel, alongside the agent's bot
#
# Usage:
#   check-slack-roundtrip.sh          # normal run (what cron invokes)
#   check-slack-roundtrip.sh --test   # run one probe, report verbosely, and
#                                     # exit WITHOUT touching the state file
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$SCRIPT_DIR"

STATE_FILE="${SLACK_ROUNDTRIP_STATE_FILE:-$SCRIPT_DIR/.openclaw-data/slack-roundtrip-state}"

# How long to wait for the agent to answer. Generous on purpose: a reply is a
# full Claude turn, and Hunter's own turns ran ~5s in the incident logs but a
# busy or resuming session is slower. Too tight here and the monitor invents
# outages that never happened, which is worse than missing one — a monitor that
# cries wolf gets muted, and then it protects nothing.
REPLY_TIMEOUT_SECS="${SLACK_ROUNDTRIP_TIMEOUT_SECS:-180}"
POLL_INTERVAL_SECS="${SLACK_ROUNDTRIP_POLL_SECS:-10}"

TEST_MODE=0
[[ "${1:-}" == "--test" ]] && TEST_MODE=1

log()  { printf '[%s] %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$1"; }
fail() { printf '[%s] ERROR: %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$1" >&2; exit 1; }

[[ -f .env ]] || fail ".env not found in $SCRIPT_DIR — run ./setup.sh first."
set -a
# shellcheck disable=SC1091
source .env
set +a

[[ -n "${SLACK_BOT_TOKEN:-}" ]] || fail "SLACK_BOT_TOKEN not set in .env."
[[ -n "${SLACK_ALERT_CHANNEL_ID:-}" ]] || fail "SLACK_ALERT_CHANNEL_ID not set in .env (a channel ID like C0123ABCD, or a user ID like U0123ABCD for a DM — not a #name or @handle)."
[[ -n "${SLACK_PROBE_CHANNEL_ID:-}" ]] || fail "SLACK_PROBE_CHANNEL_ID not set in .env — create a dedicated channel (e.g. #hunter-monitor), invite the bot, and put its ID here. Do NOT reuse the agent's working channel: this posts every hour."

[[ -n "${SLACK_PROBE_BOT_TOKEN:-}" ]] || fail "SLACK_PROBE_BOT_TOKEN not set in .env — the probe must be posted by a SEPARATE Slack app, because Slack does not deliver app_mention for a bot mentioning itself. See the header of this script for the one-time prober app setup."

# A prober token equal to the agent's token recreates the exact self-mention
# bug this design exists to avoid, and it fails in the worst way: the probe is
# never delivered, so the monitor reports a permanent outage that isn't real.
if [[ "$SLACK_PROBE_BOT_TOKEN" == "$SLACK_BOT_TOKEN" ]]; then
  fail "SLACK_PROBE_BOT_TOKEN must be a DIFFERENT Slack app's token than SLACK_BOT_TOKEN — Slack drops a bot's mention of itself, so the agent would never see the probe."
fi

if [[ "$SLACK_PROBE_CHANNEL_ID" == "$SLACK_ALERT_CHANNEL_ID" ]]; then
  fail "SLACK_PROBE_CHANNEL_ID must differ from SLACK_ALERT_CHANNEL_ID — hourly probe traffic would bury the alerts you actually need to read."
fi
if [[ -n "${SLACK_HUNTER_CHANNEL_ID:-}" && "$SLACK_PROBE_CHANNEL_ID" == "$SLACK_HUNTER_CHANNEL_ID" ]]; then
  fail "SLACK_PROBE_CHANNEL_ID must not be the agent's working channel (SLACK_HUNTER_CHANNEL_ID) — hourly pings would bury its real reports."
fi

# Identical in shape to check-claude-login.sh's notify_slack: returns 0 only on
# a confirmed ok:true, and names the specific Slack error because
# not_in_channel, missing_scope and invalid_auth need entirely different fixes.
notify_slack() {
  local text="$1" response ok err hint
  response=$(curl -sS -X POST 'https://slack.com/api/chat.postMessage' \
    -H "Authorization: Bearer ${SLACK_BOT_TOKEN}" \
    -H 'Content-Type: application/json; charset=utf-8' \
    --data "$(jq -n --arg channel "$SLACK_ALERT_CHANNEL_ID" --arg text "$text" \
      '{channel: $channel, text: $text}')" 2>&1) || {
    log "WARNING: Slack HTTP call failed (network/DNS/curl): ${response}"
    return 1
  }
  ok=$(printf '%s' "$response" | jq -r '.ok // false' 2>/dev/null || echo false)
  [[ "$ok" == "true" ]] && return 0
  err=$(printf '%s' "$response" | jq -r '.error // "unparseable response"' 2>/dev/null || echo 'unparseable response')
  case "$err" in
    not_in_channel)    hint="invite the bot to the alert channel: /invite @your-bot" ;;
    channel_not_found) hint="SLACK_ALERT_CHANNEL_ID is not an ID the bot can see — copy the channel ID from Slack (not a #name)" ;;
    missing_scope)     hint="token lacks a needed scope$(printf '%s' "$response" | jq -r 'if .needed then " (needed: \(.needed))" else "" end' 2>/dev/null); reinstall the Slack app with it" ;;
    invalid_auth|token_revoked|account_inactive) hint="SLACK_BOT_TOKEN is invalid or revoked — mint a fresh xoxb- token" ;;
    ratelimited)       hint="rate limited; the next tick will retry" ;;
    *)                 hint="see https://api.slack.com/methods/chat.postMessage#errors" ;;
  esac
  log "WARNING: Slack rejected the alert — error=${err} (${hint})"
  return 1
}

# Resolve the AGENT's identity: user_id to @mention it, bot_id to recognise its
# replies. Matching on bot_id is what makes the reply check exact — the previous
# version accepted any bot message in the window, so an unrelated message (or a
# human's exchange with the agent) read as a successful probe. A monitor that
# can report healthy while the agent is dead is worse than no monitor.
AUTH_JSON=$(curl -sS -H "Authorization: Bearer ${SLACK_BOT_TOKEN}" \
  'https://slack.com/api/auth.test' 2>&1) || AUTH_JSON=""
BOT_USER_ID=$(printf '%s' "$AUTH_JSON" | jq -r '.user_id // empty' 2>/dev/null || true)
AGENT_BOT_ID=$(printf '%s' "$AUTH_JSON" | jq -r '.bot_id // empty' 2>/dev/null || true)

# No bot id means we could not even talk to Slack. That is "unreachable", not
# "the agent is down" — the same three-state discipline check-claude-login.sh
# uses. Alerting here would page someone about the agent when the real problem
# is this host's network or a revoked token, and committing it would erase a
# down-transition we might still owe the channel.
if [[ -z "$BOT_USER_ID" || -z "$AGENT_BOT_ID" ]]; then
  log "Could not resolve the agent's identity via auth.test — cannot probe, so not alerting and not committing state."
  log "  response: ${AUTH_JSON:-<empty>}"
  exit 0
fi

# A nonce makes the reply unambiguous. Without it, a slow reply to the PREVIOUS
# hour's ping (or any other bot message in the channel) reads as success and
# the monitor reports healthy through a real outage.
NONCE="$(date -u +'%Y%m%dT%H%M%SZ')-$$"
PROBE_TEXT="<@${BOT_USER_ID}> healthcheck ${NONCE} — please reply with: ok ${NONCE}"

log "Posting probe to ${SLACK_PROBE_CHANNEL_ID} as the prober bot (nonce=${NONCE}, target=${AGENT_BOT_ID})"
POST_RESPONSE=$(curl -sS -X POST 'https://slack.com/api/chat.postMessage' \
  -H "Authorization: Bearer ${SLACK_PROBE_BOT_TOKEN}" \
  -H 'Content-Type: application/json; charset=utf-8' \
  --data "$(jq -n --arg channel "$SLACK_PROBE_CHANNEL_ID" --arg text "$PROBE_TEXT" \
    '{channel: $channel, text: $text}')" 2>&1) || POST_RESPONSE=""

POST_OK=$(printf '%s' "$POST_RESPONSE" | jq -r '.ok // false' 2>/dev/null || echo false)
PROBE_TS=$(printf '%s' "$POST_RESPONSE" | jq -r '.ts // empty' 2>/dev/null || true)

# Could not post the probe at all: again "unreachable", not agent-down. This is
# the outbound path, which the incident proved can be perfectly healthy while
# inbound is dead — so its failure says nothing about the agent.
if [[ "$POST_OK" != "true" || -z "$PROBE_TS" ]]; then
  POST_ERR=$(printf '%s' "$POST_RESPONSE" | jq -r '.error // "unparseable response"' 2>/dev/null || echo 'unparseable response')
  log "Could not post the probe (error=${POST_ERR}) — cannot tell whether the agent is answering, so not alerting and not committing state."
  case "$POST_ERR" in
    not_in_channel)    log "  hint: invite the bot to the probe channel: /invite @your-bot" ;;
    channel_not_found) log "  hint: SLACK_PROBE_CHANNEL_ID is not an ID the bot can see" ;;
    missing_scope)     log "  hint: the token needs chat:write on the probe channel" ;;
  esac
  exit 0
fi

# Poll for a reply. `oldest=$PROBE_TS` scopes the read to messages after our own
# ping, so channel history size never affects cost — this stays O(1) however
# long the channel has been accumulating.
#
# Accepts any message whose bot_id is the AGENT's, rather than requiring the
# nonce to be echoed back: what is being tested is whether the agent still
# delivers replies at all, and insisting on exact wording would turn a normal
# paraphrase into a false outage. But the author check is strict — matching on
# "any bot message" (the previous version) meant the prober's own post, another
# app's message, or a human's exchange with the agent all counted as success.
DEADLINE=$(( $(date +%s) + REPLY_TIMEOUT_SECS ))
REPLY_TEXT=""
while [[ -z "$REPLY_TEXT" ]] && (( $(date +%s) < DEADLINE )); do
  sleep "$POLL_INTERVAL_SECS"
  HISTORY=$(curl -sS -G 'https://slack.com/api/conversations.history' \
    -H "Authorization: Bearer ${SLACK_PROBE_BOT_TOKEN}" \
    --data-urlencode "channel=${SLACK_PROBE_CHANNEL_ID}" \
    --data-urlencode "oldest=${PROBE_TS}" \
    --data-urlencode 'inclusive=false' \
    --data-urlencode 'limit=50' 2>&1) || HISTORY=""
  HIST_OK=$(printf '%s' "$HISTORY" | jq -r '.ok // false' 2>/dev/null || echo false)
  if [[ "$HIST_OK" != "true" ]]; then
    HIST_ERR=$(printf '%s' "$HISTORY" | jq -r '.error // "unparseable"' 2>/dev/null || echo unparseable)
    log "  conversations.history failed (error=${HIST_ERR}) — retrying until the deadline."
    [[ "$HIST_ERR" == "missing_scope" ]] && log "  hint: the token needs channels:history (or groups:history for a private channel)"
    continue
  fi
  REPLY_TEXT=$(printf '%s' "$HISTORY" \
    | jq -r --arg botid "$AGENT_BOT_ID" \
        '[.messages[]? | select(.bot_id == $botid)] | last | .text // empty' 2>/dev/null || true)
  [[ -n "$REPLY_TEXT" ]] && break
  log "  no reply yet ($(( DEADLINE - $(date +%s) ))s left)"
done

if [[ -n "$REPLY_TEXT" ]]; then
  CURRENT_STATE="ok"
  log "Agent replied: ${REPLY_TEXT:0:200}"
else
  CURRENT_STATE="down"
  log "No reply within ${REPLY_TIMEOUT_SECS}s — agent is not answering Slack."
  # Two setup mistakes look exactly like a real outage from out here, so name
  # both on every DOWN rather than letting a misconfiguration be investigated
  # as an agent failure.
  log "  If this is the FIRST run, all three of these are required — check each:"
  log "    1. the probe channel is bound for inbound:"
  log "         config set channels.slack.channels.${SLACK_PROBE_CHANNEL_ID}.enabled true"
  log "    2. bot-authored messages are accepted there, AND the prober is"
  log "       allowlisted (allowBots alone is not enough — the sending bot must"
  log "       be in the room's users list):"
  log "         config set channels.slack.channels.${SLACK_PROBE_CHANNEL_ID}.allowBots true"
  log "         config set --json channels.slack.channels.${SLACK_PROBE_CHANNEL_ID}.users '[\"<prober U…>\"]'"
  log "    3. both bots are invited to the channel — the prober to post, the"
  log "       agent to receive the mention"
  log "  Then restart the gateway (a hot reload is not always enough): docker compose restart openclaw-gateway"
fi

if [[ "$TEST_MODE" -eq 1 ]]; then
  log "Test mode: state would be '${CURRENT_STATE}' (state file untouched)."
  [[ "$CURRENT_STATE" == "ok" ]] && exit 0
  fail "Test probe got no reply. Either the agent is genuinely down, or the probe channel/invite is wrong — check the log above."
fi

PREV_STATE="unknown"
[[ -f "$STATE_FILE" ]] && PREV_STATE="$(cat "$STATE_FILE")"

log "Slack round-trip state: $CURRENT_STATE (previous: $PREV_STATE)"

# Transition-only alerting, so an ongoing outage does not repost every hour.
NOTIFY_OK=1
if [[ "$CURRENT_STATE" == "down" && "$PREV_STATE" != "down" ]]; then
  log "Transition to DOWN — notifying Slack"
  notify_slack ":rotating_light: *${AGENT_LABEL:-Agent}* is not answering on Slack (\`$(hostname)\`, project \`${COMPOSE_PROJECT_NAME:-openclaw-deploy}\`).
An hourly probe in <#${SLACK_PROBE_CHANNEL_ID}> got no reply within ${REPLY_TIMEOUT_SECS}s.
Note the container can look perfectly healthy during this — check delivery, not liveness:
\`\`\`
docker logs --since 1h ${COMPOSE_PROJECT_NAME:-openclaw-deploy}-openclaw-gateway-1 2>&1 | grep -E 'no queued reply payloads|trigger='
\`\`\`
\`no queued reply payloads\` means events arrive and the reply is dropped after the model runs." || NOTIFY_OK=0
elif [[ "$CURRENT_STATE" == "ok" && "$PREV_STATE" == "down" ]]; then
  log "Transition to RECOVERED — notifying Slack"
  notify_slack ":white_check_mark: *${AGENT_LABEL:-Agent}* is answering on Slack again (\`$(hostname)\`, project \`${COMPOSE_PROJECT_NAME:-openclaw-deploy}\`)." || NOTIFY_OK=0
fi

# Same rule as the login monitor: never commit a transition whose alert did not
# land, or a single rejected API call silences the whole outage.
if [[ "$NOTIFY_OK" -eq 0 ]]; then
  log "Leaving previous state ('$PREV_STATE') uncommitted so the next run retries this notification."
  exit 1
fi

mkdir -p "$(dirname "$STATE_FILE")"
printf '%s' "$CURRENT_STATE" > "$STATE_FILE"
log "Committed state: $CURRENT_STATE"
