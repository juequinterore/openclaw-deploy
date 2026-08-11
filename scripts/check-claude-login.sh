#!/usr/bin/env bash
# Detects whether the Claude CLI's login inside the openclaw-cli/gateway
# container has gone down, and notifies a Slack channel on transition.
#
# Intended to run periodically from the HOST (cron/launchd), not from inside
# the OpenClaw gateway itself: if the thing that died is Claude auth, an
# in-gateway agent task that itself depends on Claude to reason may not be
# able to run its own check. A host-side script has no such dependency.
#
# Only posts to Slack on a state TRANSITION, tracked via a small state file,
# so a 5-minute cron cadence doesn't spam the channel while an outage is
# ongoing. Crucially the state file is committed ONLY once a required alert is
# confirmed delivered (Slack answered ok:true) — otherwise the transition is
# left uncommitted so the next tick retries it. Committing unconditionally
# would let a single rejected API call (bad token, uninvited bot, missing
# scope) swallow the alert permanently for that outage: state flips to "down",
# every later tick sees down->down, and no post is ever attempted again.
#
# Three states, not two: "unreachable" is distinct from "down". A stopped stack,
# a missing image, or docker absent from cron's PATH tells us nothing about
# Claude auth, so it must not masquerade as a login failure and page someone
# mid-deploy. Classification is driven by the loggedIn field in stdout, NOT by
# the exit code: `claude auth status` exits non-zero when logged out (the very
# thing we must alert on), and Compose writes routine progress lines to stderr,
# so neither signal can be trusted to mean "failed".
#
# Requires in .env: SLACK_BOT_TOKEN (xoxb-...), SLACK_ALERT_CHANNEL_ID —
# normally a channel ID (C0123ABCD) with the bot invited; a user ID (U...)
# also works for a DM if the token carries the im:write scope. Reuses the same
# token setup.sh's Slack step already wires into .env.
#
# Usage:
#   check-claude-login.sh           # normal run (what cron invokes)
#   check-claude-login.sh --test    # post a test message and exit; proves the
#                                   # token/channel/invite chain end-to-end
#                                   # without touching the real state file
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$SCRIPT_DIR"

STATE_FILE="${CLAUDE_LOGIN_STATE_FILE:-$SCRIPT_DIR/.openclaw-data/claude-login-state}"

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

# Returns 0 only when Slack confirms ok:true. Surfaces Slack's own error code
# rather than collapsing every failure into one generic warning: missing_scope,
# not_in_channel, channel_not_found and invalid_auth need completely different
# fixes, and the caller's retry decision depends on knowing which it hit.
notify_slack() {
  local text="$1" response ok
  response=$(curl -sS -X POST 'https://slack.com/api/chat.postMessage' \
    -H "Authorization: Bearer ${SLACK_BOT_TOKEN}" \
    -H 'Content-Type: application/json; charset=utf-8' \
    --data "$(jq -n --arg channel "$SLACK_ALERT_CHANNEL_ID" --arg text "$text" \
      '{channel: $channel, text: $text}')" 2>&1) || {
    log "WARNING: Slack HTTP call failed (network/DNS/curl): ${response}"
    return 1
  }

  ok=$(printf '%s' "$response" | jq -r '.ok // false' 2>/dev/null || echo false)
  if [[ "$ok" == "true" ]]; then
    return 0
  fi

  local err hint
  err=$(printf '%s' "$response" | jq -r '.error // "unparseable response"' 2>/dev/null || echo 'unparseable response')
  case "$err" in
    not_in_channel)   hint="invite the bot to the channel: /invite @your-bot" ;;
    channel_not_found) hint="SLACK_ALERT_CHANNEL_ID is not an ID the bot can see — copy the channel ID from Slack (not a #name)" ;;
    missing_scope)    hint="token lacks a needed scope$(printf '%s' "$response" | jq -r 'if .needed then " (needed: \(.needed))" else "" end' 2>/dev/null); reinstall the Slack app with it — DMs to a U... id need im:write" ;;
    invalid_auth|token_revoked|account_inactive) hint="SLACK_BOT_TOKEN is invalid or revoked — mint a fresh xoxb- token" ;;
    ratelimited)      hint="rate limited; the next tick will retry" ;;
    *)                hint="see https://api.slack.com/methods/chat.postMessage#errors" ;;
  esac
  log "WARNING: Slack rejected the message — error=${err} (${hint})"
  return 1
}

if [[ "$TEST_MODE" -eq 1 ]]; then
  log "Test mode: posting a test message to ${SLACK_ALERT_CHANNEL_ID}"
  if notify_slack ":test_tube: Claude login monitor test post from \`$(hostname)\` (project: \`${COMPOSE_PROJECT_NAME:-openclaw-deploy}\`). If you can read this, token, target id and invite are all good."; then
    log "Test message delivered — Slack alerting is working."
    exit 0
  fi
  fail "Test message NOT delivered. Fix the error above before relying on this monitor."
fi

# Distinguish "auth says logged out" from "we couldn't ask". Capture stderr so
# a docker failure is diagnosable in the log instead of silently discarded.
STDERR_FILE="$(mktemp "${TMPDIR:-/tmp}/claude-login-stderr.XXXXXX")"
trap 'rm -f "$STDERR_FILE"' EXIT

# --no-deps is load-bearing, not an optimization. Without it, `compose run`
# reconciles openclaw-cli's `depends_on: openclaw-gateway` — and if the image
# tag has moved since the gateway started, that reconcile RECREATES the running
# gateway. Observed live: a second deployment on the same host rebuilt the
# shared OPENCLAW_IMAGE tag (a fully-CACHED build still re-exports BuildKit's
# attestation manifest, so the image ID changes even when every layer is
# identical), and the very next 5-minute tick of this monitor tore down and
# recreated the OTHER deployment's healthy gateway mid-session.
#
# A read-only liveness probe must never mutate the stack it observes. This
# check only needs the CLI container's own filesystem to run `claude auth
# status` against the shared home volume; it does not need a running gateway.
# (setup.sh now also refuses to build a tag another project's containers are
# running, but this flag is the defense that holds even for a legitimate
# rebuild of this deployment's own image.)
STATUS_JSON=$(docker compose run --rm --no-deps --entrypoint sh openclaw-cli -lc \
  '/home/node/.local/bin/claude auth status' 2>"$STDERR_FILE") || true
DOCKER_ERR="$(cat "$STDERR_FILE" 2>/dev/null || true)"

# Classify on the PAYLOAD, never on the exit code. `claude auth status` exits
# non-zero when logged out — which is precisely the condition we must alert on —
# so treating any non-zero exit as "couldn't reach it" made the monitor go
# silent on a real logout. (Observed live: a deliberate logout logged
# "unreachable" and never alerted.) Compose also writes its routine
# "Container ... Created" progress to stderr, so a non-empty stderr is not
# evidence of failure either.
#
# "unreachable" is therefore reserved for the case where we got NO parseable
# answer at all: no loggedIn field in stdout. That covers a stopped stack,
# docker missing from cron's PATH, or an image that won't start — none of which
# say anything about auth.
LOGGED_IN=""
if [[ -n "$STATUS_JSON" ]]; then
  LOGGED_IN=$(printf '%s' "$STATUS_JSON" | jq -r '.loggedIn // empty' 2>/dev/null || true)
  # Fall back to substring matching if stdout carried extra noise around the
  # JSON and jq couldn't parse the whole thing.
  if [[ -z "$LOGGED_IN" ]]; then
    case "$STATUS_JSON" in
      *'"loggedIn": true'*|*'"loggedIn":true'*)   LOGGED_IN="true" ;;
      *'"loggedIn": false'*|*'"loggedIn":false'*) LOGGED_IN="false" ;;
    esac
  fi
fi

if [[ "$LOGGED_IN" == "true" ]]; then
  CURRENT_STATE="ok"
elif [[ "$LOGGED_IN" == "false" ]]; then
  CURRENT_STATE="down"
else
  CURRENT_STATE="unreachable"
fi

PREV_STATE="unknown"
[[ -f "$STATE_FILE" ]] && PREV_STATE="$(cat "$STATE_FILE")"

log "Claude login state: $CURRENT_STATE (previous: $PREV_STATE)"

# "unreachable" is never alerted on and never committed: it carries no
# information about auth, and committing it would erase the pending
# down-transition we may still owe the channel.
if [[ "$CURRENT_STATE" == "unreachable" ]]; then
  log "No parseable auth status (no loggedIn field) — cannot tell whether Claude is logged in, so not alerting and not committing state."
  log "  stdout: ${STATUS_JSON:-<empty>}"
  log "  stderr: ${DOCKER_ERR:-<empty>}"
  exit 0
fi

NOTIFY_OK=1
if [[ "$CURRENT_STATE" == "down" && "$PREV_STATE" != "down" ]]; then
  log "Transition to DOWN — notifying Slack"
  notify_slack ":rotating_light: Claude CLI login is DOWN on \`$(hostname)\` (project: \`${COMPOSE_PROJECT_NAME:-openclaw-deploy}\`).
\`\`\`
${STATUS_JSON:-<no response — auth status call itself failed>}
\`\`\`
Fix: \`docker compose run --rm -it --entrypoint sh openclaw-cli -lc '/home/node/.local/bin/claude auth login'\`" || NOTIFY_OK=0
elif [[ "$CURRENT_STATE" == "ok" && "$PREV_STATE" == "down" ]]; then
  log "Transition to RECOVERED — notifying Slack"
  notify_slack ":white_check_mark: Claude CLI login recovered on \`$(hostname)\` (project: \`${COMPOSE_PROJECT_NAME:-openclaw-deploy}\`)." || NOTIFY_OK=0
fi

if [[ "$NOTIFY_OK" -eq 0 ]]; then
  log "Leaving previous state ('$PREV_STATE') uncommitted so the next run retries this notification."
  exit 1
fi

mkdir -p "$(dirname "$STATE_FILE")"
printf '%s' "$CURRENT_STATE" > "$STATE_FILE"
