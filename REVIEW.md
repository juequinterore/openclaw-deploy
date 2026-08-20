# Pre-deployment readiness review — openclaw-deploy

**Date:** 2026-07-23 · **Target:** single Linux VPS, docker compose · **Scope:** the deployment
template itself (setup, sync, compiler, Docker, docs, and the coordinator↔specialist routing
wiring). The vendored agents under `.agents-src/` were treated as external packages, not reviewed.

Every claim below was verified against the working tree at commit `7d4cc4c` (clean), the live
local deployment (gateway container up 46h, healthy), a real test-suite run, `git ls-files` /
`git check-ignore`, and `docker image inspect` / in-container version checks. File:line references
are given for each finding.

---

## Verdict

**The core machinery is genuinely solid and the routing design is complete and live-verified —
but the repo is NOT ready to hand to a fresh VPS operator today.** Three classes of problems
block that: (1) a version-pin incoherence that silently invalidates prior verification work,
(2) documentation that actively misdescribes what the repo ships (a doc-following operator will
fail a verification step that can never pass), and (3) a handful of script failure-modes that can
leave a broken deployment in a state the built-in rollback cannot recover.

None of these are large fixes. The ordered checklist is at the end.

---

## 1. What is good (verified, with evidence)

### 1.1 Coordinator awareness of specialists — the routing question — is properly wired

This was the review's focus question: *does the main agent know each specialist's capabilities,
and how/when to redirect?* Yes — by construction, not by hope:

- **Single source of truth → generated persona.** `agents.manifest.json5` entries (with
  `role`/`routeHint`, `dispatch`, `timeoutMs`, `taskHint`, `thinking`) are compiled by
  [scripts/lib/manifest-compiler.js:646-653](scripts/lib/manifest-compiler.js#L646-L653) into
  `coordinatorRoutingRows`, which [scripts/sync-agents.sh:811-995](scripts/sync-agents.sh#L811-L995)
  renders into a fully sync-owned coordinator persona
  (`.openclaw-data/workspace/AGENTS.md`). The live generated file contains a routing table with
  one row per specialist — id, "routes to it when" (from `role`/`routeHint`), exact dispatch call
  (`spawn: agentId=…` / `send: sessionKey=…`), and a user-facing time budget — plus per-specialist
  verbatim dispatch requirements (`taskHint`), decomposition rules, completion-event delivery
  rules, and status-check discipline.
- **Fail-loud when awareness would be missing.** An agent with no `role` and no `routeHint`
  produces an explicit warning and a visible placeholder in the routing table
  ([manifest-compiler.js:478-481](scripts/lib/manifest-compiler.js#L478-L481)).
- **Config enforcement matches the persona.** The generated `openclaw.json` grants main
  exactly the tools the persona references — `sessions_spawn`, `message`, `sessions_list/history`,
  and `sessions_send` *only* when a `dispatch:"send"` specialist exists
  ([manifest-compiler.js:558-567](scripts/lib/manifest-compiler.js#L558-L567)); `subagents.allowAgents`
  is exactly the specialist id list; `tools.agentToAgent.allow` includes the coordinator itself
  (the hard-won `forbidden`-status lesson, documented in the code comment at
  [manifest-compiler.js:608-615](scripts/lib/manifest-compiler.js#L608-L615)).
- **Dispatch-mode asymmetry is encoded.** Long-job specialists use `sessions_spawn` (background,
  requester-bound completion delivery); quick stateful responders use `sessions_send`
  (synchronous, persistent session). The persona forbids the one dangerous cross-mode direction
  (send to a spawn specialist loses results) and permits the safe one. `sessions_yield` is
  deliberately absent, with the observed failure documented
  ([manifest-compiler.js:548-552](scripts/lib/manifest-compiler.js#L548-L552)).
- **Timeout coherence.** The global subagent run timeout is computed as the max of all specialist
  budgets ([manifest-compiler.js:534-537](scripts/lib/manifest-compiler.js#L534-L537)); the live
  config shows `runTimeoutSeconds: 1500` = virginia's 25-minute ceiling. Correct.

**Verified live:** the running gateway's `.openclaw-data/config/openclaw.json` and generated
`AGENTS.md` match what the compiler produces for the committed manifest, for all three
specialists (echo-bot, sallie, virginia).

**Known limits of the design (acceptable, but be aware):** main's knowledge of a specialist is
exactly one `routeHint` line plus an optional `taskHint` — there is no deeper capability document
fed to the coordinator, so routing quality is bounded by how well the manifest author writes
those two strings. Also, the routing table quotes sallie as "typically done within ~10 min"
while her `send` dispatch waits only 30s synchronously
([AGENTS.md persona, `timeoutSeconds=30`] vs [agents.manifest.json5:45](agents.manifest.json5#L45));
the persona's "accepted/timeout" branch handles it, but the user-facing estimate and the actual
wait window describe different things.

### 1.2 Tests pass, and they test the right recent things

- `bash scripts/test-compiler.sh` → **24/24 passed** (run 2026-07-23, inside the pinned image via
  `docker compose run`, exactly as CI-less operators would run it).
- Coverage is strongest on the newest, riskiest features: system-deps validation, the coordinator
  tool allowlist (including the no-`sessions_yield` regression), max-timeout computation, the
  180s resume-watchdog patch, `taskHint`/`thinking`/`dispatch` flow-through
  ([scripts/lib/manifest-compiler.test.js](scripts/lib/manifest-compiler.test.js)).

### 1.3 Secrets hygiene at the git level is clean

- `git ls-files` tracks **zero** files under `.env`, `.openclaw-data/`, `.agents-src/`;
  `git check-ignore` confirms all three patterns ([.gitignore:1-9](.gitignore#L1-L9)).
- A token-pattern scan of tracked files found only documentation placeholders.
- `setup.sh:76` enforces `chmod 600 .env`.

### 1.4 The container layer is security-conscious and Linux-correct

- Effective compose config (verified via `docker compose config` on the live `COMPOSE_FILE`
  chain): **only** `127.0.0.1:18789` is published — base file's three 0.0.0.0 ports
  ([docker-compose.yml:74-77](docker-compose.yml#L74-L77)) are stripped by
  `ports: !reset []` ([docker-compose.extra.yml:9](docker-compose.extra.yml#L9)) and the dashboard
  override re-adds loopback only ([docker-compose.dashboard.yml:11-12](docker-compose.dashboard.yml#L11-L12)).
- `cap_drop: [NET_RAW, NET_ADMIN]`, `no-new-privileges`, `init: true`, healthcheck,
  `restart: unless-stopped` ([docker-compose.yml:67-101](docker-compose.yml#L67-L101)).
- Classic Mac→Linux breakages are pre-handled: uid-1000 chowns gated on `uname -s`
  ([setup.sh:106-116](setup.sh#L106-L116), [sync-agents.sh:997-1004](scripts/sync-agents.sh#L997-L1004)),
  container-side state paths hardcoded to `/home/node/...` so a macOS host path can't leak in
  ([docker-compose.yml:23-31](docker-compose.yml#L23-L31)), `host.docker.internal` mapped via
  `host-gateway` ([docker-compose.yml:72-73](docker-compose.yml#L72-L73)), portable `sed -i.bak`.
- The `pyhook/sitecustomize.py` per-agent Python isolation is baked into the image with its
  rationale documented in-file ([pyhook/sitecustomize.py:1-48](pyhook/sitecustomize.py#L1-L48));
  the walk-up-6-dirs and cwd-contract fragilities are inherent but documented.

### 1.5 The sync pipeline's safety design is unusually thorough (where it applies)

Two-phase lint (static → post-fetch), refuse-to-sync on a committed `.env` in an agent repo,
required `workspace/AGENTS.md`, foreign-agent abort unless `--prune`, `--dry-run` before patch,
config snapshot + rollback on patch/validate/verify failure, protected paths (live `MEMORY.md`,
`memory/`, `outputs/`, sqlite) never overwritten, busy-agent restart guard (>90s runs block the
restart, `OPENCLAW_SYNC_FORCE_RESTART=1` overrides —
[sync-agents.sh:1009-1017](scripts/sync-agents.sh#L1009-L1017)), fresh `--session-key` per verify
run (the stale-session false-pass lesson). Docs match code on nearly all of this (see §3).

---

## 2. What is wrong — fix before deploying

Ranked. Items 2.1–2.3 are blockers in the sense that a fresh-VPS operator following the repo
as-is will either fail or end up with something other than what the docs promised.

### 2.1 Version-pin incoherence — the deployment no longer knows what it runs

- [Dockerfile:20](Dockerfile#L20) is `FROM ghcr.io/openclaw/openclaw:2026.7.1`.
- **Everything else** says `2026.6.11`: `.env` (`OPENCLAW_IMAGE=openclaw-deploy-py:2026.6.11`),
  [.env.example:126,133](.env.example#L126), [docker-compose.yml:1](docker-compose.yml#L1),
  DEPLOYMENT.md:22,55,249, AGENTS-PLUGINS.md:11,54,276,929, AGENTS-DEPS-SPEC.md:10,276,419.
- **Verified live:** the image tagged `openclaw-deploy-py:2026.6.11` carries label
  `org.opencontainers.image.version=2026.7.1` and the running gateway reports version `2026.7.1`.
  The tag is a lie about its own contents.
- Why it matters beyond tidiness: every hard-won routing behavior in this repo
  (SPECIALIST-TIMEOUT-INVESTIGATION.md, the sessions_send/agentToAgent semantics, the schema
  shapes) was **verified against 2026.6.11**, and the deployment silently moved to 2026.7.1.
  [Dockerfile:17-19](Dockerfile#L17-L19) states the bump-both-together invariant that is
  currently violated. AGENTS-DEPS-SPEC.md:275-288 even shows a Dockerfile sample with the old
  `FROM` **and** a `PYTHONPATH=/opt/pyhook` line the real Dockerfile doesn't have (that approach
  was abandoned per the same doc's §3.4).
- **Fix:** decide the intended base (presumably 2026.7.1, since the live system runs it and
  works), then update `.env`, `.env.example`, the image tag convention, and every doc mention in
  one commit; re-run the end-to-end verify and the compiler tests on that base.

### 2.2 Docs describe a different repo than the one shipped

An operator following DEPLOYMENT.md on a fresh VPS hits these:

- **Default model:** [setup.sh:177-179](setup.sh#L177-L179) sets
  `anthropic/claude-sonnet-5`; [DEPLOYMENT.md:58](DEPLOYMENT.md#L58),
  [151](DEPLOYMENT.md#L151), [196](DEPLOYMENT.md#L196), [300-301](DEPLOYMENT.md#L300-L301) all say
  `claude-sonnet-4-6` — including the instruction *"Look for `agent model:
  anthropic/claude-sonnet-4-6` in the logs"*, a verification step that **can never succeed**.
- **Manifest contents:** [DEPLOYMENT.md:613](DEPLOYMENT.md#L613), [640](DEPLOYMENT.md#L640),
  [721](DEPLOYMENT.md#L721) and AGENTS-PLUGINS.md:836-839 say the default manifest has **one**
  demo entry; the committed [agents.manifest.json5:22-82](agents.manifest.json5#L22-L82) ships
  **three live entries**, two of which require private Bitbucket SSH access and a
  `HUBSPOT_ACCESS_TOKEN` — so a fresh `./setup.sh --sync-agents` on a new box **aborts** instead
  of demoing echo-bot. README.md:9-16 says three; DEPLOYMENT.md says one; they contradict.
- **The manifest contradicts itself:** [agents.manifest.json5:33-34](agents.manifest.json5#L33-L34)
  says *"Uncomment and pin a real ref to plug her in"* above a sallie entry that is **not
  commented out**; [README.md:194-196](README.md#L194-L196) likewise points at "sallie's
  commented-out entry."
- **Fix:** pick the intended shipped state. If this repo is a *template*, the committed manifest
  should be echo-bot-only with sallie/virginia as commented worked examples (matching DEPLOYMENT
  and the manifest's own comments). If it's *this team's live deployment record*, fix DEPLOYMENT
  and README instead. Either way, correct the model references.

### 2.3 Script failure-modes that defeat the rollback design (all verified in source)

- **Unguarded post-patch window** ([sync-agents.sh:805-1004](scripts/sync-agents.sh#L805-L1004)):
  after `config patch` succeeds, the jq extractions, the entire persona write to
  `$WORKSPACE_DIR/AGENTS.md`, and the chown/sudo block run under `set -e` with **no**
  `|| rollback`. A failure there exits with the config already patched, the gateway not
  restarted (still serving the old config), and `.presync` left behind — and a **re-run
  overwrites the snapshot with the already-patched file**
  ([sync-agents.sh:782](scripts/sync-agents.sh#L782)), making the true pre-sync state
  unrecoverable. Wrap the whole post-patch section in the rollback guard (or an ERR trap), and
  make the snapshot refuse to overwrite an existing `.presync`.
- **`WORKSPACE_DIR` never validated** ([sync-agents.sh:452-454](scripts/sync-agents.sh#L452-L454)):
  `CONFIG_DIR` gets a non-empty check; `WORKSPACE_DIR` doesn't. If the compose-config jq match
  fails (e.g. volume layout variant), the persona write targets `/AGENTS.md` — inside the
  no-rollback window above. Add the same `[[ -n … ]] || fail`.
- **setup.sh's own verify can't report failure**
  ([setup.sh:203-204](setup.sh#L203-L204)): `RESULT=$(docker compose run … --timeout 60)` has no
  `|| true`, so a nonzero exit (gateway down, timeout) kills the script at the assignment under
  `set -e` — the `fail "Verification failed. Full output: …"` branch at
  [setup.sh:209-210](setup.sh#L209-L210) is unreachable for exactly the failures it was written
  for. (Contrast [sync-agents.sh:1036](scripts/sync-agents.sh#L1036), which does this correctly.)
- **SIGPIPE-under-pipefail** at [setup.sh:100](setup.sh#L100) (`docker compose config | grep -m1
  'image:'`): `grep -m1` can SIGPIPE the producer, pipefail turns that into a silent script
  death (stderr is discarded); the same class the script itself works around at
  [setup.sh:140-151](setup.sh#L140-L151). Also `grep -m1 'image:'` on the *merged* config can
  match a different service's image depending on `COMPOSE_FILE`. Same pattern degrades (not
  kills) the fast-fail check at [sync-agents.sh:1136-1137](scripts/sync-agents.sh#L1136-L1137).
- **Non-interactive dead-end:** [setup.sh:162](setup.sh#L162) `read -r -p` exits nonzero at EOF
  (piped/CI use) and `set -e` kills the script with no message.

### 2.4 Both production agents are pinned to mutable branches

[agents.manifest.json5:36](agents.manifest.json5#L36) (`chore/testing-standards-and-tests`) and
[:66](agents.manifest.json5#L66) (`feature/email_sub_agent`). The compiler itself warns about
exactly this ([manifest-compiler.js:176-180](scripts/lib/manifest-compiler.js#L176-L180)).
A re-sync after upstream pushes silently changes what runs in production. Pin tags or SHAs
before the first VPS sync.

### 2.5 No container resource limits

No `mem_limit`/`cpus`/`pids_limit` anywhere in the compose files. This one gateway container
runs the coordinator, all specialists, and **Playwright/chromium** (virginia). On a single VPS,
one runaway render can OOM the host. Add at least a memory limit and `pids_limit` sized to the
box before going live.

---

## 3. What needs attention — not blockers, but decide before/soon after deploy

**Fresh-VPS prerequisites nothing provisions or documents as such:** host `git` + an SSH key and
`known_hosts` for `git@bitbucket.org` (both real agents are SSH sources —
[sync-agents.sh:503-517](scripts/sync-agents.sh#L503-L517) fetches on the *host*), `jq`
(checked, [sync-agents.sh:447](scripts/sync-agents.sh#L447)), bash ≥ 4.4 (checked), `openssl`
(used at [setup.sh:50](setup.sh#L50), unchecked), optional `rsync`.

**rsync vs fallback copy diverge** ([sync-agents.sh:84-143](scripts/sync-agents.sh#L84-L143)):
rsync excludes match at any depth while the fallback protects only top-level paths, and the
`find -type f` fallback drops symlinks/empty dirs — two hosts can materialize different
workspaces from the same package. Install rsync on the VPS and treat the fallback as best-effort,
or align the semantics.

**Secrets on disk (local-state, not git):** live Slack bot+app tokens and the gateway token are
embedded in `.openclaw-data/config/openclaw.json` **and duplicated across its 5 backup/last-good
copies**, plus `.env`. Transfer to the VPS only over scp/rsync-over-ssh; rotate the Slack tokens
if that directory has ever been shared or backed up somewhere less careful. Note
`docker compose down -v` destroys the `openclaw_home` volume and with it the Claude CLI OAuth
login (re-login required) — worth a warning in DEPLOYMENT.md.

**Doc/code drift, smaller items (from the doc audit, each verified):**
- The sync also owns `cliBackends.claude-cli.reliability.watchdog.resume.noOutputTimeoutMs=180000`
  ([manifest-compiler.js:600-604](scripts/lib/manifest-compiler.js#L600-L604)) but the
  "sync owns exactly this key set" tables (AGENTS-PLUGINS.md:387-397, DEPLOYMENT.md:679-705)
  omit it.
- The busy-agent restart guard and `OPENCLAW_SYNC_FORCE_RESTART` are undocumented; DEPLOYMENT.md
  still says the sync "always restarts."
- Generated persona tells the model five thinking levels
  ([sync-agents.sh:884](scripts/sync-agents.sh#L884)) while the validator accepts six (incl.
  `adaptive`, [manifest-compiler.js:51](scripts/lib/manifest-compiler.js#L51)).
- The package field `notes` is accepted ([manifest-compiler.js:25](scripts/lib/manifest-compiler.js#L25))
  but never used downstream — dead surface; either wire it into the routing table or drop it.
- virginia's id exists only inside the un-fetched private repo (manifest gives no `id`;
  resolution rule at [manifest-compiler.js:431-434](scripts/lib/manifest-compiler.js#L431-L434)),
  yet docs and the Dockerfile comments treat `virginia` as settled.
- SPECIALIST-TIMEOUT-INVESTIGATION.md's dispatch-then-poll body reads as current in places
  (":126-141") though the header marks it superseded; AGENTS-DEPS-SPEC.md:275-288,460-461 shows
  an outdated Dockerfile (old FROM + abandoned PYTHONPATH).
- Smoke-test timeouts disagree (README.md:88 uses 60s, DEPLOYMENT.md:763 uses 120s), and
  DEPLOYMENT.md:86-87's "same verification" claim doesn't match setup.sh's actual
  `SETUP_SCRIPT_OK` probe ([setup.sh:204](setup.sh#L204)).
- Undocumented compose env vars: `OPENCLAW_BRIDGE_PORT`, `OPENCLAW_MSTEAMS_PORT`, `OPENCLAW_TZ`,
  the `OTEL_*`/`CLAUDE_WEB_*` block ([docker-compose.yml:40-51,76-77](docker-compose.yml#L40-L51)).

**Test-coverage gaps in the compiler suite** (all currently untested): foreign-agent detection
([manifest-compiler.js:630-638](scripts/lib/manifest-compiler.js#L630-L638)), env
override-wholesale semantics (`env:{}` blanking a package request), slug dedupe, duplicate-id
rejection, `looksLikeBranch` warning, `disableSkills`/`skillDirsToSkip` filtering. The
env/`system` twin behaviors are tested for `system` only. Also `timeoutMs` is never
type-checked (a string coerces silently through `Math.ceil(a.timeoutMs/1000)`).

**Small correctness nits:** `KEY=""` in `.env` counts as "provided" (the value is the literal
two quote characters — [sync-agents.sh:179](scripts/sync-agents.sh#L179)); the agent-repo secrets
gate only catches files literally named `.env`, not `.env.local` etc.
([sync-agents.sh:528](scripts/sync-agents.sh#L528), [manifest-compiler.js:377-379](scripts/lib/manifest-compiler.js#L377-L379));
`.presync` is copied without `-p` so a token-bearing config copy can get wider permissions
([sync-agents.sh:782](scripts/sync-agents.sh#L782)); readiness waits are `sleep 5` against a
healthcheck that declares `start_period: 20s`.

---

## 4. Ordered pre-deploy checklist

1. **Reconcile the version pin** (2.1): one commit updating Dockerfile/.env/.env.example/docs to
   the same base; rebuild; re-run `scripts/test-compiler.sh` and `./setup.sh`'s verify.
2. **Decide the shipped manifest state** (2.2): echo-bot-only template vs three-agent live
   record; make manifest, README, DEPLOYMENT, and the manifest's own comments agree; fix all
   `sonnet-4-6` references.
3. **Harden the two rollback holes** (2.3): guard the post-patch section of sync-agents.sh
   (persona write, chown) with `rollback`, protect the `.presync` snapshot from overwrite, and
   validate `WORKSPACE_DIR`; add `|| true` to setup.sh's verify capture; fix the two
   SIGPIPE-prone pipelines and the non-interactive `read`.
4. **Pin sallie and virginia to tags/SHAs** (2.4).
5. **Add memory/pids limits** to the gateway service (2.5).
6. **Provision the VPS prereqs** (§3): rsync, Bitbucket SSH key + known_hosts, openssl; transfer
   `.env` + `.openclaw-data` over ssh only; consider rotating the Slack tokens at cutover.
7. After first VPS sync: run the built-in verify, then a real Slack round-trip for one `spawn`
   (virginia-class) and one `send` (echo-bot) specialist — the two dispatch paths have different
   failure modes and only the spawn path delivers completions unprompted.
8. (Soon after) close the doc-drift list and add the missing compiler tests (§3).

---

*Method note: findings were produced by one docs-vs-code audit, one container-layer review, and
one shell-layer review run independently, then the highest-severity claims were re-verified
directly against source and the live deployment before inclusion. Test run: 24/24 pass.
Secrets were checked for presence only; no values are reproduced in this report.*

---

# 5. Implementation spec (ready to build)

Decisions locked with the owner (2026-07-23): **base = `2026.7.1`** (matches the live gateway),
**default model = `anthropic/claude-sonnet-5`**, **version centralized via a Docker `ARG` fed from
`.env`**, **shipped manifest = echo-bot-only template** (sallie/virginia become commented worked
examples). This section is the buildable form of checklist items 1, 2, and 8.

## 5.1 Centralize the OpenClaw version — one value in `.env`, everything derives from it

**Goal:** exactly one place declares the version. `docker-compose.yml`'s image tag *and* the
Dockerfile `FROM` both read it; docs reference the variable, not a literal. A future bump is a
one-line `.env` edit + rebuild.

**Mechanism.** Add a single source var `OPENCLAW_VERSION` to `.env` and derive both the pulled tag
and the locally-built base from it. Compose already interpolates `${...}` in both `image:` and
`build.args`, and a Dockerfile `ARG` before `FROM` sets the base tag — so one value drives all
three consumers.

1. **`.env.example`** — in the "Docker deployment overrides" block, replace the two literal
   `OPENCLAW_IMAGE=...:2026.6.11` lines ([.env.example:126,133](.env.example#L126)) with:
   ```dotenv
   # Single source of truth for the OpenClaw version. Bump here only; the pulled
   # image tag, the local Dockerfile FROM base, and the built image tag all derive
   # from it. Check tags at ghcr.io/openclaw/openclaw.
   OPENCLAW_VERSION=2026.7.1
   #
   # Stock (npm-only agents): pull the published image directly.
   # OPENCLAW_IMAGE=ghcr.io/openclaw/openclaw:${OPENCLAW_VERSION}
   #
   # Python/OS-dep agents (this repo's default): build the committed Dockerfile,
   # which layers pip + the per-agent Python hook onto the SAME version.
   OPENCLAW_IMAGE=openclaw-deploy-py:${OPENCLAW_VERSION}
   ```
   > Note: Compose *does* expand `${OPENCLAW_VERSION}` inside other `.env` values at
   > interpolation time, so nested `${...}` in `OPENCLAW_IMAGE` resolves. Keep `OPENCLAW_VERSION`
   > declared **before** `OPENCLAW_IMAGE` in the file for readability (order doesn't affect
   > Compose interpolation, but it does for humans). `setup.sh`'s "uncomment the overrides block"
   > sed ([setup.sh:69](setup.sh#L69)) already un-comments `OPENCLAW_VERSION=` and
   > `OPENCLAW_IMAGE=` since both match `^# \([A-Z_]...=\)`.

2. **`setup.sh` required-vars check** ([setup.sh:80-84](setup.sh#L80-L84)) — add `OPENCLAW_VERSION`
   to the `for var in ...` list so a `.env` missing it fails loudly instead of building `:` (empty
   tag).

3. **`docker-compose.yml`** — add `build.args` so the local build receives the version, and update
   the vendor header:
   ```yaml
   openclaw-gateway:
     image: ${OPENCLAW_IMAGE:-openclaw:local}
     build:
       context: .
       args:
         OPENCLAW_VERSION: ${OPENCLAW_VERSION:-2026.7.1}
   ```
   Change the top-of-file comment ([docker-compose.yml:1](docker-compose.yml#L1)) from the literal
   `v2026.6.11` to "pinned via `OPENCLAW_VERSION` in `.env` (currently `2026.7.1`)". The
   `openclaw-cli` service shares the same image via `${OPENCLAW_IMAGE}`, so no change there.

4. **`Dockerfile`** ([Dockerfile:20](Dockerfile#L20)) — replace the hardcoded `FROM` with an ARG:
   ```dockerfile
   ARG OPENCLAW_VERSION=2026.7.1
   FROM ghcr.io/openclaw/openclaw:${OPENCLAW_VERSION}
   ```
   The `ARG` must sit **above** `FROM` (only ARGs declared before the first `FROM` are usable in
   it). The `2026.7.1` default keeps a bare `docker build .` (no compose) working. Rewrite the
   header comment block ([Dockerfile:11-19](Dockerfile#L11-L19)): drop the "bump both together"
   ritual (now impossible to violate — one value) and the `:2026.6.11` example tag; state that the
   version comes from `OPENCLAW_VERSION` and the tag from `OPENCLAW_IMAGE`, both in `.env`.

5. **Docs** — replace every remaining literal with the variable form or the resolved `2026.7.1`:
   - [DEPLOYMENT.md:22,54,249,393,844](DEPLOYMENT.md#L22) — image/tag mentions → reference
     `OPENCLAW_VERSION` and show `2026.7.1`; the "Updating the image version" section becomes
     "edit `OPENCLAW_VERSION` in `.env`, then `docker compose build && docker compose up -d`".
   - [AGENTS-DEPS-SPEC.md:10,276,419](AGENTS-DEPS-SPEC.md#L10) — the §9 Dockerfile sample must
     match the real one (ARG + `FROM ...:${OPENCLAW_VERSION}`, **and drop the phantom
     `PYTHONPATH=/opt/pyhook` line** — that approach was abandoned per its own §3.4). "Verified
     live" stamps → `2026.7.1`.
   - [AGENTS-PLUGINS.md:10,54,277,530,929](AGENTS-PLUGINS.md#L10) — "verified live against image
     `2026.6.11`" → `2026.7.1`.

**Acceptance:** `grep -rn '2026\.6\.11' --include='*.md' --include='*.yml' --include='Dockerfile'
--include='.env.example' .` (excluding `.openclaw-data`/`.agents-src`/`REVIEW.md`) returns
nothing; `docker compose config | grep image:` shows `openclaw-deploy-py:2026.7.1`; a fresh
`docker compose build` produces an image whose `org.opencontainers.image.version` label is
`2026.7.1`; `scripts/test-compiler.sh` → 24/24 (unaffected, but re-run on the rebuilt image).

## 5.2 Centralize the default model — one variable, set once, referenced everywhere

**Goal:** the model string lives in exactly one place a human edits; `setup.sh` sets it and every
doc mention derives from it. Target value: `anthropic/claude-sonnet-5`.

**Constraint (why not just `.env`):** the model is written into `openclaw.json` via
`config set agents.defaults.model.primary` at [setup.sh:177-179](setup.sh#L177-L179), not read at
container runtime from an env var. So `.env` is the wrong home — the single source is a **shell
variable at the top of `setup.sh`**, which is also the only place that actually *applies* it.

1. **`setup.sh`** — near the top (after the `log`/`fail` defs, ~line 15), add:
   ```bash
   # Single source of truth for the deployment's default model. Written into
   # openclaw.json (agents.defaults.model.primary) below. A plugged-in agent can
   # still override per-entry in agents.manifest.json5.
   DEFAULT_MODEL="anthropic/claude-sonnet-5"
   ```
   Then change [setup.sh:177-179](setup.sh#L177-L179) to interpolate it:
   ```bash
   log "Setting default model to ${DEFAULT_MODEL}"
   docker compose run --rm openclaw-cli config set \
     agents.defaults.model.primary "${DEFAULT_MODEL}"
   ```

2. **`agents.manifest.json5`** — sallie's `model:` ([:38](agents.manifest.json5#L38)) is already
   `anthropic/claude-sonnet-5`; keep it (it's now a commented example anyway, see §5.4). No change
   needed, but confirm it stays in sync with `DEFAULT_MODEL` — a per-agent override is legitimate,
   so this is a "should match unless intentionally different" not a hard invariant.

3. **Docs — fix every `sonnet-4-6` (all wrong, verification-breaking):**
   - [DEPLOYMENT.md:58](DEPLOYMENT.md#L58) "Default model: **`anthropic/claude-sonnet-5`**".
   - [DEPLOYMENT.md:151](DEPLOYMENT.md#L151) the `config set ...` example → `...sonnet-5`.
   - [DEPLOYMENT.md:196](DEPLOYMENT.md#L196) — **the unrunnable verify step**: "Look for `agent
     model: anthropic/claude-sonnet-5` in the logs".
   - [DEPLOYMENT.md:300-301](DEPLOYMENT.md#L300-L301) config-key examples → `...sonnet-5`.
   - [AGENTS-PLUGINS.md:167](AGENTS-PLUGINS.md#L167) the `model:` example comment → `sonnet-5`
     (or make it generic: `anthropic/claude-sonnet-5`).

**Acceptance:** `grep -rn 'sonnet-4-6' --include='*.md' --include='*.sh' --include='*.json5' .`
(excluding `REVIEW.md`) returns nothing; the DEPLOYMENT.md:196 log-line instruction now names the
string `setup.sh` actually sets; a fresh `./setup.sh` run's verify log shows
`agent model: anthropic/claude-sonnet-5`.

## 5.3 Ship the manifest as an echo-bot-only template

**Goal:** a fresh clone's `./setup.sh --sync-agents` demos echo-bot **offline**, with no private
Bitbucket/HubSpot prerequisites — matching DEPLOYMENT.md, README, and the manifest's own comments.

1. **`agents.manifest.json5`** — keep the echo-bot entry ([:27](agents.manifest.json5#L27)) live.
   Comment out the **entire** sallie block ([:36-54](agents.manifest.json5#L36-L54)) and the
   **entire** virginia block ([:65-81](agents.manifest.json5#L65-L81)) as worked examples. Resolve
   the self-contradiction the review flagged: sallie's "*Uncomment and pin a real ref to plug her
   in*" comment ([:33-34](agents.manifest.json5#L33-L34)) becomes true once she's commented; add
   the same "uncomment + pin a tag/SHA before enabling" note above virginia. When these are later
   re-enabled for a live deploy, pin them to tags/SHAs, not the current mutable branches
   (`chore/testing-standards-and-tests`, `feature/email_sub_agent`) — this closes review item 2.4.

2. **`README.md:9-16,194-196`** — currently says "three agents" and points at "sallie's
   commented-out entry". Align to: one live demo entry (echo-bot) + two commented worked examples.
   The "sallie's commented-out entry" phrasing ([README.md:194-196](README.md#L194-L196)) becomes
   **correct** once §5.3.1 lands — verify the wording matches (it references sallie specifically).

3. **`DEPLOYMENT.md:613,640,721`** — already say "one demo entry"; these become correct. Verify no
   nearby prose still implies the three-agent live set.

**Acceptance:** on a machine with **no** Bitbucket SSH key, `./setup.sh --sync-agents` completes
and demos echo-bot (does not abort on a git fetch); README and DEPLOYMENT agree on the entry count;
the manifest's inline comments describe the actual committed state.

## 5.4 Doc-drift fixes (§3 list, each a concrete edit)

These are the non-blocker drift items from §3, itemized for a single doc-sweep commit:

1. **Missing sync-owned key.** Add `cliBackends.claude-cli.reliability.watchdog.resume.noOutputTimeoutMs
   = 180000` ([manifest-compiler.js:600-604](scripts/lib/manifest-compiler.js#L600-L604)) to the
   "sync owns exactly this key set" tables in **AGENTS-PLUGINS.md:387-397** and
   **DEPLOYMENT.md:679-705**.
2. **Undocumented restart guard.** Document the busy-agent restart guard + `OPENCLAW_SYNC_FORCE_RESTART`
   ([sync-agents.sh:1009-1017](scripts/sync-agents.sh#L1009-L1017)) and correct **DEPLOYMENT.md**'s
   "the sync always restarts" to "restarts unless an agent has been running >90s; override with
   `OPENCLAW_SYNC_FORCE_RESTART=1`".
3. **Thinking-levels mismatch.** Either add `adaptive` to the persona's enumerated levels
   ([sync-agents.sh:884](scripts/sync-agents.sh#L884)) so it matches the validator's six
   ([manifest-compiler.js:51](scripts/lib/manifest-compiler.js#L51)), or drop `adaptive` from the
   validator. Recommend: list all six in the persona (the validator is the real contract).
4. **Dead `notes` field.** `notes` is accepted ([manifest-compiler.js:25](scripts/lib/manifest-compiler.js#L25),
   carried at [:306](scripts/lib/manifest-compiler.js#L306)) but never rendered. Either wire it
   into `coordinatorRoutingRows` ([:646-653](scripts/lib/manifest-compiler.js#L646-L653)) and the
   persona, or drop it from `PACKAGE_FIELDS`/`AGENT_FIELDS` and the carry. Recommend: drop it
   (smallest surface) unless there's a near-term use.
5. **Superseded investigation doc.** Add a clear "SUPERSEDED — see header" banner to the
   dispatch-then-poll body of **SPECIALIST-TIMEOUT-INVESTIGATION.md:126-141**, and fix the outdated
   Dockerfile sample in **AGENTS-DEPS-SPEC.md:275-288,460-461** (folded into §5.1.5 above).
6. **Smoke-test timeout disagreement.** Reconcile **README.md:88** (60s) vs **DEPLOYMENT.md:763**
   (120s) — pick one (recommend 120s, matches the real gateway `start_period` + margin) and make
   **DEPLOYMENT.md:86-87**'s "same verification" claim match `setup.sh`'s actual `SETUP_SCRIPT_OK`
   probe ([setup.sh:204](setup.sh#L204)) rather than implying a different check.
7. **Undocumented compose env vars.** Document `OPENCLAW_BRIDGE_PORT`, `OPENCLAW_MSTEAMS_PORT`,
   `OPENCLAW_TZ`, and the `OTEL_*`/`CLAUDE_WEB_*` block
   ([docker-compose.yml:40-51,76-77](docker-compose.yml#L40-L51)) — add them to `.env.example`
   (commented, with one-line explanations) and DEPLOYMENT.md's env reference.

## 5.5 Missing compiler tests (add to `manifest-compiler.test.js`)

The suite is 24 tests over `lintStatic`/`lintPostfetch`/`assemble` (all pure INPUT→output, run via
[test-compiler.sh](scripts/test-compiler.sh)). Add the following, using the existing
`baseManifestObj`/`pkgDoc` helpers and the `test(name, fn)` harness. Each maps to an untested branch
the review flagged.

1. **`looksLikeBranch` warning** ([manifest-compiler.js:176-180](scripts/lib/manifest-compiler.js#L176-L180)).
   Three cases through `lintStatic`/full `run`: `ref:"chore/foo"` → warning present;
   `ref:"v1.2.0"` and `ref:"a1b2c3d"` (short SHA) → **no** branch warning. Assert on the warnings
   array, not errors (it's non-fatal).
2. **Duplicate explicit id rejection** ([manifest-compiler.js:327-330](scripts/lib/manifest-compiler.js#L327-L330)).
   Two agents with the same `id:"dup"` → `lintStatic` returns `ok:false` with an error matching
   `/duplicate explicit id 'dup'/`.
3. **Duplicate *effective* id rejection** ([manifest-compiler.js:443-446](scripts/lib/manifest-compiler.js#L443-L446)).
   Two packages resolving to the same id via `openclaw.agent.json5` `id` (no manifest override) →
   `lintPostfetch` error matching `/duplicate effective id/`. (Distinct code path from #2.)
4. **Slug dedupe** ([manifest-compiler.js:163-171](scripts/lib/manifest-compiler.js#L163-L171)).
   Two local sources that slugify to the same base (e.g. `../foo/pkg` and `../bar/pkg`) → the
   second agent's `slug` becomes `pkg-2`. Assert on the parsed `agents[].slug` values.
5. **Foreign-agent detection** ([manifest-compiler.js:630-638](scripts/lib/manifest-compiler.js#L630-L638)).
   Call `assemble` with a `currentAgentsList` containing (a) a hand-added entry at a
   non-sync-owned `workspace` → appears in `foreignIds`; (b) an entry at the sync-owned path
   `/home/node/.openclaw/agents/<id>/workspace` not in the new list → **absent** from `foreignIds`
   (the idempotent-drop clause); (c) the coordinator id → always absent.
6. **`env:{}` blanks a package request** (twin of the existing `system:{}` test at
   [test.js:109](scripts/lib/manifest-compiler.test.js#L109)). Package declares
   `env:{required:["X"]}`; manifest entry sets `env:{}` → effective env is empty (the package
   request is dropped, not merged). Mirror the existing system-override assertions.
7. **`disableSkills`/`skillDirsToSkip` filtering** ([manifest-compiler.js:458+](scripts/lib/manifest-compiler.js#L458)).
   Package with a skill allowlist + `disableSkills:["foo"]` → `foo` removed from the effective
   allowlist; an omitted allowlist stays omitted (assert both branches of the comment at :458-459).
8. **`timeoutMs` type-check (currently silent coercion).** This is a **code fix + test**, not just
   a test: `timeoutMs` is never validated, so a string flows through
   `Math.ceil(a.timeoutMs/1000)` ([manifest-compiler.js:536](scripts/lib/manifest-compiler.js#L536))
   and either `NaN`s or string-coerces. Add a validation in `parseManifest` (near the other
   per-entry field checks, ~[:318](scripts/lib/manifest-compiler.js#L318)): if `timeoutMs` is
   present and not a positive finite number, push an error. Then test: `timeoutMs:"600000"` →
   `ok:false` with an error matching `/timeoutMs/`.

**Acceptance:** `bash scripts/test-compiler.sh` → 32/32 (24 existing + 8 new) inside the rebuilt
`2026.7.1` image. Test #8 also proves the new type guard.

## 5.6 Suggested commit sequence

1. `chore: centralize OpenClaw version via OPENCLAW_VERSION` (§5.1) — Dockerfile ARG, compose
   build.args, `.env.example`, setup.sh required-var, doc literals. Rebuild + re-verify.
2. `docs+setup: centralize default model on claude-sonnet-5` (§5.2).
3. `chore: ship echo-bot-only template manifest` (§5.3) — comment sallie/virginia, fix README.
4. `docs: close doc-drift list` (§5.4).
5. `test: cover foreign-agent, dedupe, dup-id, env-blank, looksLikeBranch, timeoutMs` + the
   `timeoutMs` type guard (§5.5).

Run `bash scripts/test-compiler.sh` and `./setup.sh` (through its verify step) after commits 1 and
5; both must be green on the `2026.7.1` image before the first VPS sync.
