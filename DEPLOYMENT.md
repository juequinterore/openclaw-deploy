# OpenClaw Deployment

A minimal, standalone deployment repo for OpenClaw — contains only our
configuration, not a clone of the upstream source tree. This works because
the deployment runs the official pre-built image and never builds from
source, so nothing besides `docker-compose.yml` itself needs to come from
upstream.

This is a companion to `docs.openclaw.ai`, not a replacement — it only
covers decisions and config specific to this instance.

It also doubles as a **template**: one deployment runs one agent, and you copy
it once per agent — on the same VPS or on separate VPSs (see "Running multiple
agents on one host"). For a single agent that transparently routes to persistent
specialists behind one Slack channel, see "Single point of contact → persistent
specialists" — that's a config feature of a *single* deployment (try
`./setup.sh --sync-agents`), not multiple deployments.

## Repo structure

```
docker-compose.yml          # vendored from upstream, pinned via OPENCLAW_VERSION in .env
docker-compose.extra.yml    # our overrides: home volume, data-dir mounts, no ports
docker-compose.dashboard.yml # opt-in: re-publish the gateway port to host loopback for the Control UI
Dockerfile                  # optional: Python-enabled base image (see "Python & OS-level agent dependencies")
pyhook/sitecustomize.py     # per-agent Python import hook baked into that image
.env.example                # template — copy to .env and fill in
.gitignore                  # excludes .env, .openclaw-data/, and .agents-src/
setup.sh                    # automates "First-time setup" below; safe to re-run
agents.manifest.json5        # declares pluggable agents for `setup.sh --sync-agents`
scripts/sync-agents.sh       # implements --sync-agents (see spec/AGENTS-PLUGINS.md)
scripts/lib/manifest-compiler.js # its manifest/JSON5 logic, run inside the pinned image
scripts/lib/manifest-compiler.test.js # unit tests for the compiler's pure functions
scripts/test-compiler.sh     # runs the above inside the pinned image
examples/agents/echo-bot     # reference agent package + the manifest's offline demo
spec/AGENTS-PLUGINS.md            # pluggable-agents format contract
spec/AGENTS-DEPS-SPEC.md          # Python/OS-level agent dependency extraction (extends spec/AGENTS-PLUGINS.md §7)
DEPLOYMENT.md                # this file
```

No application source beyond the pieces above — by default `docker compose up
-d` needs only the compose files, because `OPENCLAW_IMAGE` is pinned and
already resolvable by tag, so Compose never touches the `build: .` fallback in
`docker-compose.yml`. `scripts/` and `examples/` are this deployment's own
tooling, not a copy of upstream OpenClaw source. The one optional exception is
`Dockerfile` — a thin, committed layer that adds Python on top of the stock
image, needed only if a plugged-in agent (via `agents.manifest.json5`) ships
Python dependencies; see "Python & OS-level agent dependencies" below. Skip it
entirely if every agent you run is npm-only (or has none).

## Summary of this setup

- Runs via **Docker Compose**, using the official pre-built image, pinned to
  a specific version via `OPENCLAW_VERSION` in `.env` (currently `2026.7.1`)
  rather than `:latest` — see "Updating the image version" below.
- Agent execution runs through the **Claude Code CLI** (`claude-cli` runtime),
  authenticated via OAuth login, not a raw Anthropic API key.
- Default model: **`anthropic/claude-sonnet-5`**.
- Gateway is **loopback-only** — no inbound network exposure. Intended
  interaction modes are (1) Slack (outbound Socket Mode connection) and
  (2) local terminal access via `docker compose run openclaw-cli chat`.
- All state is project-local (`./.openclaw-data/`) and gitignored, so the
  checkout is portable without leaking secrets into git.

## First-time setup (fresh clone, new machine)

**Recommended: run `./setup.sh`.** It automates every step below —
`.env` creation, token generation, the Linux uid-1000 permission fix, base
onboarding, Claude CLI install, and wiring up the `claude-cli` runtime — and
is safe to re-run (each step checks whether it's already done). The one
thing it can't automate is the Claude CLI login itself (browser OAuth): it
pauses, prints the exact command to run in another terminal, and waits for
you to press Enter once you're logged in.

```bash
git clone <this-repo-url> openclaw-deploy
cd openclaw-deploy
./setup.sh
```

It ends by running the same `executionTrace.winnerProvider == "claude-cli"`
verification described below, so a clean exit means the agent is actually
working, not just configured.

The manual steps it automates are documented below for transparency and for
debugging if a step fails partway — `setup.sh` should always be kept in
sync with this sequence; if you change one, change the other.

### Manual steps (what `setup.sh` does under the hood)

```bash
git clone <this-repo-url> openclaw-deploy
cd openclaw-deploy
cp .env.example .env
```

Then edit `.env`:
- Set `OPENCLAW_GATEWAY_TOKEN` (generate with `openssl rand -hex 32`).
- Uncomment and keep the `OPENCLAW_IMAGE`, `OPENCLAW_CONFIG_DIR`,
  `OPENCLAW_WORKSPACE_DIR`, `OPENCLAW_AUTH_PROFILE_SECRET_DIR`,
  `OPENCLAW_GATEWAY_BIND`, and `COMPOSE_FILE` lines as documented in
  `.env.example`. (Leave the "Multi-agent / advanced" block commented unless
  you're running several agents on one host.)

```bash
docker compose pull openclaw-gateway
```

**On Linux (e.g. a VPS), pre-create the data dirs with the right ownership**
before anything mounts them. The container runs as uid 1000 (`node`); if
Docker auto-creates these directories on first mount (which it will, if you
skip this), they end up owned by whatever user ran `docker compose` —
typically `root` on a fresh VPS — and the container gets
`EACCES: permission denied` trying to write into them. This isn't an issue
on macOS Docker Desktop (its file-sharing layer doesn't enforce the same
uid/gid model), which is why it may not show up until a real Linux host:
```bash
mkdir -p .openclaw-data/config .openclaw-data/workspace .openclaw-data/auth-secrets
sudo chown -R 1000:1000 .openclaw-data
```

Create the base config first — the gateway refuses to start (crash-loops)
until `openclaw.json` exists:
```bash
docker compose run --rm --no-deps --entrypoint node openclaw-gateway \
  dist/index.js onboard --mode local --no-install-daemon \
  --non-interactive --accept-risk --auth-choice skip \
  --gateway-bind loopback --skip-channels --skip-skills --skip-hooks --skip-search --skip-health

docker compose up -d openclaw-gateway
docker compose ps   # expect "healthy"
```

Then wire up the Claude CLI (no API key involved — this is an interactive
OAuth login, so it must be run by a human in a real terminal):
```bash
docker compose run --rm --entrypoint sh openclaw-cli -lc \
  'curl -fsSL https://claude.ai/install.sh | bash'
docker compose run --rm -it --entrypoint sh openclaw-cli -lc \
  '/home/node/.local/bin/claude auth login'
docker compose run --rm openclaw-cli config set \
  agents.defaults.cliBackends.claude-cli.command /home/node/.local/bin/claude
```

Then run onboarding to wire the agent runtime to the now-authenticated CLI:
```bash
docker compose run --rm --no-deps --entrypoint node openclaw-gateway \
  dist/index.js onboard --mode local --no-install-daemon \
  --non-interactive --accept-risk --auth-choice anthropic-cli \
  --gateway-bind loopback --skip-channels --skip-skills --skip-hooks --skip-search --skip-health
docker compose run --rm openclaw-cli config set agents.defaults.model.primary anthropic/claude-sonnet-5
```

Pin the **full** `claude-cli` backend `args`/`resumeArgs`. Setting only
`.command` above is not enough — without these launch flags the CLI process
runs with no `--allowedTools mcp__openclaw__*` allowlist, so no OpenClaw MCP
tools are exposed (a lone agent still answers, which masks the problem, but a
coordinator has nothing to relay with). `setup.sh` does this automatically:
```bash
docker compose run -T --rm openclaw-cli config patch --stdin <<'JSON'
{
  "agents": { "defaults": { "cliBackends": { "claude-cli": {
    "command": "/home/node/.local/bin/claude",
    "args": ["-p","--output-format","stream-json","--include-partial-messages","--verbose","--setting-sources","user","--allowedTools","mcp__openclaw__*","--disallowedTools","ScheduleWakeup,CronCreate,Bash(run_in_background:true),Monitor"],
    "resumeArgs": ["-p","--output-format","stream-json","--include-partial-messages","--verbose","--setting-sources","user","--allowedTools","mcp__openclaw__*","--disallowedTools","ScheduleWakeup,CronCreate,Bash(run_in_background:true),Monitor","--resume","{sessionId}"]
  } } } }
}
JSON
docker compose restart openclaw-gateway
```

Verify end-to-end:
```bash
docker compose run --rm --entrypoint node openclaw-cli dist/index.js agent \
  --agent main --message "ping" --json --timeout 60
```
Check `executionTrace.winnerProvider` in the output — it should read
`"claude-cli"`, confirming the agent is actually executing through the
Claude CLI.

## Running it day to day

`COMPOSE_FILE` is set in `.env`, so `docker compose` always picks up both
compose files automatically — no `-f` flags needed.

**Start:**
```bash
docker compose up -d openclaw-gateway
```

**Check status:**
```bash
docker compose ps
docker compose logs openclaw-gateway --tail 20
```
Look for `agent model: anthropic/claude-sonnet-5` and `ready` in the logs,
and `healthy` in `docker compose ps`.

**Restart (clean stop/recreate):**
```bash
docker compose down openclaw-gateway
docker compose up -d openclaw-gateway
```
A plain `docker compose restart openclaw-gateway` also works for picking up
config changes (most config is hot-reloaded anyway; restarting just
guarantees a fresh read).

**Stop:**
```bash
docker compose down
```
This does not delete `.openclaw-data/` or the home volume — your
config, sessions, and Claude CLI login all survive.

**Interactive terminal chat:**
```bash
docker compose run --rm -it openclaw-cli chat
```
Connects to the running gateway over the shared network namespace (no
published ports required). Default session key is `main`; use
`--session <name>` to start/resume a different one.

Note: a session's model is pinned at creation time and doesn't follow later
default-model changes — if you change `agents.defaults.model.primary`, use a
new `--session` name to actually get the new model, or delete the old
session's entry from
`.openclaw-data/config/agents/main/sessions/sessions.json`.

**Admin/config commands** generally look like:
```bash
docker compose run --rm openclaw-cli config get agents.defaults.model
docker compose run --rm openclaw-cli config set <path> <value>
docker compose run --rm openclaw-cli agents list
docker compose run --rm openclaw-cli sessions list
```

**Running an arbitrary shell command inside the container** (e.g. to invoke
the `claude` binary directly) requires overriding the entrypoint, since
`openclaw-cli`'s default entrypoint is the OpenClaw CLI itself:
```bash
docker compose run --rm --entrypoint sh openclaw-cli -lc '<command>'
```

## Configuration reference

### `.env`

```bash
OPENCLAW_VERSION=2026.7.1                            # single source of truth for the version
OPENCLAW_IMAGE=ghcr.io/openclaw/openclaw:${OPENCLAW_VERSION}   # pinned version, not :latest
OPENCLAW_CONFIG_DIR=./.openclaw-data/config
OPENCLAW_WORKSPACE_DIR=./.openclaw-data/workspace
OPENCLAW_AUTH_PROFILE_SECRET_DIR=./.openclaw-data/auth-secrets
OPENCLAW_GATEWAY_BIND=loopback                       # no inbound network exposure
OPENCLAW_GATEWAY_TOKEN=<generate with: openssl rand -hex 32>
COMPOSE_FILE=docker-compose.yml:docker-compose.extra.yml
```
These are the lines `setup.sh` auto-fills. A few more, in the "Multi-agent /
advanced" block, stay commented and are only needed for optional cases (see
that section in `.env.example`): `COMPOSE_PROJECT_NAME` (defaults to the
deploy directory name; namespaces containers and the `<project>_home`
volume) and `OPENCLAW_HOME_VOLUME` (override the home volume's exact name)
for running several agents on one host; `OPENCLAW_GATEWAY_PORT` (host-side
port for the gateway / Control UI, default `18789`) `OPENCLAW_BRIDGE_PORT` /
`OPENCLAW_MSTEAMS_PORT` (extra published ports, loopback-only by default) — set
any of these to remap the **host** port when the default is already taken on
the host (the gateway always binds `18789`/`18790`/`3978` inside the container,
so only the host side moves); `OPENCLAW_TZ` (container timezone) for
channels/logging that need them; and
the `OTEL_*` / `CLAUDE_WEB_*` block for OpenTelemetry export or web-session
auth, neither of which this deployment uses by default.

Provider API keys (`ANTHROPIC_API_KEY` etc., near the top of `.env.example`)
are left commented out on purpose — auth flows through the Claude CLI's own
OAuth session instead.

### `docker-compose.extra.yml`

Adds, on top of the vendored base compose file:
- `openclaw_home:/home/node` (named volume) on both services, so the Claude
  CLI install and its credentials survive container recreation. The real
  volume name is `<COMPOSE_PROJECT_NAME>_home` (project name defaults to the
  deploy directory), so each deployment gets its own home volume — two agents
  on one host never share a login. Set `OPENCLAW_HOME_VOLUME` to override with
  an exact name (e.g. to attach a volume restored from a backup).
- Bind mounts for config/workspace/auth-secrets, sourced from
  `OPENCLAW_CONFIG_DIR` / `OPENCLAW_WORKSPACE_DIR` /
  `OPENCLAW_AUTH_PROFILE_SECRET_DIR` in `.env`, defaulting to
  `./.openclaw-data/...` (project-local instead of `~/.openclaw`).
- `ports: !reset []` on `openclaw-gateway` — clears the base file's port
  publishing. With `gateway.bind: loopback`, the app only listens on the
  container's own network-namespace loopback, which a host port-publish
  can't reach anyway (Docker forwards to the container's non-loopback
  interface) — so publishing is both unreachable and unnecessary here.

### `docker-compose.dashboard.yml` (opt-in)

Not used by default. Re-publishes the gateway port that
`docker-compose.extra.yml` clears (`ports: !reset []`), bound to the **host
loopback only** (`127.0.0.1:${OPENCLAW_GATEWAY_PORT:-18789}` — the same host
port the base compose file uses), so the Control UI / dashboard is reachable
in a browser for local validation and never exposed off the machine. Requires
`OPENCLAW_GATEWAY_BIND=lan` and appending it to `COMPOSE_FILE`. See "Validating
the coordinator (dashboard vs. local TUI)" for the enable/revert steps. Never
bind the Control UI to `0.0.0.0` — it's an admin surface (chat, config, exec
approvals).

### `openclaw.json` (inside `.openclaw-data/config/`, not hand-edited directly)

Key settings, set via `openclaw config set` / `onboard`:
- `agents.defaults.model.primary`: `"anthropic/claude-sonnet-5"`
- `agents.defaults.models["anthropic/claude-sonnet-5"].agentRuntime.id`:
  `"claude-cli"` — this is what routes execution through the CLI instead of
  a direct API call.
- `agents.defaults.cliBackends.claude-cli.command`:
  `"/home/node/.local/bin/claude"`
- `agents.defaults.cliBackends.claude-cli.args` / `.resumeArgs`: the full launch
  flags, including `--allowedTools mcp__openclaw__*`. **Setting only `.command`
  is not enough** — without these args the CLI process is launched with no
  allowlist, so **no `mcp__openclaw__*` tools are exposed** and any agent that
  needs a tool (e.g. a coordinator calling `sessions_send`) has nothing to work
  with. A lone agent that only answers still works, which can mask the problem.
  `setup.sh` pins these automatically.
- `gateway.mode`: `"local"`, `gateway.bind`: `"loopback"`

To switch the default model:
```bash
docker compose run --rm openclaw-cli config set agents.defaults.model.primary anthropic/claude-opus-4-8
docker compose restart openclaw-gateway
```
(Then use a fresh `--session` name to actually see the new model in the TUI —
see the note above.)

## What to reconfigure on a different computer

A fresh `git clone` of this repo carries the compose files and `.env.example`
automatically, but a few things don't travel with git and need to be
regenerated or re-supplied on each machine:

1. **`.env`** — gitignored (never in git at all). Create it from
   `.env.example` and fill in the values above.
2. **`.openclaw-data/`** — gitignored. Either copy it from another machine if
   you want to carry over config/sessions/history, or omit it and run
   onboarding fresh (see "First-time setup" above).
3. **The home Docker volume** — a *named volume*, local to the Docker daemon it
   was created on. It does **not** transfer via `git clone` or a file copy.
   Its real name is `<COMPOSE_PROJECT_NAME>_home` (the project name defaults to
   the deploy directory), so resolve it once and reuse it below. Re-authenticate
   from scratch on the new machine (the "First-time setup" commands above), or
   migrate the volume's contents:
   ```bash
   # resolve the real volume name from the running config (works on both hosts)
   VOL=$(docker compose config --format json | \
     python3 -c 'import json,sys;print(json.load(sys.stdin)["volumes"]["openclaw_home"]["name"])')

   # on the old machine
   docker run --rm -v "$VOL":/v -v "$PWD":/backup alpine \
     tar czf /backup/openclaw_home.tgz -C /v .
   # copy openclaw_home.tgz to the new machine, then (from its deploy dir):
   VOL=$(docker compose config --format json | \
     python3 -c 'import json,sys;print(json.load(sys.stdin)["volumes"]["openclaw_home"]["name"])')
   docker volume create "$VOL"
   docker run --rm -v "$VOL":/v -v "$PWD":/backup alpine \
     tar xzf /backup/openclaw_home.tgz -C /v
   ```
   (If you set `OPENCLAW_HOME_VOLUME` to the same value in both `.env` files,
   the name is fixed and you can skip the `VOL=` lookup.)
4. **Docker + Compose v2** must be installed on the new machine.
5. If the new machine needs *inbound* access (e.g. laptop-to-remote-gateway,
   unlike the VPS setup below which needs none) — see "Direct Internet vs.
   Tailscale Tradeoffs" in `docs.openclaw.ai/gateway/security`; the
   recommended approach is Tailscale Serve over a LAN bind, not exposing the
   gateway directly.

## Updating the image version

`OPENCLAW_VERSION` in `.env` is the single source of truth for the version —
it drives the pulled `OPENCLAW_IMAGE` tag, the locally-built Dockerfile's
`FROM` base, and the built image tag, all at once. It's pinned to a specific
version rather than `:latest`, so upstream releases can't silently change
behavior underneath this deployment. Because `docker-compose.yml` here is a
vendored copy (not a live upstream checkout), bumping the version is a
deliberate step:

```bash
# 1. check current version
docker compose run --rm --entrypoint node openclaw-gateway dist/index.js --version

# 2. re-fetch docker-compose.yml at the matching git tag (note the "v" prefix
#    on git tags, which the Docker image tag omits) and diff it against ours
#    before adopting any changes — the upstream file may have changed
curl -o /tmp/docker-compose.yml.new \
  https://raw.githubusercontent.com/openclaw/openclaw/v<NEW_VERSION>/docker-compose.yml
diff docker-compose.yml /tmp/docker-compose.yml.new

# 3. bump OPENCLAW_VERSION in .env to the new version, then:
docker compose pull openclaw-gateway   # stock image
docker compose build                   # or, if using the local Python-enabled Dockerfile
docker compose up -d openclaw-gateway

# 4. verify
docker compose logs openclaw-gateway --tail 10
docker compose run --rm --entrypoint node openclaw-cli dist/index.js agent \
  --agent main --message "ping" --json --timeout 60
```

Available image tags: `main`, `latest`, dated/numbered releases (e.g.
`2026.7.1`), and beta tags, published to both `ghcr.io/openclaw/openclaw`
and `openclaw/openclaw` (Docker Hub). If you roll back, just set
`OPENCLAW_VERSION` back to the previous version and repeat steps 3–4 (and
re-fetch the matching `docker-compose.yml` if it had changed).

## Deploying to a VPS (Slack + local terminal only)

This is the topology actually deployed: **no inbound network access at all**.
Slack connects outbound via Socket Mode; terminal access happens over your
own SSH session into the VPS, using the same shared-network-namespace trick
as local terminal access.

### 1. Provision the VPS
```bash
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER   # log out/in after this
```

### 2. Firewall — SSH only
```bash
sudo ufw allow OpenSSH
sudo ufw enable
```
Since nothing is published, there's no `DOCKER-USER` iptables chain concern
(that issue only arises when Docker actually publishes a port to
`0.0.0.0`, which this setup never does).

### 3. Get the code onto the VPS
```bash
git clone <this-repo-url> ~/openclaw-deploy
cd ~/openclaw-deploy
```
Optionally `scp`/`rsync` an existing `.env` and `.openclaw-data/` from
another machine here if you want to carry over config/history instead of
starting fresh — `setup.sh` (next step) detects an existing `openclaw.json`
and skips re-onboarding.

### 4. Run the setup script
```bash
./setup.sh
```
Same script as local first-time setup — see "First-time setup" above for
what it does and why the login step still needs to be interactive. It
handles `.env` creation, the Linux uid-1000 permission fix, base config,
and Claude CLI install/wiring. **The manual steps it replaces are kept below
for reference** if you need to debug a partial failure.

<details>
<summary>Manual steps (expand if setup.sh fails partway)</summary>

```bash
cp .env.example .env
# edit .env: set OPENCLAW_GATEWAY_TOKEN, uncomment the deployment-override block
mkdir -p .openclaw-data/config .openclaw-data/workspace .openclaw-data/auth-secrets
sudo chown -R 1000:1000 .openclaw-data
docker compose pull openclaw-gateway
docker compose run --rm --no-deps --entrypoint node openclaw-gateway \
  dist/index.js onboard --mode local --no-install-daemon \
  --non-interactive --accept-risk --auth-choice skip \
  --gateway-bind loopback --skip-channels --skip-skills --skip-hooks --skip-search --skip-health
docker compose up -d openclaw-gateway
docker compose run --rm --entrypoint sh openclaw-cli -lc \
  'curl -fsSL https://claude.ai/install.sh | bash'
docker compose run --rm -it --entrypoint sh openclaw-cli -lc \
  '/home/node/.local/bin/claude auth login'
docker compose run --rm openclaw-cli config set \
  agents.defaults.cliBackends.claude-cli.command /home/node/.local/bin/claude
```
Then wire up the agent runtime the same way as "First-time setup" above — the
`onboard --auth-choice anthropic-cli` + model config commands **and** the
`config patch` that pins the full `claude-cli` `args`/`resumeArgs` (don't skip
that last step: `.command` alone leaves the backend with no
`mcp__openclaw__*` tools — see "First-time setup").
</details>

**If you'll run `./setup.sh --sync-agents` with private git-sourced agents**
(see "Single point of contact" below), the sync's `git fetch` runs as
whatever host user invokes `setup.sh` — it doesn't manage credentials, so set
up SSH agent forwarding, a deploy key, or a token-authenticated HTTPS remote
for that user *before* syncing, same as any other private-repo `git` access
on the VPS.

### 5. Wire up Slack
Requires a Slack app with **Socket Mode** enabled — a bot token (`xoxb-...`)
and an app-level token (`xapp-...`) from api.slack.com.

Easiest path: set `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN` in `.env` *before*
running `setup.sh` — it detects them and wires Slack up for you (idempotent;
skips if Slack is already configured). Otherwise, do it manually any time:
```bash
docker compose run --rm openclaw-cli plugins install @openclaw/slack
docker compose run --rm openclaw-cli config set plugins.entries.slack.enabled true
docker compose run --rm openclaw-cli config set channels.slack.botToken \
  --ref-provider default --ref-source env --ref-id SLACK_BOT_TOKEN
docker compose run --rm openclaw-cli config set channels.slack.appToken \
  --ref-provider default --ref-source env --ref-id SLACK_APP_TOKEN
docker compose run --rm openclaw-cli config set channels.slack.enabled true
docker compose run --rm openclaw-cli config set channels.slack.mode socket
docker compose restart openclaw-gateway
```
Not `channels add --channel slack --bot-token ... --app-token ...`: reproduced
on a genuinely fresh instance (own compose project + volume, no prior Slack
config) that it fails there with `Channel "slack" does not support
non-interactive add`, regardless of whether the plugin package is installed.
Two things are actually required and neither is done by that command: (1) the
Slack plugin package must be installed (`plugins install`), and (2) even
installed, the gateway logs — not any CLI command's stdout — show the real
blocker: `external plugin "slack" is installed without explicit trust. Add
plugins.entries.slack.enabled=true.` The sequence above (also what `setup.sh`
runs) is the one docs/channels/slack.md documents as the scriptable
alternative, and has the added benefit of referencing the container's env var
rather than copying the token into `openclaw.json` as plaintext.

### 6. Terminal access, going forward
```bash
ssh vps-user@vps-host
cd ~/openclaw-deploy && docker compose run --rm -it openclaw-cli chat
```

### Bot-authored messages need `allowBots` — enable it per channel, never globally

The Slack plugin drops bot-authored messages **before** the mention check, so
the round-trip probe (posted by the separate prober app) is received and
discarded — `Inbound app_mention …` appears in the log with no `cli exec` after
it, while a human's mention in the same channel gets an immediate reply. That
author asymmetry is the signature.

`setup.sh` enables it automatically, scoped to the probe channel:

```bash
docker compose run --rm --no-deps openclaw-cli \
  config set channels.slack.channels.<PROBE_ID>.allowBots true
```

**Never set this globally.** `allowBots` prevents bot-to-bot loops: two bots
that each answer the other ping-pong until something rate-limits. The agent runs
with a `coding` tool profile (Bash/Read/Write/Edit), so accepting bot messages
means letting any bot in the room trigger a tool-capable agent. Global scope
applies that to every channel the agent is in, including its working channels.
Confined to the probe channel, the only other member is the prober app posting
one fixed string an hour.

It is also a prompt-injection surface — the probe text instructs the agent
("please reply with: ok `<nonce>`") — so keep that channel's membership to the
agent and the prober, and nothing else.

`setup.sh` refuses to enable it when `SLACK_PROBE_CHANNEL_ID` equals
`SLACK_HUNTER_CHANNEL_ID`, and skips it when the probe channel is not in
`SLACK_INBOUND_CHANNEL_IDS` (nothing is delivered to an unbound channel anyway).

**`allowBots` alone is not enough.** Per
[the Slack channel docs](https://docs.openclaw.ai/channels/slack) it is
deliberately conservative in channels: a bot-authored room message is accepted
only when the sending bot is in that room's `users` allowlist, **or** an explicit
owner ID from `channels.slack.allowFrom` is currently a room member. Without one
of those, the message is dropped even with `allowBots: true` — observed live:
`allowBots` hot-reloaded at 18:12:13, the prober's mention at 18:13:20 was still
dropped, while a human mention 14 seconds later dispatched in one second.

`setup.sh` therefore also allowlists the prober, resolving its user ID from
`SLACK_PROBE_BOT_TOKEN` via `auth.test`:

```bash
docker compose run --rm --no-deps openclaw-cli \
  config set --json channels.slack.channels.<PROBE_ID>.users '["U…"]'
```

The allowlist is preferred over owner-presence because owner presence is checked
through `conversations.members`, which needs `channels:read` for public rooms and
`groups:read` for private ones — and per the docs a **failed member lookup drops
the bot message**. The allowlist needs no lookup, so it cannot fail that way, and
it names exactly one bot rather than trusting whoever is in the room.

### Private channels need `groups:read`, or mentions are dropped

`groups:read` is load-bearing for private channels, not just for metadata
lookups. The gateway resolves the channel (`conversations.info`) before routing
an inbound event, and in a private channel that call needs `groups:read`.
Without it the resolve fails and the mention is received but never dispatched:

```
[slack] channel resolve failed; using config entries. … missing_scope; needed: groups:read
[slack] Inbound app_mention slack:T…:channel:C0BSWB0A5TJ:user:U… -> bot:U… (channel, 100 chars)
```

…and then no `cli exec`, no reply, no error. The bot still answers in sessions
that were already resolved, so it looks alive while every new private-channel
mention disappears. Diagnosed live 2026-08-23.

Add `groups:read` to the **agent's** app under OAuth & Permissions, then
**Reinstall to Workspace** — which rotates the bot token, so update
`SLACK_BOT_TOKEN` in `.env` and recreate the gateway (a plain `restart` does not
re-read `.env`):

```bash
docker compose up -d --force-recreate openclaw-gateway
```

Public channels resolve with `channels:read` and are unaffected.

### Channels must be bound explicitly, or they're silently dead

A Slack channel the agent should answer in needs an entry under
`channels.slack.channels`. Without one the gateway **receives the event and
drops it** — the log shows

```
[slack] Inbound app_mention slack:T…:channel:C0BSWB0A5TJ:user:U… -> bot:U… (channel, 17 chars)
```

and then nothing: no `cli exec`, no agent turn, no error. DMs are unaffected
(they route via `session.dmScope`), so the bot answers you privately while
ignoring every `@mention` in a channel it has joined — with correct scopes,
correct event subscriptions, a connected socket and a healthy container.
Diagnosed live 2026-08-22 on hunter-dev after the bot went quiet in
`C0BSWB0A5TJ`; nothing in the logs names the missing binding.

Easiest path: list the channel IDs in `.env` **before** running `setup.sh`,
which wires each one up for you:
```bash
SLACK_INBOUND_CHANNEL_IDS="C0ATPASEZFZ C0BSWB0A5TJ"
```

Or bind one any time:
```bash
docker compose run --rm --no-deps openclaw-cli \
  config set channels.slack.channels.C0BSWB0A5TJ.enabled true
docker compose restart openclaw-gateway
```

The property is `enabled`. `allow` is rejected —
`must not have additional properties: "allow"` — and that error names the
offending key, so it also tells you the valid name if a future plugin version
renames it.

`--no-deps` is load-bearing on any `compose run`: without it Compose reconciles
`openclaw-cli`'s `depends_on` and can recreate a *different* deployment's
running gateway (see the comment in `scripts/check-claude-login.sh`).

**Verify** by mentioning the bot and watching for a `cli exec` line to follow
the `Inbound app_mention`:
```bash
docker logs --since 5m <project>-openclaw-gateway-1 2>&1 | grep -iE "app_mention|trigger="
```

### Security note for Slack

OpenClaw treats this as a single-operator agent by default. If multiple
people in the Slack workspace can DM or mention the bot, they share the same
delegated tool authority. Consider allowlisting/mention-gating
(`docs.openclaw.ai/gateway/security`) if that's not desired for your
workspace.

### Monitoring whether the agent still answers on Slack

A healthy container is **not** evidence that the agent is reachable. Observed
live (2026-08-22, hunter-dev, ~16h): the gateway was `Up (healthy)`,
`[slack] socket mode connected` sat in the log with no reconnect or error after
it, both tokens passed `auth.test`, the bot was in the channel, event
subscriptions were intact, and outbound `chat.postMessage` worked first try —
while every Slack message went unanswered. Inbound events *did* arrive and the
model *did* run; the turn just produced no reply payload
(`visible channel turn dispatched with no queued reply payloads`) and nothing
was sent back. It then recovered on its own with no config change.

Every cheap check was green for the whole outage, so the monitor asks the only
question that distinguishes healthy from broken: **does it reply?**

| Script | Cadence | Speaks when |
| --- | --- | --- |
| `scripts/check-slack-roundtrip.sh` | hourly | only on a state **transition** (ok→down, down→ok) |

Hourly, not daily, because the fault is intermittent and self-healing — a
once-a-day probe can sample only the good windows and report all clear straight
through a multi-hour outage.

**The probe is posted by a separate "prober" bot, not the agent's own.** Slack
does not deliver `app_mention` when a bot mentions itself — a loop guard — so a
self-posted probe lands in the channel and is never routed to the agent. The
monitor then reports an outage that isn't real (observed live 2026-08-23: the
probe timed out after 180s while a human message in the same channel got an
immediate reply). Create one prober app per workspace and reuse it across every
deployment; it isn't tied to any agent, and unlike a user token it isn't tied to
a person who can leave or revoke it:

1. api.slack.com/apps → **Create New App** → From scratch (e.g. "Deployment Prober")
2. **OAuth & Permissions** → bot scopes `chat:write` and `channels:history`
   (`groups:history` if the probe channel is private)
3. **Install to Workspace**, copy the `xoxb-` token into `SLACK_PROBE_BOT_TOKEN`
4. `/invite` it to each probe channel, **alongside the agent's own bot** — both
   must be members: the prober to post, the agent to receive the mention

The script refuses to run if `SLACK_PROBE_BOT_TOKEN` equals `SLACK_BOT_TOKEN`.

**Two channels, deliberately:**

- `SLACK_PROBE_CHANNEL_ID` — a dedicated channel (e.g. `#hunter-monitor`) where
  the hourly ping/pong lives. ~48 messages/day. Must not be the agent's working
  channel or the alert channel; the script refuses to start if it collides with
  either.
- `SLACK_ALERT_CHANNEL_ID` — where alerts land, the **same** channel the Claude
  login monitor already uses. One place to watch, and silence means healthy.

Like the login monitor it runs from the **host** — and touches no `docker` at
all, only the Slack Web API, so it stays valid even when the stack is down.
Needs `chat:write` and `channels:history` (`groups:history` for a private probe
channel); both are already in `slack/hunter.yaml`.

**Prove it works without waiting for an outage:**
```bash
./scripts/check-slack-roundtrip.sh --test   # one probe, verbose, state file untouched
```

**Install the cron entry** (not yet added by `setup.sh`):
```bash
(crontab -l 2>/dev/null; echo "17 * * * * cd $PWD && ./scripts/check-slack-roundtrip.sh >> .openclaw-data/slack-roundtrip.log 2>&1") | crontab -
```
Offset from the hour so it doesn't collide with the agent's own :00 heartbeat.

**When it fires**, the alert includes the triage command. Check delivery, not
liveness — `no queued reply payloads` means events arrived and the reply was
dropped after the model ran, which is a different problem from a dead socket.

Three states, like the login monitor: a probe that can't post, or can't reach
`auth.test`, is **unreachable** — logged, never alerted, never committed, since
it says nothing about whether the agent is answering.

### Monitoring the Claude CLI login

The Claude CLI login inside the container can expire or be revoked, and when it
does every agent silently stops being able to think. `setup.sh` installs two
host crontab entries for this (no separate step, on by default):

| Script | Cadence | Speaks when |
| --- | --- | --- |
| `scripts/check-claude-login.sh` | every 5 min | only on a state **transition** (ok→down, down→ok) |
| `scripts/claude-login-heartbeat.sh` | daily 14:00 | always — it's the liveness signal |

Both run from the **host**, not inside the gateway: if the thing that died is
Claude auth, an in-gateway agent that needs Claude to reason can't be trusted to
check on it.

Requires in `.env`: `SLACK_BOT_TOKEN` (already set if you wired up Slack above)
and `SLACK_ALERT_CHANNEL_ID` — a channel **ID** like `C0123ABCD` (Slack's "Copy
channel ID", not a `#name`), with the bot invited via `/invite @your-bot`. A user
ID (`U…`) also works for a DM, but only if the token carries the `im:write`
scope, and a bot DM is easy to miss for a once-per-outage alert — prefer a
channel.

**Prove it works without waiting for an outage:**
```bash
./scripts/check-claude-login.sh --test   # posts a test message; non-zero if it doesn't land
```
`setup.sh` runs this for you at install time and warns loudly if it fails, rather
than leaving a monitor whose silence is indistinguishable from health.

**Is it actually running?**
```bash
crontab -l | grep claude-login                      # both lines installed?
tail -20 .openclaw-data/claude-login-check.log      # newest entry within ~5 min?
grep -E 'ERROR|WARNING' .openclaw-data/claude-login-check.log | tail
cat .openclaw-data/claude-login-state               # ok | down
```
Note the crontab is **per-user** — check it as the user that ran `setup.sh`
(often `root`). Cron's `PATH` is minimal (roughly `/usr/bin:/bin`), so if
`docker`, `jq` or `curl` live elsewhere the log will show `command not found`
even though the same command works in your shell.

**How delivery failures are handled.** The state file is committed *only* after a
required alert is confirmed delivered (`ok:true` from Slack). If Slack rejects
it — bad token, uninvited bot, missing scope — the transition stays uncommitted
and the next tick retries, so the alert lands as soon as the config is fixed.
Slack's own error code is logged with a targeted hint. (This was a real bug: a
DOWN alert hit `missing_scope`, state was committed anyway, and every later tick
saw `down→down` and never tried again — the alert was lost for the whole outage.)

There's a third state, `unreachable`, for when the check gets **no parseable
answer at all** (no `loggedIn` field in stdout) — a stopped stack, a missing
image, `docker` absent from cron's `PATH`. It never alerts and never commits, so
your own deploys won't page you and won't erase a pending down-transition.

State is decided by the `loggedIn` field, deliberately **not** by the exit code:
`claude auth status` exits non-zero when logged out — exactly what must be
alerted on — and Compose writes routine `Container … Created` progress to
stderr, so neither is evidence of failure. An earlier version classified on the
exit code and went silent on a real logout.

**When the login is down**, the fix is:
```bash
docker compose run --rm -it --entrypoint sh openclaw-cli -lc \
  '/home/node/.local/bin/claude auth login'
```

## Running multiple agents on one host

One deployment runs one agent. To run several **independent** agents (e.g. each
connected to a different Slack workspace), stamp out one copy per agent — the
cleanest model, with fully isolated state, secrets, sessions, and upgrade
lifecycle. On *separate* VPSs there's nothing extra to do (separate Docker
daemons). On the *same* host, give each deployment a distinct identity so
containers and the home volume don't collide:

```bash
# One directory per agent — the directory name becomes COMPOSE_PROJECT_NAME,
# which namespaces containers and the `<project>_home` volume automatically.
git clone <this-repo-url> openclaw-support
git clone <this-repo-url> openclaw-sales
cd openclaw-support && ./setup.sh    # own .env, own gateway token, own volume
cd ../openclaw-sales  && ./setup.sh
```

- **Distinct directory names isolate containers and volumes** —
  `COMPOSE_PROJECT_NAME` defaults to the directory name, so `openclaw-support`
  and `openclaw-sales` get separate containers
  (`openclaw-support-openclaw-gateway-1`, …) and separate home volumes
  (`openclaw-support_home`, `openclaw-sales_home`).
- **But give each deployment its own `OPENCLAW_IMAGE` tag** — this is the one
  thing directory naming does *not* isolate, and the failure is silent. The
  Python/OS-dep image is built locally (there's no registry to pull it from), so
  every `setup.sh` run rebuilds it — and a rebuild moves the image ID *even when
  every layer is `CACHED`*, because BuildKit re-exports a fresh attestation
  manifest. If two deployments share a tag, whichever one builds retags the
  image out from under the other's **running** container, which Compose then
  recreates (dropping live sessions) on that project's next command — often
  minutes later, via the login monitor's cron tick, in a deployment nobody was
  touching.

  `.env.example` ships a namespaced default that prevents this:

  ```bash
  COMPOSE_PROJECT_NAME=openclaw-sales                        # set it explicitly
  OPENCLAW_IMAGE=${COMPOSE_PROJECT_NAME}-py:${OPENCLAW_VERSION}
  ```

  Set `COMPOSE_PROJECT_NAME` explicitly, not just implicitly by directory name:
  Compose's directory inference is internal and is **not** visible to `.env`
  interpolation, so an unset value makes the tag fall back to a shared literal.
  The trap is a `.env` **copied from another deployment**, which carries the
  first deployment's tag with it. `setup.sh` refuses to build a tag another
  project's running containers are using, so this fails loudly rather than
  silently — but fix the `.env` rather than relying on the guard.
- **Each agent is its own Slack app** — a separate bot + app token, added via
  `channels add` into that deployment's own config. There's no shared routing.
- **Data is already isolated** — each deployment's `./.openclaw-data/` and
  `.env` live in its own directory; nothing is shared between agents.
- **Ports never conflict** — loopback bind + `ports: !reset []` means no host
  ports are published, so any number of agents coexist.
- **Verify isolation** before relying on it. Run in each directory:

  ```bash
  docker compose config --format json | jq -r '.name, .services["openclaw-gateway"].image'
  ```

  Both lines must differ between deployments — the project name *and* the image
  tag. A shared tag is the one collision that survives distinct directories, and
  its symptom (a healthy container recreated by a deploy you ran elsewhere)
  looks nothing like an isolation bug. Cross-check what's actually running:

  ```bash
  docker ps --format '{{.Label "com.docker.compose.project"}}\t{{.Image}}\t{{.Names}}'
  ```

  If one image tag appears under two project labels, fix it before deploying
  again.

## Subagents: requester-aware background work

Native subagents are the coordinator's active delegation mechanism. A running
agent starts an isolated child with `sessions_spawn`; OpenClaw records the
requester's session and delivery origin, so completion can resume the parent
and be pushed back to the same Discord/Slack/etc. conversation. The generated
coordinator ends its dispatch turn with a brief acknowledgement and does not
wait — the completion event arrives on its own from the spawn. There is no
`sessions_yield` call and no runtime polling loop.

Enable it on the agent that will spawn. Note `sessions_spawn` requires the
`coding` or `full` tool profile — a `messaging`-profile agent has no spawn tool:

```bash
docker compose run -T --rm openclaw-cli config patch --stdin <<'JSON'
{ "agents": { "list": [ { "id": "main", "tools": { "profile": "full" },
  "subagents": { "delegationMode": "prefer", "allowAgents": ["*"],
                 "model": "anthropic/claude-haiku-4-5", "maxConcurrent": 8 } } ] } }
JSON
docker compose restart openclaw-gateway
```

Keep in mind:

- **Sizing.** Subagents are concurrent `claude` CLI processes inside the one
  container (up to `maxConcurrent`), each with its own context and token spend —
  a subagent-heavy deployment wants a larger VPS; a cheaper child `model` helps.
- **Optional sandboxing.** For sandboxed children (`sandbox: require`), uncomment
  the `/var/run/docker.sock` mount and `group_add`/`DOCKER_GID` block in
  `docker-compose.yml`. Not needed for the default (logical session isolation).
- **Session semantics.** Each run has a fresh child transcript, but uses the
  target agent's configured workspace, persona, skills, model, and persistent
  workspace memory files.
- **Thread caveat.** This deployment uses one-shot `mode:"run"` jobs. Persistent
  thread-bound subagent sessions have separate channel support requirements and
  are not part of the coordinator flow here.

## Single point of contact → requester-bound specialist jobs

Goal: one Discord/Slack channel where the user talks to a single "front desk"
agent that routes each request to the right specialist and posts the completed
result automatically. This is a **single deployment** of this template: every
agent runs in one gateway, shares one Claude CLI login, and adds no
infrastructure.

**The mechanism:** `main` starts the selected configured agent through
`sessions_spawn` and ends the turn with a one-sentence acknowledgement — it
never blocks or yields. The spawn registers the requester origin, so the child
completion event wakes `main` on a later turn; `main` then relays the completed
result to that origin with the channel-agnostic `message` tool and ends with
`NO_REPLY`.

> **Critical:** `main` needs capabilities from two profiles: `sessions_spawn`
> is a coding tool while `message` is a messaging tool. The sync uses
> `profile:"full"` and then narrows it with an explicit allowlist —
> `sessions_list`, `sessions_history`, `sessions_spawn`, `message`, plus
> `sessions_send` **only** when at least one enabled specialist uses
> `dispatch:"send"` (the default manifest's `echo-bot` does, so its allowlist
> has five tools; a spawn-only deployment has four). It also generates
> `subagents.allowAgents` from the enabled manifest ids. `sessions_yield` is
> deliberately excluded — on sonnet-5 the model treated it as "wait silently"
> and suppressed the acknowledgement with `NO_REPLY`.

### Quickest path: `./setup.sh --sync-agents`

Agents are **declared in `agents.manifest.json5`** (committed at the repo
root) and wired in by re-running setup with the flag:

```bash
./setup.sh --sync-agents
```

This is the **pluggable agents** mechanism — full contract in
`spec/AGENTS-PLUGINS.md`. In short: each manifest entry points at an agent
*package* (a git repo pinned to a ref, or a local path for the dev loop),
`--sync-agents` fetches it, materializes its `workspace/` into this
deployment, and **regenerates the entire `agents.list`** (plus the enabling
keys below) from the manifest in one atomic, validated `config patch`. The
manifest is the single source of truth: hand-added agents.list entries that
the sync doesn't recognize make it abort (see "Foreign agents" below), and
removing a manifest entry and re-syncing drops it cleanly, no residue.

The default manifest has one entry — the reference/demo package at
`examples/agents/echo-bot`, a local path so a fresh clone works offline:

```json5
// agents.manifest.json5
{
  agents: [
    { source: "examples/agents/echo-bot", ref: null },
  ],
}
```

`--sync-agents` is idempotent (re-running with an unchanged manifest is a
no-op patch) but **not silent**: it restarts the gateway to apply the new
tool policy, which **interrupts any live sessions** — run it during a quiet
window on a box serving real Slack traffic. The restart is skipped (not
forced) if a specialist process has been running for more than 90 seconds,
since a restart would silently kill it mid-run with no completion event ever
firing; the sync aborts in that case rather than interrupting it. Override
with `OPENCLAW_SYNC_FORCE_RESTART=1` to restart anyway.

Confirm the full lifecycle on a real messaging channel with a **fresh
conversation** (`/new` on Discord, then send an echo request). Existing
sessions retain the tool policy/persona they were created with. The sync also
runs a headless event-level smoke check, but a detached CLI process is not a
substitute for provider delivery.

### What gets configured (and why)

`--sync-agents` assembles this via `config patch --replace-path agents.list`
(dry-run validated first), using the container's mounted paths — shown here
for the default manifest (one specialist, `echo-bot`):

```json5
{
  agents: {
    list: [
      { id: "main", default: true,           // front door: unrouted messages land here
        tools: {
          profile: "full",
          // sessions_send is added ONLY when a dispatch:"send" specialist
          // exists (echo-bot is one in the default manifest); a spawn-only
          // deployment drops it. sessions_yield is never granted.
          allow: ["sessions_list", "sessions_history", "sessions_spawn",
                  "sessions_send", "message"]
        },
        subagents: {
          delegationMode: "prefer",
          allowAgents: ["echo-bot"]
        },
        workspace: "/home/node/.openclaw/workspace" },
      { id: "echo-bot",                        // configured specialist agent
        workspace: "/home/node/.openclaw/agents/echo-bot/workspace",
        agentDir: "/home/node/.openclaw/agents/echo-bot/agent",  // runtime state, outside the workspace
        name: "🔁 Echo Bot", identity: { emoji: "🔁" },
        tools: { profile: "messaging" } }      // specialists that touch files/exec use "coding"
    ],
    defaults: {
      skipBootstrap: true,                     // pre-seeded agents ship their own persona
      subagents: { runTimeoutSeconds: 180 }    // largest specialist timeoutMs
    }
  },
  tools: {
    sessions:     { visibility: "all" },       // let main see/target other agents' sessions
    agentToAgent: { enabled: true, allow: ["main", "echo-bot"] } // BOTH caller and callee ids — explicit, not "*"
  },
  session: { agentToAgent: { maxPingPongTurns: 0 } } // reply-back turns (0-20; 0 = single exchange)
}
```

The sync-owned enabling keys, verified against `openclaw config schema`:

- **`agents.list[main].tools` spans spawn + message and is then narrowed** —
  `profile:"full"` passes the profile filter for both coding (`sessions_spawn`)
  and messaging (`message`) capabilities; the allowlist leaves only the
  coordinator tools. `sessions_send` is appended only when a `dispatch:"send"`
  specialist is enabled. `sessions_yield` is deliberately excluded — on sonnet-5
  it lured the model into ending the dispatch turn with `NO_REPLY`, suppressing
  the acknowledgement.
- **`agents.list[main].subagents.allowAgents`** — explicit enabled specialist
  ids, never `"*"`.
- **`agents.defaults.subagents.runTimeoutSeconds`** — largest enabled
  specialist `timeoutMs`, rounded up because native spawn has no per-call
  timeout.
- **`tools.sessions.visibility: "all"`** — scope for user-requested
  `sessions_list/history`
  (`self` < `tree` (default) < `agent` < `all`). `all` lets the coordinator
  inspect the child session key returned by a prior spawn when the user asks.
- **`tools.agentToAgent` / `session.agentToAgent`** remain explicit for
  backward-compatible manual inter-session use, but are not the active
  requester-delivery path.
- **`session.agentToAgent.maxPingPongTurns`** — after the specialist replies, how
  many reply-back turns the two agents may alternate (0–20). `0` (the manifest's
  default) = one exchange, no follow-up loop; set `coordinator.maxPingPongTurns`
  in the manifest to raise it.
- **`agents.defaults.skipBootstrap: true`** — pre-seeded agents ship their
  persona already, so the interactive first-run bootstrap ritual is skipped.
- **`agents.defaults.cliBackends.claude-cli.reliability.watchdog.resume.noOutputTimeoutMs`**
  — pinned to `180000` (180s) on every sync, raised from the runtime default
  to tolerate slower specialist turns without the watchdog killing a resume.
- **`agents.list[main].name` / `.identity`** — from `coordinator.name` /
  `coordinator.identity` in the manifest. `identity.name` drives the coordinator's
  Slack/Discord `@mention` pattern; `identity.emoji` drives its ack-reaction.
  Omitting `coordinator.identity` derives both from a leading emoji in
  `coordinator.name` (e.g. `"🧭 Front Desk"` → mention `@Front Desk`, ack `🧭`).
- **`$WORKSPACE_DIR/SOUL.md` and `/IDENTITY.md`** — regenerated alongside
  `AGENTS.md` from `coordinator.soul`/`coordinator.identity` (a built-in
  default router soul when `coordinator.soul` is omitted). See
  `spec/AGENTS-PLUGINS.md` §8 for the exact rendering rules.

Routing is **prompt-driven**: the coordinator's `AGENTS.md` is **generated**
from the manifest (routing table row per agent, from its `role`/`routeHint`) —
see `spec/AGENTS-PLUGINS.md` §8. It's overwritten on every sync; to change routing,
edit the manifest and re-sync, don't hand-edit the file.

**Foreign agents:** if `agents.list` currently contains an entry that's
neither the coordinator nor produced by the manifest (a hand-added agent, or
one whose id you dropped from the manifest but whose workspace doesn't match
the sync-owned path convention), the sync **aborts** and lists it. Either add
it to the manifest, or confirm its removal with `./setup.sh --sync-agents
--prune`.

**Migrating from the old `--agents` scaffold:** `--agents` is now a
deprecated alias for `--sync-agents` against the default manifest. Since the
default manifest's only entry is the same `echo-bot` demo (now sourced from
`examples/agents/echo-bot` instead of hardcoded), migration is automatic and
in-place. The active coordinator path changes from a shared
`agent:<id>:main` `sessions_send` exchange to an isolated requester-aware
subagent job. `tools.agentToAgent.allow` also tightens from `["*"]` to explicit
ids, and `session.agentToAgent.maxPingPongTurns` changes from `2` to `0`. The
coordinator's hand-editable `AGENTS.md` becomes fully sync-owned (overwritten
on every sync going forward).

**Migrating to coordinator identity + soul (this release):** existing
deployments gain `name` + `identity` on `agents.list[0]`, and get
`SOUL.md`/`IDENTITY.md` written into `main`'s workspace for the first time.
Consequences to expect on the next sync:

- **`mentionPatterns` appear where there were none.** In a `requireMention`
  Slack room the coordinator now answers to `@Front Desk` (or whatever
  `coordinator.identity.name` resolves to) — this is the intended fix, but it
  is a live behavior change worth announcing to users of that room.
- **`ackReaction` starts firing** (🧭 by default) on inbound messages the
  coordinator sees.
- **Any hand-edits to `main`'s `SOUL.md`/`IDENTITY.md` are overwritten.** Since
  those files were previously untracked stock scaffold (`SOUL.md` still saying
  "You're not a chatbot... Have opinions", `IDENTITY.md` full of unfilled
  placeholders), the sync backs up an existing `SOUL.md` to
  `SOUL.md.pre-sync.bak` on its first overwrite **only if** it doesn't already
  carry the sync's own `GENERATED` banner (i.e. only if it looks hand-edited).

**Migrating to direct mode (this release) — read before your next sync if you
run exactly one enabled agent:** `coordinator.mode` defaults to `"auto"`,
which drops the coordinator entirely when exactly one agent is enabled — that
agent starts talking to users directly. If your manifest currently has one
enabled agent, **your next `./setup.sh --sync-agents` will flip you into
direct mode** with no further action needed. Before that happens:

- If the agent has a manifest `taskHint` (commonly a write-safety gate),
  confirm the same rule is independently enforced in that agent's own
  `workspace/AGENTS.md` — the manifest hint stops being injected in direct
  mode. The sync's static lint warns loudly and prints the dropped hint text
  verbatim so you can diff it.
- If you are not ready for this flip yet (e.g. you haven't done the live
  write-safety check for a payments/write-capable agent), pin
  `coordinator: { mode: "always" }` in the manifest to keep the coordinator
  present regardless of agent count, and switch to `"auto"` (or remove the
  override) once you've validated it.
- See `spec/AGENTS-PLUGINS.md` §8.1 for the full mode matrix and what else direct
  mode drops (relay tools, A2A, dispatch/thinking metadata).

### How the round-trip works

1. The user messages `main` on Discord/Slack/etc.
2. `main` picks a specialist and calls `sessions_spawn(agentId="<id>",
   mode="run", task=request)`.
3. The gateway registers the child with the requester session plus its
   channel/account/target. `main` ends the turn with a one-sentence
   acknowledgement — it does not yield or otherwise wait.
4. The specialist runs in an isolated child session using its own configured
   workspace/persona/skills/model.
5. The child completion event resumes `main` on a later turn; `main` relays the
   actual child result to the registered requester via the `message` tool and
   ends with `NO_REPLY`.

### Validating the coordinator

Use a real messaging channel for the complete push lifecycle. A local TUI or a
detached headless client can dispatch work, but it is not an external
conversation that can receive a later provider message after the client exits.

Two ways to validate:

- **Discord/Slack** — start a fresh conversation and ask for an echo. Expect
  two bot messages: a working acknowledgement, then the completed echo result.

- **Headless event smoke** — `setup.sh --sync-agents` creates a fresh session,
  dispatches echo, and verifies in main's transcript that a
  `source: subagent` completion event was followed by the expected assistant
  token. This proves event routing, but not provider delivery. To dispatch by
  hand:
  ```bash
  docker compose run --rm --entrypoint node openclaw-cli dist/index.js agent \
    --agent main --message "Please have the echo specialist repeat back: banana" \
    --json --timeout 120
  ```
  120s matches the gateway healthcheck's `start_period: 20s` plus margin for a
  cold specialist dispatch; README.md's quick-start example uses the same
  value.

- **Dashboard (Control UI)** — to drive it by hand. The template binds the
  gateway to loopback with no published port, so the dashboard is unreachable by
  default. Opt into the bundled `docker-compose.dashboard.yml` override, which
  publishes the port to the **host loopback only**:
  ```bash
  # macOS sed shown; on Linux drop the '' after -i
  sed -i '' 's/^OPENCLAW_GATEWAY_BIND=.*/OPENCLAW_GATEWAY_BIND=lan/' .env
  grep -q docker-compose.dashboard.yml .env || \
    sed -i '' 's|^COMPOSE_FILE=.*|&:docker-compose.dashboard.yml|' .env
  docker compose up -d openclaw-gateway     # up -d, not restart
  ```
  Then browse `http://127.0.0.1:18789/` (auth token = `OPENCLAW_GATEWAY_TOKEN`
  from `.env`). On a **remote** host do NOT publish beyond loopback — keep the
  override and tunnel in: `ssh -N -L 18789:127.0.0.1:18789 user@host`.

  **Revert** to the locked-down default afterwards: remove
  `:docker-compose.dashboard.yml` from `COMPOSE_FILE`, set
  `OPENCLAW_GATEWAY_BIND=loopback`, then `docker compose up -d openclaw-gateway`.
  The Control UI is an admin surface (chat, config, exec approvals) — never bind
  it to `0.0.0.0`.

### Adding real specialists

Add an entry to `agents.manifest.json5` and re-sync — see `spec/AGENTS-PLUGINS.md`
for the full package contract (a git repo with `openclaw.agent.json5` +
`workspace/AGENTS.md`) and every field a manifest entry accepts.

1. **Author or point at an agent package.** For the dev loop, a local path
   works and needs no `openclaw.agent.json5` (the "Model B" fallback) as long
   as you declare `id`/`tools`/etc. inline:
   ```json5
   // agents.manifest.json5
   {
     agents: [
       { source: "examples/agents/echo-bot", ref: null },
       { source: "../my-billing-agent", ref: null,
         id: "billing", name: "Billing", role: "Invoices, refunds, payment disputes.",
         tools: { profile: "coding" } },
     ],
   }
   ```
   For a package maintained in its own repo, pin a **tag or SHA** (not a
   branch — the sync warns if it looks like one):
   ```json5
   { source: "git@github.com:acme/openclaw-billing.git", ref: "v1.2.0" },
   ```
   **Private repos on a VPS** need host git auth (SSH agent, deploy key, or
   token) for whatever user runs `./setup.sh --sync-agents` — the sync only
   invokes `git`, it doesn't manage credentials.
2. **Sync:**
   ```bash
   ./setup.sh --sync-agents
   ```
   This fetches the package, lints it, materializes its `workspace/` under
   `.openclaw-data/config/agents/billing/workspace/`, rebuilds `agents.list`
   (keeping every previously-synced agent — nothing to hand-merge), restarts
   the gateway, and verifies each specialist responds plus that the
   coordinator relays to one of them. On any failure it rolls `openclaw.json`
   back and restarts again, so a bad sync doesn't leave the box half-configured.
3. Bump a `ref` and re-sync to update a specialist later — its persona/tools
   refresh but its accumulated memory (anything past the seed `MEMORY.md`) is
   preserved.

### Letting an agent speak unprompted (`heartbeat`)

By default an agent only ever replies to a message. To let one post findings
on its own schedule — a research pipeline surfacing a lead, a monitor flagging
an anomaly — add a `heartbeat` block to its `agents.manifest.json5` entry:

```json5
{ source: "git@bitbucket.org:57blocks/hunter.git", ref: "…",
  heartbeat: {
    every: "30m",
    target: "slack",
    to: "${SLACK_HUNTER_CHANNEL_ID}",   // this agent's OWN destination var
    isolatedSession: true,
    skipWhenBusy: true,
  },
},
```

Then in `.env`:
```
SLACK_HUNTER_CHANNEL_ID=C0123ABCD
```

Two things that are easy to get wrong:

- **This is a different destination from `SLACK_ALERT_CHANNEL_ID`** (used by
  the host login-monitor cron, §"Monitoring the Claude CLI login" above).
  Never point a heartbeat at it — that var is often a DM to the operator, and
  reusing it here would DM your work product to whoever babysits the box.
  Give every heartbeat-enabled agent its own `SLACK_<AGENT>_CHANNEL_ID`.
- **`to` needs `target` set too**, or the heartbeat silently resolves to no
  destination and nothing is ever delivered. The sync warns loudly if you set
  one without the other, and fails outright (before touching anything) if
  `to` references a `${VAR}` that isn't set in `.env`.
- **`/invite` the bot into the destination channel** — same requirement as any
  other Slack channel the bot posts to.

`directPolicy`/`activeHours` default to a safe house policy (block DMs, no
overnight wakeups) unless the agent's own block overrides them. Full field
reference and how this interacts with direct vs. coordinator mode:
`spec/AGENTS-PLUGINS.md` §8.2. What the agent's own prompt needs to do to use this
(reply `HEARTBEAT_OK` or return its finding verbatim): `NEW-AGENT-GUIDE.md`
§3.6 — that part lives in the agent's own repo, not here.

### Python & OS-level agent dependencies

A plugged-in agent may ship Python code (`pyproject.toml`/`requirements*.txt`)
alongside or instead of npm skills — auto-extracted the same way, symmetric
with npm (full design + live verification: `spec/AGENTS-DEPS-SPEC.md`; contract
summary: `spec/AGENTS-PLUGINS.md` §7.3/§7.4).

**Only matters if an agent you plug in actually has Python deps.** The stock
image has no `pip`, so nothing below is needed for an npm-only (or
dependency-free) agent like `echo-bot`.

1. **Build the Python-enabled base image once, locally:**
   ```bash
   # In .env, point OPENCLAW_IMAGE at a LOCAL tag — NOT the literal
   # "openclaw:local" sentinel setup.sh's preflight rejects as "unset":
   OPENCLAW_IMAGE=openclaw-deploy-py:${OPENCLAW_VERSION}

   docker compose build
   docker compose up -d openclaw-gateway
   ```
   This builds the committed `Dockerfile` (pip + `python-is-python3` + the
   per-agent `pyhook/sitecustomize.py` import hook — see `spec/AGENTS-DEPS-SPEC.md`
   §3.4/§5), FROM the same pinned upstream version this repo already tracks —
   both derive from the single `OPENCLAW_VERSION` in `.env`, so there's
   nothing to keep in sync by hand when you bump versions (see "Updating the
   image version" above).
2. **Ship a fully `==`-pinned lock if you want reproducible installs** —
   `requirements.lock`, or a `requirements.txt` that's itself the output of
   `pip freeze` / `pip-compile` / `uv pip compile`. This is recommended but no
   longer required (revised 2026-07-16): an agent that ships only a
   `pyproject.toml` with version ranges (or an unpinned `requirements.txt`) now
   syncs anyway — the sync resolves its declared deps and **warns** that the
   install isn't byte-reproducible across hosts/time, rather than failing.
   (npm still requires its `package-lock.json`; see `spec/AGENTS-DEPS-SPEC.md` §3.2
   for why Python differs.)
3. **Sync as usual** (`./setup.sh --sync-agents`) — it installs each agent's
   deps into its own `<workspace>/.python-site` (never a shared/merged
   install; two agents can pin conflicting versions with no collision).
4. **OS-level packages** (a native library, a Playwright browser) are not
   auto-extractable — a package requests them via `system.apt` /
   `system.playwrightBrowsers` in its `openclaw.agent.json5`, but they only
   take effect on a manifest entry with `allowSystemDeps: true`:
   ```json5
   { source: "git@github.com:acme/openclaw-scraper.git", ref: "v1.0.0",
     allowSystemDeps: true },
   ```
   The sync never builds the image itself — it validates the running image
   and, on any miss, **aborts before touching config**, printing the exact
   lines to append to the `Dockerfile`'s "OS deps requested by plugged-in
   agents" section and the rebuild command from step 1. Append, rebuild,
   re-run the sync.

### Prefer to route by identity instead of content?

If different Slack channels/workspaces/users should map to different agents
(rather than one agent dispatching by content), skip the coordinator and use
top-level `bindings` — fully deterministic. See
`docs.openclaw.ai/channels/channel-routing` (the `team`/`channel`/`peer` tiers
cover Slack).

### Direct mode: no coordinator at all, vs `bindings`

These solve two *different* problems, even though both end with "no
coordinator in the loop" for some traffic:

- **Direct mode** (`coordinator.mode`, `spec/AGENTS-PLUGINS.md` §8.1) applies when
  there is genuinely **one agent on the whole box**. That agent becomes
  `agents.list[0]` with `default: true` and talks to users directly —
  surface-agnostic (works the same on Slack, Discord, anywhere). Pick this
  when you're not routing at all, just running a single specialist without
  paying for an unused router hop.
- **`bindings`** applies when you have **multiple agents** and want
  deterministic per-channel/workspace/user routing instead of the
  coordinator's content-based dispatch. The coordinator (or no coordinator, if
  every channel is bound) stays out of it; `bindings` decides directly.

Default (`coordinator.mode: "auto"`) picks direct mode automatically the
moment your manifest drops to one enabled agent — see the migration note
above if that's an unwanted surprise on your next sync.

### Or spawn ephemeral runs instead (`sessions_spawn`)

The alternative to the relay pattern is subagent spawning: the coordinator calls
`sessions_spawn` with `agentId` to run a **fresh** instance of a specialist (no
cross-call memory), whose result announces back to the requester conversation.
Use it for stateless, one-off fan-out. Two things differ:

- the coordinator must be on the **`coding` or `full`** profile (`sessions_spawn`
  isn't in `messaging`) — set `agents.list[main].tools.profile: "full"`, plus
  `subagents: { delegationMode: "prefer", allowAgents: [...] }`; and
- on Slack there's no persistent thread-binding (Discord/iMessage/Matrix/Telegram
  only), so follow-ups re-dispatch.

See `docs.openclaw.ai/tools/subagents`.

### Things to review

- **Routing quality** is only as good as each entry's `role`/`routeHint` in
  `agents.manifest.json5` — the coordinator's `AGENTS.md` routing table is
  generated straight from it, so be specific there.
- **Breadth:** `visibility: "all"` is wide open (fine for a single-operator
  box); `tools.agentToAgent.allow` is already the coordinator plus explicit
  enabled-agent ids by default, not `"*"`.
- **`maxPingPongTurns: 0`** (the manifest default) blocks a specialist from
  asking the coordinator a clarifying follow-up; set
  `coordinator.maxPingPongTurns` to `1` or `2` in the manifest if specialists
  need to round-trip.
- **Sizing:** each active agent is another concurrent `claude` process in the one
  container — size the VPS, and point cheaper specialists at cheaper models
  per-agent (a `model` override in the manifest, or the package's own `model`).
- **Capability subtraction:** plugging in an agent built for a bigger
  environment? Use the manifest's `disableSkills`/`denyTools` to narrow it for
  this box rather than editing the package — see "Capability subtraction" in
  `spec/AGENTS-PLUGINS.md` §7.
- **Identity drives real behavior, not just cosmetics:** `coordinator.identity.name`
  and `.emoji` set the coordinator's `mentionPatterns`/`ackReaction` — changing
  them changes how users address the bot in a `requireMention` room and
  whether/how it acknowledges inbound messages. Review them like any other
  routing-affecting config, not just branding.
- **One agent, `mode: "auto"`:** if you're intentionally down to a single
  enabled agent, decide whether you want direct mode (the default) or to keep
  the coordinator (`mode: "always"`) — see "Direct mode: no coordinator at
  all, vs `bindings`" above.

## Troubleshooting notes learned while setting this up

- **`pull access denied for openclaw, repository does not exist`** —
  `OPENCLAW_IMAGE` isn't actually set; Compose fell back to the
  `docker-compose.yml` default (`openclaw:local`), which was never
  published anywhere. Usually means `.env` doesn't exist yet, or exists but
  still has the deployment-override block commented out. Check with
  `docker compose config | grep image:` — it should show
  `ghcr.io/openclaw/openclaw:...`, not `openclaw:local`.
- **`EACCES: permission denied, mkdir '/home/node/.openclaw/state'`** (or
  similar under `/home/node/.openclaw/...`) — the container runs as uid
  1000, but Docker auto-created the bind-mounted `.openclaw-data/...`
  directories owned by whoever ran `docker compose` (typically `root` on a
  fresh Linux VPS). Fix: `mkdir -p .openclaw-data/{config,workspace,auth-secrets}
  && sudo chown -R 1000:1000 .openclaw-data`, then retry. Doesn't happen on
  macOS Docker Desktop (different file-sharing permission model).
- **`Unknown command: openclaw /home/node/.local/bin/claude`** — you ran a
  shell command against `openclaw-cli` without overriding its entrypoint.
  Add `--entrypoint sh ... -lc '...'` (see above).
- **`Auth choice "claude-cli" is deprecated`** — current OpenClaw versions
  use `--auth-choice anthropic-cli` instead of the older `claude-cli` value
  for `openclaw onboard`.
- **`Auth choice "anthropic-cli" requires Claude CLI auth on this host`** —
  run `claude auth login` inside the container before `onboard`; onboarding
  won't complete auth for you.
- **`claude auth login` has no non-interactive flag** — it's always a
  browser-based OAuth flow (`--claudeai` for subscription billing or
  `--console` for API billing). Always run it with `-it` in a real terminal.
- **A session keeps using the old model after changing the default** — model
  is pinned per-session at creation, not re-read from the global default on
  every turn. Use a new `--session` key or clear the old session's entry in
  `sessions.json`.
- **`Bind for 127.0.0.1:18789 failed: port is already allocated`** on
  `docker compose up` — the host port is already taken by another container or
  service (check with `docker ps` and `ss -ltnp | grep 18789`). Remap the
  host-side port: set `OPENCLAW_GATEWAY_PORT` (and, if they collide too,
  `OPENCLAW_BRIDGE_PORT` / `OPENCLAW_MSTEAMS_PORT`) to a free port in `.env`,
  then `docker compose up -d`. Only the host side moves — the gateway still
  binds `18789` inside the container, so the healthcheck and `openclaw-cli` are
  unaffected. Remember to update anything that points at the old host port (a
  reverse proxy's `proxy_pass`, an SSH tunnel, the browse URL below). A failed
  `up` can leave a `Created` container that wedges the retry — clear it with
  `docker compose down` first.
- **`curl 127.0.0.1:18789/healthz` fails from the host** after setting
  `gateway.bind: loopback` — expected. The app is listening on the
  container's own network-namespace loopback, not the host's; Docker's port
  publishing can't bridge that gap. Docker's internal healthcheck still
  works fine (it runs inside the container), and `openclaw-cli` still works
  (it shares the same network namespace).
- **`config reload skipped (invalid config): agents.defaults: Unrecognized
  keys: "list", "bindings"`** — a multi-agent edit put `list`/`bindings` inside
  `agents.defaults`, which is a closed object. `agents.list` is a sibling of
  `agents.defaults`, and `bindings` is a top-level key. The gateway kept the
  previous valid config (nothing broke). Move the keys to the right level (see
  "Single point of contact → requester-bound specialist jobs"), or apply via `config
  patch`, then `config validate` before restarting. Inspect the real schema any
  time with `docker compose run --rm openclaw-cli config schema`.
- **Coordinator says `sessions_spawn` isn't available (only `sessions_list` /
  `sessions_history`)** — its tool profile doesn't include
  the spawn tool. `sessions_spawn` is in the `coding`/`full` profiles only; a
  messaging/default-profile agent never gets it. Set
  `agents.list[main].tools.profile: "full"` and restart. Verify inside the TUI
  that `sessions_spawn` now appears before debugging anything else.
- **Coordinator won't delegate — it says it "can't find the echo-bot session"
  / can only see its own scope** — *after* the profile fix above, this is the
  delegation gap: `allowAgents` without `delegationMode` gives no guidance. Set
  `agents.list[main].subagents.delegationMode: "prefer"` **and** put an explicit
  instruction in `main`'s workspace `AGENTS.md` ("spawn agentId `echo-bot` via
  sessions_spawn for echo requests"). To test the plumbing independent of the
  model's judgment, phrase the request as an explicit spawn:
  `Use the sessions_spawn tool with agentId "echo-bot" to run: echo banana`,
  then check `/subagents list`.
- **Coordinator just answers directly / echoes instead of delegating** — you're
  likely in a session created *before* the coordinator persona was applied
  (e.g. the `main` session from setup's verify step, recognizable by leftover
  `SETUP_SCRIPT_OK` history). Sessions load their agent persona at creation.
  Start a fresh one: `docker compose run --rm -it openclaw-cli chat --session
  desk1`. If a brand-new provider conversation still won't delegate, force the
  tool to isolate the cause:
  `Use sessions_spawn with agentId "echo-bot" to run: echo banana` — a child
  completion event means the plumbing works and the remaining issue is
  persona/provider delivery.
- **Coordinator has no name/avatar in Slack, or won't respond to `@mention`** —
  `coordinator.identity` was never set (or was omitted with a `coordinator.name`
  that doesn't start with an emoji, so nothing could be derived). Set
  `coordinator.identity.name`/`.emoji` explicitly in the manifest and re-sync;
  confirm the change landed with `docker compose run --rm openclaw-cli config
  get agents.list` (look for `identity` on the `main` entry) and by checking
  `.openclaw-data/workspace/IDENTITY.md` for the same values. A stale Slack
  client cache of the bot's profile can also lag — try a different channel or
  restart the Slack client if config looks correct but the UI doesn't update.
- **My single agent still answers as a router / still expects `sessions_spawn`
  to reach it** — you're most likely in a session created before the direct-mode
  sync landed (persona/tool-policy is frozen at session creation, same root
  cause as the stale-session entry above). Start a fresh session. If that still
  doesn't help, confirm direct mode actually applied: `docker compose run --rm
  openclaw-cli config get agents.list` should show exactly one entry, with
  `default: true` and no `id: "main"` entry present. If `main` is still there,
  check `coordinator.mode` in the manifest (an explicit `"always"` keeps the
  coordinator on purpose) and how many agents are `enabled` — direct mode only
  applies with exactly one.
- **This repo has no application source, on purpose** — don't `git clone` the
  full `openclaw/openclaw` project expecting to find more here; everything
  needed to run is in this repo (the compose files plus your `.env`) alongside
  the pulled image. The one committed `Dockerfile` is a thin, optional layer
  that adds Python on top of that pulled image (see "Python & OS-level agent
  dependencies") — it is not a copy of upstream source, and most deployments
  never need to build it.
