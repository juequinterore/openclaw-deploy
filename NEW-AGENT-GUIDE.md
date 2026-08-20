# How to build a new agent for this deployment

A practical guide for authoring an **agent package** that `./setup.sh
--sync-agents` in this repo can plug in. This is the author-facing companion to
`spec/AGENTS-PLUGINS.md` (the full design spec, and the authority whenever the two
disagree) — section references like §7.1 point there.

The one-sentence version: **your agent is a git repo containing a
`workspace/` directory of persona/prompt files plus an
`openclaw.agent.json5` at the root describing what it needs.** The deployment
clones it at a pinned ref, copies `workspace/` onto the box, installs the
dependencies it finds, and writes a config entry for it.

---

## 1. Minimum viable package

Two files. That is genuinely all that is required:

```
my-agent/
├─ openclaw.agent.json5      # self-description (id, role, tools, env…)
└─ workspace/
   └─ AGENTS.md              # REQUIRED — the agent's operating instructions
```

`workspace/AGENTS.md` is the only file the sync hard-requires (§4.2 phase-2
lint aborts without it). Everything else is optional.

A realistic package:

```
my-agent/
├─ openclaw.agent.json5      # id, name, role, tools, model, skills, identity, env, system
├─ README.md                 # for humans reviewing/pinning the agent — NOT copied to the box
├─ .gitignore                # see §5 below — mandatory in practice
└─ workspace/                # <- ONLY this directory is copied to the deployment
   ├─ AGENTS.md              # REQUIRED: operating manual, workflows, safety rules
   ├─ SOUL.md                # optional: persona/voice, injected every session
   ├─ USER.md                # optional: notes about the human/operator, one-time setup
   ├─ TOOLS.md               # optional: local tool notes
   ├─ IDENTITY.md            # optional: name/vibe/emoji
   ├─ HEARTBEAT.md           # optional: what to do on a heartbeat poll
   ├─ MEMORY.md              # optional SEED memory (never overwritten after first sync — §9)
   ├─ skills/                # optional workspace skills (SKILL.md packs)
   ├─ tools/                 # optional agent-owned scripts (its own CLI)
   ├─ package.json + package-lock.json   # optional npm deps (§7.1) — LOCKFILE REQUIRED
   ├─ pyproject.toml         # optional Python deps (§7.3) — lock preferred, not required
   └─ data/ templates/       # optional working data shipped with the agent
```

### The `workspace/` boundary is the single most important rule

Only `workspace/` is copied to the deployment. The repo's `.git/`,
`README.md`, `Dockerfile`, `specs/`, and `openclaw.agent.json5` itself are
**not** dragged into the agent's runtime `cwd` (§6 step 2).

`workspace/` becomes the agent's tool working directory
(`/home/node/.openclaw/agents/<id>/workspace` in the container). So:

- every path in your `AGENTS.md` should be **relative to `workspace/`**
- anything the agent needs at runtime must live *inside* `workspace/`
- anything that is documentation for *humans* belongs *outside* it

If you are adapting an existing repo that wasn't built this way, the migration
is usually: move the agent-facing files into a new `workspace/` subdirectory
and add `openclaw.agent.json5` at the root. Both real agents in this
deployment (`penny`, `virginia`) were restructured exactly that way.

---

## 2. `openclaw.agent.json5` — the self-description

Lives at the **repo root**, not in `workspace/`. JSON5, so comments and
trailing commas are fine.

**It is a request, not a grant.** The deployment can override or subtract any
field (§10). Don't expect anything here to be honored verbatim.

```json5
{
  id:    "billing",                                // stable id; the only field that really matters
  name:  "💳 Billing",                              // display name; leading emoji auto-derives identity
  role:  "Invoices, refunds, payment disputes.",   // ONE line — this is your routing advert
  tools: { profile: "coding" },                    // messaging | coding | full
  model: "anthropic/claude-sonnet-5",              // optional; else inherits the deploy default
  skills: ["invoice-lookup"],                      // per-agent allowlist — REPLACES defaults, see below
  identity: { name: "Billing", emoji: "💳" },       // drives @mentions + ack reaction
  env: {                                           // env var NAMES only, never values (§7.2)
    required: ["BILLING_API_TOKEN"],               // missing/empty at sync time → sync ABORTS
    optional: ["TAVILY_API_KEY"],                  // missing → warning
  },
  system: { apt: ["poppler-utils"] },              // OS packages — a request, gated by the deployer (§7.4)
  notes: "Free-form prose for reviewers. Accepted and ignored by the compiler.",
}
```

### The complete closed field set

The compiler rejects unknown fields with a hard error naming the field
(`scripts/lib/manifest-compiler.js`, `PACKAGE_FIELDS`). A typo does not
silently do nothing — it aborts the sync. Exactly these are valid in
`openclaw.agent.json5`:

| Field | Type | Notes |
|---|---|---|
| `id` | string | `^[a-z0-9][a-z0-9_-]*$`. Embedded in session keys and paths. **The one field you should always set.** |
| `name` | string | Display name. A leading emoji (`"💸 Penny"`) auto-derives `{emoji, name}` if `identity` is omitted. |
| `role` | string | One line. Becomes the coordinator's routing table row — see §3. |
| `tools` | object | `{ profile, alsoAllow }` only. |
| `model` | string | e.g. `anthropic/claude-sonnet-5`. |
| `skills` | string[] | Allowlist that **fully replaces** deployment defaults — omit unless you mean it. |
| `identity` | object | `{ name, theme, emoji, avatar }` only. |
| `env` | object | `{ required, optional }` — **names only**. |
| `system` | object | `{ apt, playwrightBrowsers }` only. |
| `notes` | string | Free-form; documentation only. |

Deploy-only fields (`source`, `ref`, `enabled`, `timeoutMs`, `taskHint`,
`dispatch`, `thinking`, `disableSkills`, `denyTools`, `routeHint`,
`allowInstallScripts`, `allowSystemDeps`) are **not** valid here — they belong
in the deployment's `agents.manifest.json5`. Putting them in your package is an
error. That split is deliberate: `allowInstallScripts` and `allowSystemDeps` are
security decisions the box's owner makes, not requests an agent repo can make
for itself.

### Two things that surprise people

**`skills` fully replaces, it does not merge.** If you set `skills: ["foo"]`,
the agent gets *only* `foo` and loses every deployment default. Omit the field
entirely unless you specifically want a restrictive allowlist.

**`tools.alsoAllow` merges; a bare `allow` would replace.** Your package can
request `{ profile: "coding", alsoAllow: ["message"] }` and get the coding
toolset *plus* `message`. There is no `allow` field available to packages, on
purpose.

### Shipping no `openclaw.agent.json5` at all (Model B)

A repo that is "just a `workspace/`" still works — the deployer declares
`id`/`name`/`role`/`tools` inline in the manifest instead. Prefer shipping the
file: it keeps your agent self-describing, and it means the deployer doesn't
have to re-derive your requirements by reading your code.

---

## 3. What your agent actually needs to *support*

This is the part that isn't obvious from the file layout. Your agent runs as
one of several agents behind a **coordinator** (or, if it is the only agent, in
**direct mode** talking to users directly). Both modes impose requirements.

### 3.1 It must be dispatchable as a one-shot background job

The default dispatch mode is `spawn` (§8): the coordinator calls
`sessions_spawn` with a task string and ends its turn. Your agent gets **one
task, executes it to completion, and produces one final reply**. The completion
event carries your reply back.

Consequences you must design for:

- **No clarifying round-trips.** By default `maxPingPongTurns: 0`. You cannot
  ask the user a question mid-task and expect an answer. Make a reasonable
  assumption, state it in your reply, and finish. If your work genuinely
  requires dialogue, ask the deployer for `dispatch: "send"` — but that mode has
  a ~30s synchronous window and no background delivery, so it is only for fast
  responders.
- **Your final reply is the deliverable.** It is relayed to the user, possibly
  verbatim. Don't end with "let me know if you want me to proceed" — there is no
  one listening in that turn.
- **You may be given concurrent work.** Another run of your own agent may be
  in flight with a different subject. Never resume, complete, or deliver
  another job's in-progress artifacts just because you found them in your
  `outputs/`. Scope every run to the subject named in *this* task.
- **Long jobs are fine** — the deployer sets `timeoutMs` for you (Penny: 15
  min, Virginia: 25 min) — but tell the deployer your realistic ceiling so they
  can pin it.

### 3.2 It must attach its own deliverables, or name them for the coordinator

If your agent produces files (PDFs, reports, CSVs), a text-only reply is not a
finished job. The convention (§8's "Completion events"):

- Emit each user-facing file as a **plain `MEDIA:<absolute path>` line** in
  your final reply. The coordinator converts every such line into a file
  attachment on the message it sends to the user.
- Name the files in your prose too, so the reply stands alone.

Two hard-won caveats:

- **Cross-workspace media may not be readable.** A provider's local-media
  policy may not let the coordinator read *another* agent's workspace. The
  working pattern (Virginia's) is to copy deliverables into the coordinator's
  `workspace/deliveries/<slug>/<stamp>/` and emit *those* absolute paths.
- **In direct mode there is no coordinator to attach for you.** You need the
  `message` tool yourself, and you need to know the attachment convention —
  which must be written in **your own `workspace/AGENTS.md`**, because the
  deployment cannot inject instructions into your workspace. This exact gap bit
  Penny in production: she was granted `message` but her replies still only
  named paths, because her package never taught her to attach.

### 3.3 Its safety rules must live in `workspace/AGENTS.md`

If your agent can do something irreversible — record a payment, send an email,
delete data — the gate protecting it **must be enforced in your own
`AGENTS.md`**, which is read every session in every mode.

A deployer *can* add a `taskHint` in the manifest that gets appended to every
dispatched task. But that hint is injected **by the router**, so it silently
stops being applied in direct mode (§8.1). Treating a manifest `taskHint` as
your safety mechanism means your write gate disappears the moment the
deployment drops to one agent. Belt-and-braces is right; braces-only is not.

Penny's model is the reference: an explicit `--approve` / `--force-review`
flag requirement, default-read-only, documented at length in her
`workspace/AGENTS.md` — with the manifest `taskHint` as a redundant second
copy.

### 3.4 It must tolerate a shared, non-isolated environment

- **One container, one `.env`, one Claude CLI login** for all agents. Any
  agent's code can read every variable in the process env (§7.2's known
  limitation). **Namespace your env var names** (`BILLING_API_TOKEN`, not
  `API_TOKEN`) — a collision with another agent is a real failure mode, and the
  convention is the only defense.
- **Python deps are isolated per agent** (`workspace/.python-site`, §7.3), so
  conflicting pins between agents are fine.
- **npm deps are per-`package.json`**, installed in place.
- **Your workspace is yours**, but it is not a security sandbox.

### 3.5 It must survive re-sync

A re-sync is a **mirror copy with deletes** (§6). Files that vanished from your
package at the new ref are deleted from the box. Files you create at runtime in
paths your package doesn't ship are wiped — **except** the protected set,
which the sync never deletes or overwrites:

```
MEMORY.md   outputs/   memory/   sessions/
openclaw-workspace-state.json   .openclaw/   *.sqlite*
```

So: **runtime state goes in `outputs/`** (or a path you persuade the deployer
to protect), never in an arbitrary directory. Penny's QuickBooks OAuth token is
a good study — it persists at `workspace/.quickbooks/tokens.json` via a
configurable `QBO_TOKEN_PATH`, and her `USER.md` documents the one-time
bootstrap, because a re-sync would otherwise cost the operator a manual
re-auth.

Also: `node_modules/` and `.python-site/` are **wiped and reinstalled** on
every sync. Never commit them, never rely on their contents surviving.

### 3.6 Speaking unprompted (heartbeat delivery)

If the deployer enables `heartbeat` on your agent's manifest entry, the
gateway wakes you on a schedule with no human message first. The **entire**
contract, for every agent, is this:

1. Nothing worth saying? Reply exactly `HEARTBEAT_OK` (optionally with a
   little extra text, up to the deployer's `ackMaxChars`). This is **silent**
   — nothing is posted anywhere.
2. Something worth saying? **Return it as your reply, verbatim.** The runtime
   delivers whatever you reply — anything other than `HEARTBEAT_OK` — to the
   destination the deployer configured. There is no channel SDK to call and no
   separate "post" step.
3. Attachments follow the same `MEDIA:<absolute path>` convention as §3.2, via
   the `message` tool (the deployer must grant it — `alsoAllow: ["message"]`
   — for this to work).
4. **Never** hand-roll your own delivery: no per-agent bot token, no direct
   channel API call, no reading `heartbeat.to`/`target` (you can't — that's
   deploy-side config, not something your prompt sees).

Design your `HEARTBEAT.md` (read every heartbeat poll, same as `AGENTS.md` is
read every session) around this: state clearly what "nothing to report" looks
like for your domain, and what a worth-reporting finding looks like, so the
model can pick `HEARTBEAT_OK` vs. a real reply consistently. If your agent
also has a fallback path for when delivery isn't configured (e.g. logging to
`memory/daily/*.md` under an `[UNDELIVERED]` marker), keep it — the reply-based
path above may still land you in the fallback if the deployer hasn't enabled
`heartbeat` on your entry, and both should degrade gracefully into each other.

Whether `heartbeat` is even enabled, and where it delivers, is entirely the
deployer's call (`agents.manifest.json5`, deploy-only field) — your package
cannot request or configure it. See `spec/AGENTS-PLUGINS.md` for the full field
reference if you're curious what the deployer is choosing between.

---

## 4. Dependencies

You do **not** declare npm/Python packages in `openclaw.agent.json5`. The sync
auto-extracts them from the standard manifests you already ship.

### npm (§7.1)

For every `package.json` under `workspace/` that sits next to a lockfile:

```sh
npm ci --include=dev --ignore-scripts --no-audit --no-fund
```

- **A committed `package-lock.json` is REQUIRED** when you declare any
  dependencies. No lockfile + deps = hard error. There is no `npm install`
  fallback.
- A `package.json` with **no** deps (e.g. a workspace-root file holding only
  orchestration `scripts`) is skipped — no lockfile needed.
- **Keep `tsx`/`typescript` in `devDependencies`** and they will be installed:
  `--include=dev` is passed explicitly because the image runs
  `NODE_ENV=production`. Running TypeScript directly via `tsx` with no build
  step is a supported, proven pattern (Penny does exactly this — `npx tsx
  <package>/src/cli.ts`).
- **Lifecycle scripts are OFF** (`--ignore-scripts`). If you need a
  `postinstall` (native addon build), you are asking the deployer to set
  `allowInstallScripts: true` — flag it prominently in your README, and prefer
  designs that don't need it.

### Python (§7.3)

A directory is a Python project if it has a `pyproject.toml` with non-empty
`[project].dependencies`, or a `requirements*.txt` with real requirement lines.

- **`pyproject.toml` wins.** Where it exists, it is the *sole* dependency
  source for that directory; a sibling `requirements.txt` is treated as
  dev/test convenience and not parsed for runtime deps.
- **A pinned lock is preferred but not required.** Ship
  `requirements.lock`/fully-pinned `requirements.txt` (from `pip freeze` /
  `pip-compile` / `uv pip compile`) and the install is reproducible with the
  resolver off. Ship only ranges and the sync resolves at sync time and warns.
  `uv.lock` / `poetry.lock` / `Pipfile.lock` are **not** parsed as locks.
- Installed to `workspace/.python-site` via `pip install --target
  --only-binary=:all:`. **Wheels only** by default — a dep with no wheel needs
  `allowInstallScripts: true`.
- Resolved at runtime by a cwd-walking import hook baked into the image. No
  venv to activate; `python` is on `PATH` and your `.python-site` is found by
  walking up from your `cwd`. Don't rely on `PYTHONPATH` — OpenClaw's exec tool
  doesn't propagate it.
- Editable self-references (`.`, `-e .`) are never treated as runtime deps.

### OS-level (§7.4)

OS packages can't be installed into a workspace mount — they're image layers.

- `system: { apt: [...] }` is a **request**, honored only if the deployer sets
  `allowSystemDeps: true`.
- **The sync never builds an image.** It validates the running image and, on a
  miss, **aborts** printing the exact `Dockerfile` lines to append. The deployer
  appends, rebuilds, re-syncs. Expect this friction and warn about it in your
  README.
- **Playwright is auto-derived**: if `playwright` appears in your extracted
  Python deps, `["chromium"]` is derived for you. Don't hand-declare
  `playwrightBrowsers` unless you need a different browser set (or `[]` to opt
  out). Virginia relies on exactly this.

---

## 5. What your package must NOT contain

This `.gitignore` belongs in every agent repo (§3.2):

```gitignore
# OpenClaw runtime/state byproducts — never commit these.
openclaw-workspace-state.json
memory/                 # runtime daily memory logs (a MEMORY.md seed is fine)
sessions/
agent/                  # per-agent runtime state (auth, sqlite, codex-home)
.openclaw/
*.sqlite  *.sqlite-shm  *.sqlite-wal
# Sync-generated per-agent Python site — wiped and reinstalled every sync.
.python-site/
# Secrets: agents receive credentials from the DEPLOYMENT's .env at runtime.
.env
```

**A `.env` anywhere in `workspace/` is a hard sync failure** — the sync copies
nothing and aborts (§4.2, §10). Ship `.env.example` instead, and declare the
names in `env.required`/`env.optional`.

`MEMORY.md` vs `memory/`: `MEMORY.md` is a **seed** you may ship (durable facts
the agent should start life knowing), copied only if the workspace has no
`MEMORY.md` yet. The `memory/YYYY-MM-DD.md` daily logs are runtime output —
gitignore them. Memory is never written back to your repo.

---

## 6. Writing `workspace/AGENTS.md`

This is your agent's complete operating manual, injected as "Project Context"
at the start of every session. It is also, per §10, **a prompt executed under
the deployment's authority** — a reviewer will read it like a dependency they
audit. Write it accordingly.

What earns its place, based on the two production agents here:

1. **Who the agent is and what it owns**, in two or three sentences.
2. **How to invoke its tools** — exact commands, relative to `workspace/`.
   Penny: "There is no build step. Every package runs via `tsx`, from this
   directory (`workspace/`, your `cwd`): `npx tsx <package>/src/cli.ts …`".
3. **The workflows**, named and numbered, so a `taskHint` can say "run
   Workflow A".
4. **Safety rules for every irreversible action** — see §3.3. Non-negotiable
   for write-capable agents.
5. **Deliverable requirements** — which files constitute a finished job, and
   the `MEDIA:` attachment convention (§3.2).
6. **Graceful degradation** — what still works when an `optional` env var is
   absent. Virginia falls back from Tavily to WebSearch/WebFetch.

Keep deep reference material in a separate file the agent reads on demand
(Penny: `docs/CLI_REFERENCE.md`, explicitly "only when you are about to invoke
a specific CLI") so the always-injected context stays small.

---

## 7. Local development loop

You don't need to push to test. Point the manifest at a local path:

```json5
{ source: "../my-wip-agent", ref: null, id: "wip" }
```

`ref: null` is allowed **only** for local paths. The sync mirror-copies
directly from the directory, so the loop is: edit → `./setup.sh --sync-agents`
→ test. Note the sync **restarts the gateway**, interrupting live sessions —
fine locally, but on a box serving real traffic, sync during a quiet window.

The smallest possible thing that works is
[examples/agents/echo-bot](examples/agents/echo-bot/) — an
`openclaw.agent.json5` plus a two-line `workspace/AGENTS.md`. Copy it and grow.

Before you hand the package to a deployer, check `scripts/verify-linux.sh` if
you touched anything ownership-sensitive: the container runs as uid 1000 and
several bugs in this repo's history only reproduced on a Linux VPS, never on
macOS.

---

## 8. Handing it to the deployer

The deployer adds one entry to `agents.manifest.json5` and runs `./setup.sh
--sync-agents`. What they need from you:

- **The repo URL and a ref to pin** — a **tag or SHA**, not a branch. A branch
  pin lints as a warning because a careless upstream push changes what runs
  under their Claude login.
- **The env var names** — ideally already in your `env` block, so the sync
  validates them instead of failing at runtime.
- **A realistic `timeoutMs`** — your worst-case wall clock, not your median.
- **Whether you need `dispatch: "send"`** (fast, stateful, sub-30s) rather
  than the default `spawn`. Default to `spawn`.
- **Whether you need `allowInstallScripts` / `allowSystemDeps`**, and why.
  These are security asks; justify them.
- **Any one-time bootstrap** (an OAuth login, a credential seed) — document it
  in `workspace/USER.md`, like Penny's QuickBooks auth step.

Then the sync will, in order: lint your manifest entry statically → clone at
your ref → lint your package (required `AGENTS.md`, closed field set, no
`.env`, no duplicate/reserved id) → validate env names against the deployment's
`.env` → mirror-copy `workspace/` → install npm/Python deps in-image →
validate OS deps against the running image → assemble `agents.list` and patch
`openclaw.json` → restart the gateway → run a headless smoke check against
your agent id. **Any failure rolls the config back.**

Reserved ids: you cannot claim the coordinator's id (`main` by default).

---

## 9. Checklist

Package shape:

- [ ] `openclaw.agent.json5` at the repo root, with a stable `id` matching `^[a-z0-9][a-z0-9_-]*$`
- [ ] Only closed-set fields in it (`id name role tools model skills identity env system notes`)
- [ ] `workspace/AGENTS.md` exists and is a complete operating manual
- [ ] Everything the agent needs at runtime is *inside* `workspace/`; human docs are *outside*
- [ ] All paths in `AGENTS.md` are relative to `workspace/`
- [ ] `role` is one line that reads as a routing advert
- [ ] `.gitignore` covers runtime state, `.python-site/`, `node_modules/`, and `.env`
- [ ] No `.env` anywhere in `workspace/` (ship `.env.example`)

Dependencies:

- [ ] `package-lock.json` committed next to every `package.json` that declares deps
- [ ] `tsx`/`typescript` in `devDependencies` if you run TS directly
- [ ] Python deps in `pyproject.toml`; a pinned lock if reproducibility matters
- [ ] No `postinstall` requirement, or it's flagged loudly in the README
- [ ] OS deps declared in `system.apt`, and the README warns about the rebuild cycle

Behavior:

- [ ] Works as a one-shot background job: no mid-task clarifying questions
- [ ] Final reply is self-contained and names every deliverable
- [ ] `MEDIA:<absolute path>` lines emitted for every user-facing file
- [ ] Scopes each run to the subject in *this* task; never adopts another run's artifacts
- [ ] Write/irreversible actions gated in `workspace/AGENTS.md`, not only via a manifest `taskHint`
- [ ] Env var names namespaced to avoid collisions with other agents
- [ ] Runtime state lives in `outputs/` (or another protected path); survives a mirror re-sync
- [ ] Degrades sensibly when `optional` env vars are absent
- [ ] If `HEARTBEAT.md` exists: replies `HEARTBEAT_OK` when there's nothing to report, or its real finding verbatim otherwise — never a hand-rolled delivery call

Handoff:

- [ ] A tag or SHA to pin (not a branch)
- [ ] A realistic worst-case `timeoutMs`
- [ ] One-time bootstrap steps in `workspace/USER.md`

---

## Reference

| Document | What it covers |
|---|---|
| `spec/AGENTS-PLUGINS.md` | The full contract. Authoritative. |
| `spec/AGENTS-DEPS-SPEC.md` | Dependency handling design + live verification |
| `scripts/lib/manifest-compiler.js` | The actual validator — ground truth for field sets |
| `examples/agents/echo-bot/` | Minimal reference package |
| `agents.manifest.json5` | The deployment side, with heavily annotated real examples |
| `DEPLOYMENT.md` | VPS/Slack deployment, git auth for private agent repos |
