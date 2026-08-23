#!/usr/bin/env bash
# Automates the "First-time setup" flow documented in DEPLOYMENT.md.
# Safe to re-run: every step checks whether it's already done and skips if so.
#
# One step genuinely cannot be automated: Claude CLI login is an interactive
# browser OAuth flow. The script pauses there, prints the command to run in
# another terminal, and waits for you to press Enter once it's done.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

log()  { printf '\n\033[1;36m==>\033[0m %s\n' "$1"; }
fail() { printf '\033[1;31mERROR:\033[0m %s\n' "$1" >&2; exit 1; }

# Single source of truth for the deployment's default model. Written into
# openclaw.json (agents.defaults.model.primary) below. A plugged-in agent can
# still override per-entry in agents.manifest.json5.
DEFAULT_MODEL="anthropic/claude-sonnet-5"

# --- args ---------------------------------------------------------------
SYNC_AGENTS=0
PRUNE_ARGS=()
for arg in "$@"; do
  case "$arg" in
    --sync-agents) SYNC_AGENTS=1 ;;
    --prune) PRUNE_ARGS+=(--prune) ;;
    --agents|--with-agents)
      SYNC_AGENTS=1
      echo "NOTE: --agents is deprecated, use --sync-agents instead (it now syncs" >&2
      echo "      agents.manifest.json5, not a hardcoded echo-bot scaffold — the default" >&2
      echo "      manifest still points at the same echo-bot demo, so this keeps working," >&2
      echo "      but coordinator delegation now uses requester-aware native subagents." >&2
      echo "      See \"Single point of contact\" in DEPLOYMENT.md." >&2
      ;;
    -h|--help)
      printf 'Usage: ./setup.sh [--sync-agents [--prune]]\n\n  --sync-agents  After the base setup, sync the agents declared in\n                 agents.manifest.json5 into the running gateway, behind a\n                 coordinator (sessions_spawn + requester-bound completion).\n                 Idempotent. See spec/AGENTS-PLUGINS.md and "Single point of\n                 contact" in DEPLOYMENT.md.\n  --prune        With --sync-agents: confirm removal of agents.list entries\n                 that are neither the coordinator nor produced by the\n                 manifest (otherwise the sync aborts and lists them).\n  --agents       Deprecated alias for --sync-agents.\n'
      exit 0 ;;
    *) fail "Unknown argument: $arg (try --help)" ;;
  esac
done

command -v docker >/dev/null 2>&1 || fail "docker not found. Install Docker first."
docker compose version >/dev/null 2>&1 || fail "docker compose v2 not found."
command -v jq >/dev/null 2>&1 || fail "jq not found. Install it first (also required by --sync-agents)."

# --- 1. .env -----------------------------------------------------------
if [[ ! -f .env ]]; then
  log "Creating .env from .env.example"
  cp .env.example .env
else
  log ".env already exists, leaving its existing values alone"
fi

if ! grep -qE '^OPENCLAW_GATEWAY_TOKEN=.+' .env; then
  TOKEN=$(openssl rand -hex 32)
  if grep -q '^OPENCLAW_GATEWAY_TOKEN=' .env; then
    sed -i.bak "s|^OPENCLAW_GATEWAY_TOKEN=.*|OPENCLAW_GATEWAY_TOKEN=${TOKEN}|" .env && rm -f .env.bak
  else
    printf '\nOPENCLAW_GATEWAY_TOKEN=%s\n' "$TOKEN" >> .env
  fi
  log "Generated OPENCLAW_GATEWAY_TOKEN"
fi

# Uncomment every "# KEY=value" line from the "Docker deployment overrides"
# marker to end of file. That block is deliberately last in .env.example so the
# range never touches unrelated commented examples earlier in the file (e.g. the
# generic OPENCLAW_AUTH_PROFILE_SECRET_DIR placeholder under "Gateway auth +
# paths"), nor the "Multi-agent / advanced" block just above the marker —
# COMPOSE_PROJECT_NAME and OPENCLAW_HOME_VOLUME are meant to stay commented so
# each deployment keeps its auto-namespaced defaults.
START_LINE=$(grep -n "Docker deployment overrides (auto-configured" .env | head -1 | cut -d: -f1 || true)
if [[ -n "${START_LINE:-}" ]]; then
  log "Uncommenting deployment-override variables in .env"
  sed -i.bak "${START_LINE},\$ s/^# \([A-Z_][A-Z0-9_]*=\)/\1/" .env && rm -f .env.bak
fi

# Lock down .env to owner-only — it holds the gateway token. Done last, after
# the sed edits above: `sed -i` writes a fresh file and can reset the mode to
# the umask default, so chmod here guarantees the final state is 0600.
# Compose reads .env as the invoking user (the owner), so 0600 doesn't break it.
chmod 600 .env

# OPENCLAW_HOME_VOLUME is intentionally NOT required — it's an optional override.
# Left unset, the home volume auto-namespaces to <COMPOSE_PROJECT_NAME>_home.
for var in OPENCLAW_VERSION OPENCLAW_IMAGE OPENCLAW_CONFIG_DIR OPENCLAW_WORKSPACE_DIR \
           OPENCLAW_AUTH_PROFILE_SECRET_DIR \
           OPENCLAW_GATEWAY_BIND COMPOSE_FILE; do
  grep -qE "^${var}=.+" .env || fail "$var is not set in .env. Edit it manually (see .env.example), then re-run this script."
done

# --- 2. Get the image ----------------------------------------------------
# OPENCLAW_IMAGE is either a real published tag (pull it) or a locally-built
# one, e.g. this repo's own Dockerfile adding Python/Playwright for plugged-in
# agents (DEPLOYMENT.md "Python & OS-level agent dependencies") — nothing to
# pull for that case, so fall back to building it from the committed
# Dockerfile. This keeps the fast path for a stock deployment while making a
# local-image deployment reproducible on any machine, not just the one it was
# first built on.
log "Fetching the OpenClaw image"
# Resolve the image tag BEFORE pulling/building — the cross-project guard below
# has to run while the existing image is still intact.
#
# Not a `docker compose config | grep -m1` pipe: grep -m1 exits the instant it
# finds a match, closing its end of the pipe early; docker compose config then
# hits a broken-pipe write and can exit non-zero, which `pipefail` reports as
# the pipeline's exit status even though config generation actually succeeded.
# Capture the gateway service's own image (not just the first "image:" match,
# which depends on COMPOSE_FILE service ordering) via jq instead.
IMAGE_RESOLVED=$(docker compose config --format json 2>/dev/null \
  | jq -r '.services["openclaw-gateway"].image // empty')
[[ "$IMAGE_RESOLVED" != "openclaw:local" ]] || fail "OPENCLAW_IMAGE still resolves to openclaw:local — check .env."

# Refuse to build a tag that ANOTHER project's running containers are using.
#
# OPENCLAW_IMAGE is normally a local-only tag, so the pull below always fails
# and the fallback build runs on every single setup.sh invocation. That build
# moves the image ID even when every layer is CACHED (BuildKit re-exports a
# fresh attestation manifest each time). If a second deployment shares the tag,
# this rebuild retags the image out from under its RUNNING container — which
# Compose then recreates on that project's next command, killing live sessions
# in a deployment nobody was touching. Diagnosed live: deploying a second agent
# silently recreated the first agent's healthy gateway ~5 minutes later, via the
# login monitor's cron tick.
#
# Matching on the container's compose project label rather than a name prefix:
# the name prefix is a formatting convention, the label is what Compose itself
# uses to decide project membership.
THIS_PROJECT=$(docker compose config --format json 2>/dev/null | jq -r '.name // empty')
if [[ -n "$IMAGE_RESOLVED" && -n "$THIS_PROJECT" ]]; then
  FOREIGN=$(docker ps --filter "ancestor=${IMAGE_RESOLVED}" \
    --format '{{.Label "com.docker.compose.project"}}/{{.Names}}' 2>/dev/null \
    | grep -v "^${THIS_PROJECT}/" || true)
  if [[ -n "$FOREIGN" ]]; then
    fail "Image tag '${IMAGE_RESOLVED}' is already in use by containers from another Compose project:
$(printf '  %s\n' $FOREIGN)
Building it here would retag that image out from under those RUNNING containers,
and they would be recreated (dropping live sessions) on their next compose
command — even though this build changes nothing.

Fix: give this deployment its own image tag in .env, e.g.
  COMPOSE_PROJECT_NAME=${THIS_PROJECT}
  OPENCLAW_IMAGE=\${COMPOSE_PROJECT_NAME}-py:\${OPENCLAW_VERSION}
then re-run. (.env.example ships this namespaced default; a .env copied from
another deployment loses it.)"
  fi
fi

if ! docker compose pull openclaw-gateway; then
  log "Pull failed — falling back to building locally from the committed Dockerfile (expected if OPENCLAW_IMAGE is a local-only tag, not a published one)"
  docker compose build openclaw-gateway ||
    fail "Could not pull or build the OpenClaw image. Check OPENCLAW_IMAGE in .env, your network connection, and (if building) the Dockerfile."
fi

# --- 3. Data dirs, with the Linux uid-1000 permission fix -----------------
log "Creating data directories"
mkdir -p .openclaw-data/config .openclaw-data/workspace .openclaw-data/auth-secrets
if [[ "$(uname -s)" == "Linux" ]]; then
  # Skip the chown (and its sudo prompt) when ownership is already right —
  if [[ -n "$(find .openclaw-data ! \( -uid 1000 -gid 1000 \) -print -quit)" ]]; then
    log "Linux detected: chowning data dirs to uid 1000 (the container's node user)"
    if [[ "$(id -u)" -eq 0 ]]; then
      chown -R 1000:1000 .openclaw-data
    else
      sudo chown -R 1000:1000 .openclaw-data
    fi
  fi
fi

# --- 4. Base config (auth deferred) --------------------------------------
if [[ ! -f .openclaw-data/config/openclaw.json ]]; then
  log "Creating base OpenClaw config"
  docker compose run --rm --no-deps --entrypoint node openclaw-gateway \
    dist/index.js onboard --mode local --no-install-daemon \
    --non-interactive --accept-risk --auth-choice skip \
    --gateway-bind loopback --skip-channels --skip-skills --skip-hooks --skip-search --skip-health
else
  log "openclaw.json already exists, skipping base onboarding"
fi

log "Starting gateway"
docker compose up -d openclaw-gateway
sleep 5
docker compose ps

# --- 5. Claude CLI install -------------------------------------------------
log "Installing Claude Code CLI inside the container (persists in the openclaw_home volume)"
docker compose run --rm --entrypoint sh openclaw-cli -lc \
  'test -x /home/node/.local/bin/claude || curl -fsSL https://claude.ai/install.sh | bash'

# --- 6. Interactive login — cannot be scripted ----------------------------
claude_logged_in() {
  # Deliberately not a `docker compose run ... | grep -q ...` pipe: grep -q
  # exits the instant it finds a match, closing its end of the pipe early;
  # docker compose run then hits a broken-pipe write and itself exits
  # non-zero, which `pipefail` reports as the pipeline's exit status even
  # though the underlying command actually succeeded. Capture to a variable
  # first (a pipeless read to EOF) and pattern-match in pure bash instead.
  local status_json
  status_json=$(docker compose run --rm --entrypoint sh openclaw-cli -lc \
    '/home/node/.local/bin/claude auth status' 2>/dev/null)
  [[ "$status_json" == *'"loggedIn": true'* ]]
}

if claude_logged_in; then
  log "Claude CLI already authenticated, skipping login"
else
  log "Claude CLI needs interactive login (browser OAuth) — this cannot be scripted."
  echo
  echo "  Run this in another terminal now:"
  echo
  echo "    cd '$SCRIPT_DIR' && docker compose run --rm -it --entrypoint sh openclaw-cli -lc '/home/node/.local/bin/claude auth login'"
  echo
  read -r -p "Press Enter once login is complete... " _ \
    || fail "No interactive terminal to wait for login (stdin closed/EOF — this script's login step cannot run non-interactively). Complete the login command above, then re-run this script."
  claude_logged_in || fail "Claude CLI still not authenticated. Re-run this script after logging in."
fi

# --- 7. Wire up agent runtime + default model -----------------------------
log "Configuring claude-cli backend command"
docker compose run --rm openclaw-cli config set \
  agents.defaults.cliBackends.claude-cli.command /home/node/.local/bin/claude

log "Running onboard --auth-choice anthropic-cli"
docker compose run --rm --no-deps --entrypoint node openclaw-gateway \
  dist/index.js onboard --mode local --no-install-daemon \
  --non-interactive --accept-risk --auth-choice anthropic-cli \
  --gateway-bind loopback --skip-channels --skip-skills --skip-hooks --skip-search --skip-health

log "Setting default model to ${DEFAULT_MODEL}"
docker compose run --rm openclaw-cli config set \
  agents.defaults.model.primary "${DEFAULT_MODEL}"

# Pin the FULL claude-cli backend. Setting only `.command` leaves the backend
# without its `args`, so agents launch with no `--allowedTools mcp__openclaw__*`
# — meaning NO OpenClaw MCP tools are exposed to the CLI process. A lone agent
# still answers (it needs no tools), but a coordinator then has nothing to
# delegate with. These args mirror the known-good partner config.
log "Pinning full claude-cli backend args (command-only exposes no MCP tools)"
docker compose run -T --rm openclaw-cli config patch --stdin <<'JSON'
{
  "agents": { "defaults": { "cliBackends": { "claude-cli": {
    "command": "/home/node/.local/bin/claude",
    "args": ["-p","--output-format","stream-json","--include-partial-messages","--verbose","--setting-sources","user","--allowedTools","mcp__openclaw__*","--disallowedTools","ScheduleWakeup,CronCreate,Bash(run_in_background:true),Monitor"],
    "resumeArgs": ["-p","--output-format","stream-json","--include-partial-messages","--verbose","--setting-sources","user","--allowedTools","mcp__openclaw__*","--disallowedTools","ScheduleWakeup,CronCreate,Bash(run_in_background:true),Monitor","--resume","{sessionId}"]
  } } } }
}
JSON

log "Restarting gateway to apply config"
docker compose restart openclaw-gateway
sleep 5

# --- 8. Verify end to end --------------------------------------------------
# Resolve the actual default/first agent id rather than hardcoding "main": a
# re-run of this script against an already-synced deployment can find "main"
# genuinely absent from agents.list — direct mode (spec/AGENTS-PLUGINS.md §8.1)
# drops the coordinator entirely when exactly one specialist is enabled, so a
# single-agent deployment's agents.list[0] is that specialist, not "main".
# Falls back to "main" only when agents.list is still empty (the fresh-onboard
# case, before any --sync-agents has ever run).
log "Running end-to-end verification"
VERIFY_AGENT_ID=$(docker compose run --rm openclaw-cli config get 'agents.list[0].id' 2>/dev/null \
  | tr -d '"[:space:]') || true
if [[ -z "$VERIFY_AGENT_ID" || "$VERIFY_AGENT_ID" == "null" ]]; then
  VERIFY_AGENT_ID="main"
fi
RESULT=$(docker compose run --rm --entrypoint node openclaw-cli dist/index.js agent \
  --agent "$VERIFY_AGENT_ID" --message "Reply with exactly: SETUP_SCRIPT_OK" --json --timeout 60) || true

if [[ "$RESULT" == *'"winnerProvider": "claude-cli"'* && "$RESULT" == *'SETUP_SCRIPT_OK'* ]]; then
  log "SUCCESS — agent '$VERIFY_AGENT_ID' responded correctly via claude-cli."
else
  fail "Verification failed (agent '$VERIFY_AGENT_ID'). Full output:
$RESULT"
fi

# --- 9. Optional: wire up Slack if tokens are present in .env -------------
# .env.example ships SLACK_BOT_TOKEN/SLACK_APP_TOKEN commented out under
# "Optional channel env fallbacks" — nothing forwards them into the container
# or the gateway config on its own. If the user has uncommented and filled
# them in, wire Slack up here instead of leaving it as a manual DEPLOYMENT.md
# step.
#
# NOT using `channels add --channel slack --bot-token ... --app-token ...`:
# reproduced on a genuinely fresh instance (own compose project + volume, no
# prior Slack config) that it fails there with "Channel \"slack\" does not
# support non-interactive add" regardless of whether the plugin is installed.
# Two things are actually required and neither is done by that command:
#   1. The Slack plugin package must be installed (`plugins install`).
#   2. Even installed, the gateway logs (not any CLI command's stdout) show
#      the real blocker: "external plugin \"slack\" is installed without
#      explicit trust. Add plugins.entries.slack.enabled=true." — a plugin
#      trust flag distinct from channels.slack.enabled.
# Verified end-to-end on a clean instance: install the plugin, set the trust
# flag, then set channels.slack.{botToken,appToken,enabled,mode} via
# `config set` (docs/channels/slack.md's documented scriptable alternative;
# same non-interactive mechanism setup.sh already uses for
# cliBackends.claude-cli above). `--ref-source env --ref-id ...` stores a
# live reference to the container's env var rather than a plaintext copy in
# openclaw.json; both services' `env_file: .env` already forwards
# SLACK_BOT_TOKEN/SLACK_APP_TOKEN into the container, so no
# docker-compose.yml changes or extra `-e` flags are needed.
if grep -qE '^SLACK_BOT_TOKEN=.+' .env && grep -qE '^SLACK_APP_TOKEN=.+' .env; then
  SLACK_STATUS=$(docker compose run --rm openclaw-cli channels list 2>/dev/null | grep -i '^- Slack' || true)
  if [[ "$SLACK_STATUS" == *"configured"* && "$SLACK_STATUS" != *"not configured"* ]]; then
    log "Slack already configured, skipping (channels list: ${SLACK_STATUS})"
  else
    log "SLACK_BOT_TOKEN/SLACK_APP_TOKEN found in .env — wiring up Slack"
    docker compose run --rm openclaw-cli plugins install @openclaw/slack \
      || log "plugins install @openclaw/slack: non-zero exit (often already-installed on a re-run; continuing)"
    docker compose run --rm openclaw-cli config set plugins.entries.slack.enabled true \
      || fail "Slack config set (plugins.entries.slack.enabled) failed."
    docker compose run --rm openclaw-cli config set channels.slack.botToken \
      --ref-provider default --ref-source env --ref-id SLACK_BOT_TOKEN \
      || fail "Slack config set (botToken) failed."
    docker compose run --rm openclaw-cli config set channels.slack.appToken \
      --ref-provider default --ref-source env --ref-id SLACK_APP_TOKEN \
      || fail "Slack config set (appToken) failed."
    docker compose run --rm openclaw-cli config set channels.slack.enabled true \
      || fail "Slack config set (enabled) failed."
    docker compose run --rm openclaw-cli config set channels.slack.mode socket \
      || fail "Slack config set (mode) failed."
    # Per-channel inbound bindings. WITHOUT AN ENTRY HERE A CHANNEL IS SILENTLY
    # DEAD: the Slack plugin logs `Inbound app_mention ...` and then drops the
    # event — no dispatch, no agent turn, no error anywhere. DMs are unaffected
    # (they route via session.dmScope), which is what makes this so confusing to
    # diagnose: the bot answers you privately while ignoring every @mention in a
    # channel it is a full member of, with correct scopes and subscriptions.
    # Diagnosed live 2026-08-22 on hunter-dev (C0BSWB0A5TJ).
    #
    # The property is `enabled`. `allow` is rejected by the plugin's schema
    # ("must not have additional properties") — the error names the offending
    # key, so if a future plugin version renames it, that message tells you what
    # to use instead.
    #
    log "Slack configured. Restarting gateway to apply."
    docker compose restart openclaw-gateway
    sleep 5
    SLACK_STATUS=$(docker compose run --rm openclaw-cli channels list 2>/dev/null | grep -i '^- Slack' || true)
    [[ "$SLACK_STATUS" == *"configured"* && "$SLACK_STATUS" != *"not configured"* ]] \
      || fail "Slack setup completed but channels list still reports not configured: ${SLACK_STATUS}"
    log "Slack verified: ${SLACK_STATUS}"
  fi
else
  log "No SLACK_BOT_TOKEN/SLACK_APP_TOKEN in .env, skipping Slack setup (see 'Wire up Slack' in DEPLOYMENT.md)"
fi

# --- 9b. Per-channel inbound bindings -------------------------------------
# WITHOUT AN ENTRY HERE A CHANNEL IS SILENTLY DEAD: the Slack plugin logs
# `Inbound app_mention ...` and then drops the event — no dispatch, no agent
# turn, no error. DMs are unaffected (they route via session.dmScope), which is
# what makes this so confusing to diagnose: the bot answers you privately while
# ignoring every @mention in a channel it is a full member of, with correct
# scopes and subscriptions. Diagnosed live 2026-08-22 on hunter-dev
# (C0BSWB0A5TJ).
#
# The property is `enabled`. `allow` is rejected by the plugin's schema
# ("must not have additional properties") — the error names the offending key,
# so if a future plugin version renames it, that message tells you what to use.
#
# DELIBERATELY OUTSIDE the token block above. That block short-circuits with
# "Slack already configured, skipping" on every re-run of an existing
# deployment, so bindings nested inside it never execute for exactly the
# deployments that need to add a channel. Adding a channel must not require
# tearing down working Slack config.
#
# Idempotent: setting an already-set key is a no-op, so re-running is safe.
if grep -qE '^SLACK_BOT_TOKEN=.+' .env; then
  # Read from the FILE, not the environment — setup.sh never sources .env (only
  # the containers do, via env_file), so the variable is always empty here.
  INBOUND_IDS="$(sed -n 's/^SLACK_INBOUND_CHANNEL_IDS=//p' .env | tail -1 | tr -d '"'"'"'"' | tr -d '\r')"
  # Split explicitly with read -ra rather than relying on unquoted-expansion
  # word splitting, so the loop behaves the same under any shell.
  read -ra INBOUND_ARR <<< "$INBOUND_IDS"
  if [[ "${#INBOUND_ARR[@]}" -gt 0 ]]; then
    BOUND_ANY=0
    for ch in "${INBOUND_ARR[@]}"; do
      log "Enabling inbound Slack channel ${ch}"
      docker compose run --rm --no-deps openclaw-cli config set "channels.slack.channels.${ch}.enabled" true \
        || fail "Slack config set (channels.${ch}.enabled) failed — if the error says 'must not have additional properties', the plugin renamed this key; use the name in the error."
      BOUND_ANY=1
    done

    # allowBots ON THE PROBE CHANNEL ONLY.
    #
    # The Slack plugin drops bot-authored messages before the mention check, so
    # the round-trip probe (posted by the separate prober app) is received and
    # discarded: `Inbound app_mention …` with no `cli exec` after it. Enabling
    # allowBots for that one channel is what lets the probe reach the agent.
    #
    # SCOPED DELIBERATELY, NEVER GLOBAL. allowBots exists to prevent bot-to-bot
    # loops: two bots that each answer the other ping-pong until something
    # rate-limits. This agent runs with a `coding` tool profile (Bash/Read/
    # Write/Edit), so "accept messages from bots" means "let any bot in the room
    # trigger a tool-capable agent". Setting it globally would apply that to
    # every channel the agent is in, including its working channels. Confined to
    # the probe channel, the only other member is the prober app, which posts
    # one fixed healthcheck string an hour.
    #
    # It is also a prompt-injection surface — the probe text literally instructs
    # the agent ("please reply with: ok <nonce>") — which is a further reason to
    # keep it to a room whose membership you control.
    #
    # Guarded: refuses to enable it on a channel that is also an agent working
    # channel, which would quietly widen the blast radius.
    PROBE_ID="$(sed -n 's/^SLACK_PROBE_CHANNEL_ID=//p' .env | tail -1 | tr -d '"'"'"'"' | tr -d '\r')"
    if [[ -n "$PROBE_ID" ]]; then
      # Resolve the PROBER's own user id from its token, rather than asking the
      # operator to look it up: it is needed for the users allowlist below, and
      # auth.test is the authoritative source. Deriving it also keeps this
      # working unchanged across deployments that each have their own prober.
      PROBER_TOKEN="$(sed -n 's/^SLACK_PROBE_BOT_TOKEN=//p' .env | tail -1 | tr -d '"'"'"'"' | tr -d '\r')"
      PROBER_BOT_USER_ID=""
      if [[ -n "$PROBER_TOKEN" ]]; then
        PROBER_BOT_USER_ID="$(curl -sS -H "Authorization: Bearer ${PROBER_TOKEN}" \
          'https://slack.com/api/auth.test' 2>/dev/null \
          | jq -r '.user_id // empty' 2>/dev/null || true)"
      fi
      HUNTER_ID="$(sed -n 's/^SLACK_HUNTER_CHANNEL_ID=//p' .env | tail -1 | tr -d '"'"'"'"' | tr -d '\r')"
      if [[ -n "$HUNTER_ID" && "$PROBE_ID" == "$HUNTER_ID" ]]; then
        fail "SLACK_PROBE_CHANNEL_ID equals SLACK_HUNTER_CHANNEL_ID (${PROBE_ID}). Enabling allowBots there would let any bot in the agent's working channel trigger it. Use a dedicated probe channel."
      fi
      # Only meaningful if the probe channel is actually bound for inbound —
      # otherwise nothing is delivered there regardless of author.
      if [[ " ${INBOUND_ARR[*]} " == *" ${PROBE_ID} "* ]]; then
        log "Enabling allowBots on the probe channel ${PROBE_ID} (scoped: probe channel only, never global)"
        docker compose run --rm --no-deps openclaw-cli config set "channels.slack.channels.${PROBE_ID}.allowBots" true \
          || fail "Slack config set (channels.${PROBE_ID}.allowBots) failed — if the error says 'must not have additional properties', the plugin uses a different key for this; the error names the valid one. See https://docs.openclaw.ai/channels/slack"

        # allowBots ALONE IS NOT ENOUGH. Per docs.openclaw.ai/channels/slack it
        # is deliberately conservative for (private) channels: a bot-authored
        # room message is accepted only when the sending bot is in that room's
        # `users` allowlist, OR an explicit owner id from
        # channels.slack.allowFrom is currently a room member. Without one of
        # those the message is dropped even with allowBots true — observed live
        # 2026-08-23: allowBots hot-reloaded at 18:12:13, prober mention at
        # 18:13:20 still dropped, while a human mention 14s later dispatched in
        # 1s.
        #
        # The `users` allowlist is the better of the two: owner presence is
        # resolved through conversations.members, which needs channels:read for
        # public rooms and groups:read for private ones, and the docs are
        # explicit that a failed member lookup DROPS the bot message. The
        # allowlist needs no lookup at all, so it works even in a private
        # channel with no groups:read (verified live 2026-08-23) — and it names
        # exactly one bot instead of trusting whoever is in the room.
        if [[ -n "$PROBER_BOT_USER_ID" ]]; then
          log "Allowlisting the prober bot ${PROBER_BOT_USER_ID} in ${PROBE_ID} (required — allowBots alone drops bot messages)"
          docker compose run --rm --no-deps openclaw-cli config set --json "channels.slack.channels.${PROBE_ID}.users" "[\"${PROBER_BOT_USER_ID}\"]" \
            || fail "Slack config set (channels.${PROBE_ID}.users) failed. If --json is unsupported by this CLI version, set it by hand: config set channels.slack.channels.${PROBE_ID}.users '[\"${PROBER_BOT_USER_ID}\"]'"
        else
          log "WARNING: could not resolve the prober bot's user id from SLACK_PROBE_BOT_TOKEN — skipping the users allowlist."
          log "         allowBots alone will NOT accept the probe: the sending bot must be in the channel's users allowlist, or an owner from channels.slack.allowFrom must be a room member."
          log "         Fix by hand once you know the prober's U… id:"
          log "           docker compose run --rm --no-deps openclaw-cli config set --json channels.slack.channels.${PROBE_ID}.users '[\"U…\"]'"
        fi
      else
        log "WARNING: SLACK_PROBE_CHANNEL_ID (${PROBE_ID}) is not in SLACK_INBOUND_CHANNEL_IDS — not enabling allowBots, because nothing is delivered to an unbound channel anyway. Add it to SLACK_INBOUND_CHANNEL_IDS."
      fi
    fi
    # The gateway reads these at startup, so a restart is required for a newly
    # bound channel to actually receive anything. Skipped when the Slack block
    # above already restarted it.
    if [[ "$BOUND_ANY" -eq 1 ]]; then
      log "Restarting gateway so the channel bindings take effect"
      docker compose restart openclaw-gateway
      sleep 5
    fi
  else
    log "No SLACK_INBOUND_CHANNEL_IDS in .env — Slack DMs will work, but @mentions in channels will be SILENTLY IGNORED (see 'Channels must be bound explicitly' in DEPLOYMENT.md)"
  fi
fi

# --- 10. Claude login monitoring (on by default, no separate step) --------
# Installs a host crontab entry running scripts/check-claude-login.sh every 5
# minutes so a dead Claude CLI login gets caught without anyone remembering
# to wire this up separately.
#
# Keyed by SCRIPT_DIR so multiple deployments on the same host each get their
# own line; idempotent via grep -F before appending (re-running setup.sh
# never duplicates the entry).
#
# The log dir is created BEFORE the cron line is installed: cron's shell needs
# it to exist to open the >> redirect, and the check script only mkdir -p's it
# at the very end of a successful run. Without this a first-run failure is
# invisible everywhere except syslog.
mkdir -p "$SCRIPT_DIR/.openclaw-data"
CRON_CMD="cd '$SCRIPT_DIR' && ./scripts/check-claude-login.sh >> '$SCRIPT_DIR/.openclaw-data/claude-login-check.log' 2>&1"
CRON_LINE="*/5 * * * * $CRON_CMD"
if command -v crontab >/dev/null 2>&1; then
  if crontab -l 2>/dev/null | grep -qF "$CRON_CMD"; then
    log "Claude login monitor already in crontab, skipping"
  else
    log "Installing Claude login monitor in crontab (every 5 min, see scripts/check-claude-login.sh)"
    { crontab -l 2>/dev/null || true; echo "$CRON_LINE"; } | crontab -
  fi

  # Daily liveness heartbeat. Separate cron line from the 5-minute check so its
  # cadence is independent: the check must be frequent and silent-when-healthy,
  # the heartbeat must be rare and always-speaks. Without it, a monitor that
  # stopped running entirely looks exactly like a healthy one.
  HB_CMD="cd '$SCRIPT_DIR' && ./scripts/claude-login-heartbeat.sh >> '$SCRIPT_DIR/.openclaw-data/claude-login-check.log' 2>&1"
  HB_LINE="0 14 * * * $HB_CMD"
  if crontab -l 2>/dev/null | grep -qF "$HB_CMD"; then
    log "Claude login heartbeat already in crontab, skipping"
  else
    log "Installing daily Claude login heartbeat in crontab (14:00 host time)"
    { crontab -l 2>/dev/null || true; echo "$HB_LINE"; } | crontab -
  fi

  # Hourly Slack round-trip probe. Only installed when SLACK_PROBE_CHANNEL_ID
  # is set, because it needs a dedicated channel to ping in and there is no
  # safe default — pointing it at the agent's working channel would bury real
  # output under ~48 probe messages a day.
  #
  # Separate from the login monitor because it answers a different question. A
  # working Claude login says the agent can THINK; it says nothing about
  # whether anyone can REACH it. Observed 2026-08-22: ~16h of unanswered Slack
  # with a healthy container, a connected socket, valid tokens and working
  # outbound posting — every cheap signal green while the agent was
  # unreachable. The only way to detect that is to actually ask and wait for
  # an answer.
  #
  # Runs at :17 so it never lands on the same minute as an agent heartbeat at
  # :00/:30, which would make `skipWhenBusy` drop the probe and report a false
  # outage.
  # Grep the FILE, not this shell's environment: setup.sh never sources .env
  # (only the containers do, via env_file), so $SLACK_PROBE_CHANNEL_ID is
  # always empty here and a set variable would read as missing.
  # Both vars are required: the probe needs a channel AND a separate prober app
  # to post as (Slack drops a bot's mention of itself). Gating on the channel
  # alone would run a probe that cannot possibly get a reply.
  if grep -qE '^SLACK_PROBE_CHANNEL_ID=.+' .env && ! grep -qE '^SLACK_PROBE_BOT_TOKEN=.+' .env; then
    log "WARNING: SLACK_PROBE_CHANNEL_ID is set but SLACK_PROBE_BOT_TOKEN is not — skipping the Slack round-trip monitor."
    log "         The probe must be posted by a SEPARATE Slack app; Slack does not deliver app_mention for a bot mentioning itself."
    log "         See SLACK_PROBE_BOT_TOKEN in .env.example for the one-time prober app setup."
  elif grep -qE '^SLACK_PROBE_CHANNEL_ID=.+' .env; then
    RT_CMD="cd '$SCRIPT_DIR' && ./scripts/check-slack-roundtrip.sh >> '$SCRIPT_DIR/.openclaw-data/slack-roundtrip.log' 2>&1"
    RT_LINE="17 * * * * $RT_CMD"
    # VERIFY UNCONDITIONALLY, then install only if the cron entry is missing.
    #
    # Verification must NOT be nested in the "cron absent" branch: an existing
    # entry then skips the probe too, so a re-run silently proves nothing —
    # which is exactly what happens on the second and every later run, i.e. for
    # every deployment that already has the monitor. Re-running setup.sh should
    # always re-prove the monitor works.
    #
    # It also runs before the install because this probe's failure mode is an
    # hourly false-outage alert (the login monitor's --test merely posts a
    # message). Installing first and verifying after left a cron entry that
    # would page the operator at :17 about an unbound probe channel. Both
    # orderings were observed live.
    log "Verifying the Slack round-trip monitor (posts a probe and waits for a reply — this can take a minute)"
    if "$SCRIPT_DIR/scripts/check-slack-roundtrip.sh" --test; then
      log "Round-trip probe verified end-to-end."
      if crontab -l 2>/dev/null | grep -qF "$RT_CMD"; then
        log "Slack round-trip monitor already in crontab, leaving it in place"
      else
        log "Installing hourly Slack round-trip monitor in crontab"
        { crontab -l 2>/dev/null || true; echo "$RT_LINE"; } | crontab -
      fi
    else
      log "WARNING: the round-trip probe got no reply (error above)."
      if crontab -l 2>/dev/null | grep -qF "$RT_CMD"; then
        log "         A cron entry IS already installed and will alert hourly — that alert would be a false outage until this is fixed."
        log "         Remove it with: crontab -l | grep -v check-slack-roundtrip | crontab -"
      else
        log "         NOT installing the cron entry, so it cannot page you about a false outage."
      fi
      log "         Check: the probe channel is in SLACK_INBOUND_CHANNEL_IDS, and the PROBER bot is invited to it."
      log "         Re-verify by hand: ./scripts/check-slack-roundtrip.sh --test"
    fi
  else
    log "No SLACK_PROBE_CHANNEL_ID in .env, skipping the Slack round-trip monitor — nothing will notice if the agent stops answering (see 'Monitoring whether the agent still answers on Slack' in DEPLOYMENT.md)"
  fi

  # Prove the alert path works NOW rather than discovering months later that
  # every tick has been dying into a log nobody reads. A monitor that cannot
  # reach its channel is worse than no monitor: it looks installed and its
  # silence is indistinguishable from "all healthy". Non-fatal by design —
  # Slack config may legitimately come after setup.sh — but loud.
  #
  # Inspect the FILE, not this shell's environment: setup.sh never sources
  # .env (only the containers do, via env_file), so ${SLACK_ALERT_CHANNEL_ID}
  # is always empty here and would report a set variable as missing. Same
  # grep-the-file pattern as the required-vars check and the Slack step above.
  if ! grep -qE '^SLACK_ALERT_CHANNEL_ID=.+' .env; then
    log "WARNING: SLACK_ALERT_CHANNEL_ID is not set in .env — the login monitor is installed but CANNOT ALERT."
    log "         Set it (channel ID like C0123ABCD, and invite the bot), then verify with:"
    log "         ./scripts/check-claude-login.sh --test"
  else
    log "Verifying the Claude login monitor can actually post to Slack"
    if "$SCRIPT_DIR/scripts/check-claude-login.sh" --test; then
      log "Claude login monitor verified end-to-end."
    else
      log "WARNING: the login monitor could not post to Slack (error above). It is installed but WILL NOT ALERT until that is fixed."
      log "         Re-verify with: ./scripts/check-claude-login.sh --test"
    fi
  fi
else
  log "WARNING: crontab not found — skipping automatic Claude login monitor install. Wire scripts/check-claude-login.sh into your own scheduler."
fi

# --- 11. Optional: sync pluggable agents behind the coordinator -----------
if [[ "$SYNC_AGENTS" -eq 1 ]]; then
  log "Syncing agents (agents.manifest.json5)"
  if [[ "${#PRUNE_ARGS[@]}" -gt 0 ]]; then
    "$SCRIPT_DIR/scripts/sync-agents.sh" "${PRUNE_ARGS[@]}"
  else
    "$SCRIPT_DIR/scripts/sync-agents.sh"
  fi
fi

log "Done. Try: docker compose run --rm -it openclaw-cli chat"
