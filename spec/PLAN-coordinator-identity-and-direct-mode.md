# Plan — Coordinator persona + single-agent direct mode

Two related changes to `agents.manifest.json5` + the sync:

- **Feature A — Coordinator persona.** Make the coordinator's identity (name,
  emoji, avatar) and soul manifest-defined and sync-owned, instead of
  `null` in config plus an untouched stock `SOUL.md`/`IDENTITY.md`.
- **Feature B — Direct mode.** When exactly one agent is enabled, optionally
  drop the coordinator and let that agent talk to users directly.

Both are additive and default to today's behaviour except where noted
(Feature A changes `agents.list[0]` for existing deployments — see A.6).

---

## 0. Why (grounded findings)

Verified against this repo and the live config at
`.openclaw-data/config/openclaw.json`:

```json
{ "id": "main",   "name": null,          "identity": null }
{ "id": "penny",  "name": "💸 Penny",    "identity": { "emoji": "💸" } }
```

1. **`coordinator.name` never reaches config.** It is consumed for exactly one
   thing — the H1 of the generated `AGENTS.md`
   (`scripts/sync-agents.sh:864`). `assemble()` sets `name`/`identity` on
   specialist entries (`manifest-compiler.js:585-590`) but never on
   `coordinatorEntry` (`:545`). `COORDINATOR_FIELDS` doesn't even allow an
   `identity` key.

2. **This is functional, not cosmetic.** Per
   `docs.openclaw.ai/gateway/config-agents`:
   - `identity.emoji` → default **`ackReaction`**
   - `identity.name` → default **`mentionPatterns`** (`@Name`)

   A nameless `main` therefore has no mention pattern and no ack reaction —
   on Slack (this deployment's surface) it cannot be reliably @-mentioned by
   name in a group room, and `requireMention` rooms have nothing to match.

3. **The coordinator's soul is the stock upstream scaffold.** `SOUL.md`,
   `IDENTITY.md`, `USER.md`, `TOOLS.md`, `BOOTSTRAP.md`, `HEARTBEAT.md` in
   `main`'s workspace are untouched by the sync. `IDENTITY.md` still contains
   the literal placeholders (`**Name:** _(pick something you like)_`), and per
   `docs.openclaw.ai/reference/templates/IDENTITY` placeholder text is
   **ignored, not saved** — which is exactly why `identity` is `null`.

4. **The stock soul contradicts the generated `AGENTS.md`.** `main` boots with
   "You're not a chatbot. You're becoming someone… Have opinions" *and* "You
   are a thin router… you NEVER do specialist work." A purpose-written
   coordinator soul should reduce the editorializing that the generated
   `AGENTS.md` already spends many lines defending against ("never predict,
   preview, or restate the expected result").

5. **The soul is injected every session**, same weight as `AGENTS.md`
   (`docs.openclaw.ai/concepts/soul`: "OpenClaw injects it into normal
   sessions, so it carries real weight"). It is not optional decoration.

6. **All traffic reaches the coordinator** because `coordinatorEntry` is
   `agents.list[0]` with `default: true` and this deployment sets **no
   top-level `bindings`** (verified absent). There is no manifest switch to
   skip the coordinator, even with a single specialist.

7. **`openclaw agents set-identity` exists** and is the first-class path:
   `--agent <id> --from-identity` reads `IDENTITY.md` at the workspace root
   and writes `name`/`theme`/`emoji`/`avatar` into `agents.list[].identity`.
   **Unverified against the pinned image** (`OPENCLAW_VERSION=2026.7.1`) —
   Docker was not running. See A.3 for why the plan does not depend on it.

---

## Feature A — Coordinator identity + soul

### A.1 Manifest surface

Extend `COORDINATOR_FIELDS` (today: `{id, name, maxPingPongTurns,
defaultTimeoutMs}`) with `identity` and `soul`:

```json5
coordinator: {
  id: "main",
  name: "🧭 Front Desk",
  identity: {
    name: "Front Desk",          // → mentionPatterns "@Front Desk"
    emoji: "🧭",                 // → ackReaction
    avatar: "avatars/front-desk.png",   // workspace-relative, ≤2MB | http(s) | data:
    theme: "…",                  // optional; Theme > Creature > Vibe upstream
  },
  soul: {
    // Structured prose-free knobs (recommended). Rendered into SOUL.md.
    role: "the front desk of a specialist team",
    tone: ["terse", "factual", "no filler"],
    principles: [
      "You are a router. Relay, never author.",
      "Never predict or preview what a specialist will say.",
    ],
    boundaries: ["Never invent a specialist's answer."],
    // Escape hatch for real prose — repo-relative path, wins over the fields
    // above if both are given (and warns).
    // file: "coordinator/SOUL.md",
  },
}
```

**Why structured fields + an optional `file`, rather than one prose string:**
a soul is multi-paragraph prose, and a JSON5 string forces `\n` escaping, kills
syntax highlighting, and makes a one-sentence tweak an unreadable diff — in a
manifest that is deliberately a heavily-commented teaching document. The
structured fields cover the declarative parts (and let the sync keep them
consistent with routing behaviour it already knows about); `soul.file` covers
genuine prose while staying manifest-declared and version-controlled.

Defaults: if `coordinator.soul` is omitted entirely, the sync generates a
**default router soul** from a built-in template (§A.2) — so every deployment
gets a coherent coordinator soul rather than the contradictory stock one.
If `coordinator.identity` is omitted, derive `identity.name`/`emoji` from
`coordinator.name` by splitting a leading emoji (`"🧭 Front Desk"` →
`{emoji: "🧭", name: "Front Desk"}`) so existing deployments improve with no
manifest edit.

### A.1b Locked persona content (owner-approved)

Ship these as the manifest defaults, so a deployment that sets nothing still
gets a coherent coordinator:

| Field | Value |
|---|---|
| `coordinator.name` | `"🧭 Front Desk"` (config `name`, and AGENTS.md H1) |
| `identity.name` | `"Front Desk"` → mention pattern `@Front Desk` |
| `identity.emoji` | `"🧭"` → `ackReaction` |
| `identity.avatar` | unset by default (opt-in; see §A.4b) |
| `identity.theme` | unset |

Owner confirmed `@Front Desk` is the intended Slack mention name and accepted
the mention/ack behaviour change (§A.6).

Default soul (used when `coordinator.soul` is omitted), rendered by the
built-in template — deliberately narrow, and written to *reinforce* the
generated `AGENTS.md` rather than contradict it (finding §0.4):

- **role**: "the front desk of a specialist team"
- **tone**: terse, factual, no filler, no hedging
- **principles**:
  - "You are a router. You relay; you never author."
  - "Never predict, preview, or restate what a specialist will say."
  - "Attribute every relayed answer to the specialist that produced it."
  - "If no specialist matches, say so plainly and ask — never improvise."
- **boundaries**:
  - "Never invent, paraphrase from memory, or summarize away a specialist's
    answer."
  - "Never answer a specialist's domain question yourself, even when you know
    the answer."

### A.2 Sync-owned files

Extend `sync-agents.sh` §6 (which today writes only `AGENTS.md`) to also write,
into `$WORKSPACE_DIR`:

- **`SOUL.md`** — generated, with the same `<!-- GENERATED … do not hand-edit -->`
  banner as `AGENTS.md`. Rendered from `coordinator.soul` fields, or copied
  verbatim from `coordinator.soul.file`, or the built-in default template.
- **`IDENTITY.md`** — generated in the upstream `- Label: value` format
  (`- Name: …`, `- Emoji: …`, `- Avatar: …`, `- Theme: …`) so it agrees with
  config and so `set-identity --from-identity` stays usable by hand.

Both go inside the existing `trap 'rollback …' ERR` post-patch block and are
covered by the existing Linux `chown 1000:1000` step at the end of §6.

**Exact rendered output** (so the implementation and tests agree on the text).
`SOUL.md` from the default soul:

```markdown
<!-- GENERATED by `setup.sh --sync-agents` from agents.manifest.json5.
     Do not hand-edit: the next sync overwrites this file.
     To change this persona, edit `coordinator.soul` in the manifest
     (or point `coordinator.soul.file` at a prose file) and re-sync. -->
# SOUL.md — who you are

You are the front desk of a specialist team.

## Voice

Terse, factual, no filler, no hedging.

## Principles

- You are a router. You relay; you never author.
- Never predict, preview, or restate what a specialist will say.
- Attribute every relayed answer to the specialist that produced it.
- If no specialist matches, say so plainly and ask — never improvise.

## Boundaries

- Never invent, paraphrase from memory, or summarize away a specialist's answer.
- Never answer a specialist's domain question yourself, even when you know the answer.
```

`IDENTITY.md` (upstream `- Label: value` format, unset fields **omitted** —
never emit placeholder text, which upstream ignores):

```markdown
<!-- GENERATED … -->
# IDENTITY.md — who am I?

- Name: Front Desk
- Emoji: 🧭
```

When `coordinator.soul.file` is set, its content is copied **verbatim** with the
GENERATED banner prepended (the banner points at the source path instead of the
manifest field, so an editor knows where the real file lives).

**Ownership note (deliberate tradeoff):** sync-owning `SOUL.md` means the
coordinator can no longer durably self-edit its own soul — upstream's design
intent is a *living* document ("If you change this file, tell the user"). For
infrastructure that is the right call (confirmed with the owner: "For
coordinator, it's infrastructure"), and it fixes the real bug that these files
currently live untracked in `.openclaw-data/` and would be **silently lost on
any volume rebuild**. Scope this to the coordinator only — specialists keep
their own package-provided souls, untouched.

### A.3 Config

In `assemble()`, on `coordinatorEntry`:

```js
if (coordinator.name) coordinatorEntry.name = coordinator.name;
if (coordinator.identity) coordinatorEntry.identity = coordinator.identity;
```

This is the one change that actually fixes mentions and ack reactions. Write it
through the **existing `config patch --replace-path agents.list`** flow rather
than calling `agents set-identity`: the patch path is already proven,
transactional, and rollback-covered here, and `set-identity` is unverified on
the pinned image. Generating `IDENTITY.md` (§A.2) keeps the file consistent so
`set-identity --from-identity` remains available as a manual escape hatch —
but the sync does not depend on it. Verify with
`docker compose run --rm --no-deps --entrypoint node openclaw-cli dist/index.js agents --help`
and, if present, note it in docs as the by-hand alternative.

### A.4 Validation (`lintStatic`)

- `identity` must be a plain object; reuse the existing `IDENTITY_FIELDS`
  set (`{name, theme, emoji, avatar}`) via `unknownFieldErrors`.
- `identity.name`/`theme`/`emoji`/`avatar` must be non-empty strings.
- `soul` must be a plain object; new `COORDINATOR_SOUL_FIELDS` =
  `{role, tone, principles, boundaries, file}`.
- `tone`/`principles`/`boundaries` must be string arrays (reuse
  `isStringArray`).
- `soul.file` must be a non-empty string; **existence is checked in the shell**
  (the compiler is pure INPUT→output and does no I/O — consistent with how
  `hasAgentsMd` is passed in as a fact). Missing file ⇒ `fail` **before** any
  config write.
- Warn when `soul.file` is combined with the structured fields (file wins).
- Warn when a local `identity.avatar` (not `http(s)`/`data:`) does not exist in
  the workspace, since upstream enforces a 2 MB limit and no symlink escape.

### A.4b Prerequisite — a repo-tracked seed dir for coordinator assets

**Gap found during plan review.** There is nowhere in the repo for
`soul.file` or a local `identity.avatar` to live. `.gitignore` excludes
`.openclaw-data/` and `/.agents-src/`, and there is no existing seed/workspace
directory in the repo (only `examples/agents`, `slack/`, `pyhook/`). The
coordinator's workspace exists **only** inside the ignored
`.openclaw-data/workspace/`, resolved at runtime from the compose volume
(`sync-agents.sh:478`).

So Feature A needs a new tracked directory, e.g. `coordinator/`:

```
coordinator/
  SOUL.md                  # optional, referenced by soul.file
  avatars/front-desk.png   # optional, referenced by identity.avatar
```

The sync copies `identity.avatar` into `$WORKSPACE_DIR` (upstream resolves
avatars **workspace-relative**, with no symlink escape and a 2 MB limit for
local files), then writes the workspace-relative path into config. Without
this copy step a repo-relative avatar path would simply not resolve at
runtime. Prefer a `http(s)` URL avatar to skip the binary asset entirely.

### A.4c Confirmed: `name` and `identity.name` are complementary

Both verified as non-deprecated (`docs.openclaw.ai/gateway/config-agents`):
top-level `name` is a plain label used in routing/session contexts;
`identity.name` is the persona name that derives `mentionPatterns`. Set
**both** on `coordinatorEntry` — `name` from `coordinator.name`
(`"🧭 Front Desk"`, matching the specialist convention of an emoji-prefixed
label) and `identity.name` from `coordinator.identity.name` (`"Front Desk"`,
clean for `@`-mentions).

Also confirmed: the canonical config key is **`agents.list`**, not
`agents.entries` — the docs use "entries" only conceptually, and the live
config has `list`. The existing `--replace-path agents.list` is correct; no
change needed.

### A.5 Interaction with Feature B

In direct mode there is no coordinator, so `coordinator.identity`/`soul` are
inert. `lintStatic` must **warn** (not fail) that they are ignored, naming
direct mode — silently dropping a configured persona is exactly the kind of
thing that costs an hour of debugging.

### A.6 Migration / blast radius

Existing deployments gain `name` + `identity` on `agents.list[0]` and get
`SOUL.md`/`IDENTITY.md` overwritten in `main`'s workspace. Consequences to call
out in `DEPLOYMENT.md`:

- **`mentionPatterns` appear where there were none.** In a `requireMention`
  Slack room the coordinator now answers to `@Front Desk`. That is the fix, but
  it is a live behaviour change.
- **`ackReaction` starts firing** (`🧭` on inbound messages).
- **Any hand-edits to `main`'s `SOUL.md`/`IDENTITY.md` are overwritten.** Since
  those files are currently untracked stock scaffold, back them up first if
  anyone has customized them: the sync prints a one-line warning and writes
  `SOUL.md.pre-sync.bak` on first overwrite when the existing file lacks the
  GENERATED banner.

---

## Feature B — Single-agent direct mode

### B.1 Manifest surface

```json5
coordinator: {
  mode: "auto",   // "auto" (new default) | "always" | "never"
}
```

- **`auto`** (**default — owner-approved**) — exactly one enabled agent ⇒
  direct mode; ≥2 ⇒ coordinator.
- **`always`** — today's behaviour verbatim, even with one agent. For keeping
  the router's guardrails (see B.5).
- **`never`** — direct mode; **fail** if >1 enabled agent (nothing can route).

Zero enabled agents keeps the current behaviour (coordinator only, existing
warning at `sync-agents.sh:501`).

**Consequence, accepted by the owner:** the current manifest has exactly one
enabled agent (penny — echo-bot and sallie are commented out, see
`git diff agents.manifest.json5`), so the next sync after this lands **flips
this deployment to direct mode**. Penny will talk to Slack users directly and
her `taskHint` will stop being injected. B.5 covers why that is acceptable
here and what still must be enforced.

### B.2 Routing mechanism — `default: true`

The single agent becomes `agents.list[0]` with `default: true`; no `main` entry
is emitted.

Chosen over top-level `bindings` because it is **surface-agnostic** (bindings'
useful tiers are `peer`/`guildId`/`teamId`, and Slack support is thinner) and
because the default-agent precedence is well-defined upstream: first
`default: true` wins, else the first list entry. `bindings` remains the right
tool for the *different* problem of routing distinct channels to distinct
agents, and stays documented as such (`DEPLOYMENT.md:930`).

### B.3 What `assemble()` changes in direct mode

- `newAgentsList = [{ ...specialistEntry, default: true }]` — no coordinator.
- **Do not** grant the relay toolset. Drop `sessions_spawn`/`sessions_send`/
  `sessions_list`/`sessions_history`/`message` and the `subagents` block: the
  agent talks to the user directly and has nothing to delegate to. It keeps its
  own package-declared `tools` (e.g. penny's `{profile: "coding"}`).
- `tools.agentToAgent` — set `enabled: false`. With one agent and no
  coordinator there is no A2A traffic; the `allow`-must-include-the-caller
  quirk documented at `manifest-compiler.js:615-620` is moot.
- `subagentRunTimeoutSeconds` — still emit it (harmless, and correct if the
  agent spawns its own children).
- **Keep** `agents.defaults.skipBootstrap: true` and the `claude-cli` resume
  watchdog pin: both are deployment-wide, unrelated to routing.
- `foreignIds` — the existing loop skips `coordinator.id`. In direct mode a
  leftover `main` entry from a previous coordinator sync must **not** be
  reported foreign; it should be dropped cleanly (it is sync-owned residue,
  exactly the idempotency promise of `AGENTS-PLUGINS.md` §5.1).

### B.4 What the shell changes in direct mode

- **§6 persona generation is skipped entirely** — no coordinator workspace, no
  generated `AGENTS.md`/`SOUL.md`/`IDENTITY.md`. Log that it was skipped and
  why.
- **§8 verification must branch.** This is the trap: the spawn-relay and
  send-relay checks dispatch **through `$COORDINATOR_ID`**
  (`sync-agents.sh:1113-1129`, `:1141+`). In direct mode they test plumbing
  that no longer exists and would **fail a correct deployment**. Replace with:
  - keep the existing per-agent headless smoke check (`:1090-1098`) — it
    already runs per agent and is mode-independent;
  - add a direct-mode assertion that the agent is `default: true` and that no
    `main` entry remains in `agents.list`;
  - skip both relay checks, logging that they are coordinator-only.

### B.5 Cost of direct mode — the `taskHint` safety question

`taskHint` exists **only** in the coordinator's generated routing table
(`AGENTS-PLUGINS.md` §8) and is appended to dispatched tasks by the router. In
direct mode there is no router, so penny's manifest hint —

> "Default to read-only reconciliation (Workflow A). NEVER record a Bill.com AR
> payment … unless the human explicitly approves specific invoices via
> `--approve` or `--force-review`"

— stops being injected.

**Verified during plan review: this is defence-in-depth, not the only
defence.** Penny's own package `workspace/AGENTS.md` independently enforces the
same gate, in more detail than the hint does:

- `:74-75` "Reconciliation is read-only and safe to run by default.
  **Applying** a payment (Workflow B) is *never* the default"
- `:141` a whole "Guardrails (read before any write or any 'mark as paid')"
  section
- `:171-174` "Bill.com is read-only **except** for … invoices explicitly listed
  via `--approve` or `--force-review`. Never extend the Bill.com write scope"
- `:126-127` amounts come from the report, "never from operator input"

That file is loaded every session as her operating manual, so the approval gate
survives direct mode. The manifest `taskHint` was a second belt on top of it.
This is why `auto` is defensible as the default — but it must not be *silent*:

- `lintStatic` **warns** loudly when direct mode is active and any enabled agent
  declares `taskHint`, naming the agent and stating the hint is no longer
  injected. Warning text must tell the deployer to confirm the rule also lives
  in that agent's own `workspace/AGENTS.md`.
- The sync **prints the dropped `taskHint` text verbatim** in that warning, so
  the deployer can diff it against the package's own rules rather than
  reconstructing it from memory.
- **Pre-flip acceptance check (manual, one-time, before the first direct-mode
  sync of a write-capable agent):** confirm in a live direct session that penny
  refuses to apply a payment without explicit approval. Cheap, and it is the
  only check that actually proves the gate holds without the router.
- Document that in direct mode such a rule belongs in the agent package's own
  `workspace/AGENTS.md` — the sync does not own specialist workspaces, so it
  cannot inject it.

A `directTaskHint` (injected into the agent's own workspace) is a deliberate
**non-goal** for this plan: it would make the sync a writer of specialist
workspaces, breaking the §5.1 ownership boundary.

Same reasoning applies to `dispatch: "send"` and `thinking`: both are
*dispatch* metadata interpreted by the router. In direct mode they are inert ⇒
warn if set.

---

## Testing

### T.1 Compiler unit tests — `scripts/lib/manifest-compiler.test.js`

Extends the existing suite (plain `test(name, fn)` + `assert`, run via
`scripts/test-compiler.sh` inside the pinned image). New cases:

*Feature A*
1. `coordinator.identity` flows onto `coordinatorEntry` in the assemble patch.
2. `coordinator.name` flows onto `coordinatorEntry.name` (regression for the
   original bug — today it is dropped).
3. `identity` omitted ⇒ derived from `coordinator.name`
   (`"🧭 Front Desk"` → `{emoji: "🧭", name: "Front Desk"}`).
4. `identity` unknown sub-field ⇒ static-lint error.
5. `identity.emoji` non-string / empty ⇒ error.
6. `soul` unknown sub-field ⇒ error.
7. `soul.tone`/`principles`/`boundaries` reject non-string-arrays.
8. `soul.file` + structured fields together ⇒ warning, file wins.
9. `soul` omitted ⇒ default router soul is still rendered (assert the
   rendered body is non-empty and contains the router stance).
10. Rendered `SOUL.md`/`IDENTITY.md` bodies are returned as compiler output
    (render in the compiler, write in the shell — keeps the pure
    INPUT→output boundary and makes the text assertable).
11. `IDENTITY.md` renders as parseable `- Label: value` lines and omits
    unset fields (never emits placeholder text, which upstream ignores).

*Feature B*
12. `mode: "auto"` + 1 agent ⇒ no `main` entry; the agent is `default: true`.
13. `mode: "auto"` + 2 agents ⇒ coordinator present (unchanged behaviour).
14. `mode: "always"` + 1 agent ⇒ coordinator present.
15. `mode: "never"` + 2 agents ⇒ static-lint **error**.
16. `mode` rejects unknown values.
17. Direct mode: no `sessions_spawn`/`message`/`subagents` on the entry;
    the package's own `tools` survive.
18. Direct mode: `tools.agentToAgent.enabled === false`.
19. Direct mode: a leftover `main` in `currentAgentsList` is **not** foreign
    (dropped idempotently).
20. Direct mode + `taskHint` ⇒ warning naming the agent.
21. Direct mode + `dispatch:"send"` / `thinking` ⇒ warning (inert).
22. Direct mode + `coordinator.identity`/`soul` ⇒ warning (ignored).
23. Coordinator mode regression: existing tests 145/167/282 (tool set,
    subagent timeout, send-unlock) still pass unchanged.

### T.2 Shell / integration

- `scripts/test-compiler.sh` stays the unit entry point (no host node dep).
- **`scripts/verify-linux.sh`** — extend to cover the new writes. It exists
  precisely because chown bugs only surface as Linux root
  (`memory/linux-root-parity-gap.md`); `SOUL.md`/`IDENTITY.md` are two more
  root-created files under `$WORKSPACE_DIR` and must end up `1000:1000`.
  **Run it before pushing.**
- Manual/live matrix to run once on the VPS, since §8 is not unit-testable:
  1. coordinator mode, ≥2 agents — full relay checks pass (regression);
  2. `auto` + 1 agent — direct mode, relay checks skipped, smoke check passes;
  3. `always` + 1 agent — coordinator path with a real generated soul;
  4. re-sync idempotency: `always` → `auto` → `always` leaves no residue
     (this is the `foreignIds` path in T.1 #19, live);
  5. Slack: confirm `@Front Desk` mention resolves and the `🧭` ack reaction
     fires — the actual user-visible payoff of Feature A.
- Rollback: both features write inside the existing `trap … ERR` /
  `rollback` structure. Explicitly test a mid-§6 failure (e.g. unwritable
  `SOUL.md`) restores the prior `openclaw.json`.

---

## Documentation

- **`agents.manifest.json5`** — expand the commented `coordinator:` block
  (currently 6 commented lines) to show `mode`, `identity`, and `soul` with
  defaults, matching the file's existing teaching-comment style.
- **`AGENTS-PLUGINS.md`**
  - §8 "The generated coordinator persona" → document `SOUL.md` and
    `IDENTITY.md` as sync-owned alongside `AGENTS.md`, with the rendering
    rules and the GENERATED banner.
  - §5.1 "Sync-owned keys — the idempotency invariant" → add
    `agents.list[0].name`/`.identity`, and the direct-mode case where
    `main` disappears from `agents.list`.
  - **New §8.1 "Direct mode (no coordinator)"** — the `mode` matrix, the
    `default: true` mechanism, what is dropped from the entry, and the
    `taskHint`/`dispatch`/`thinking` inertness warnings.
  - §11 checklist → add the new test cases.
- **`DEPLOYMENT.md`**
  - New subsection near "Prefer to route by identity instead of content?"
    (`:930`) — direct mode vs `bindings`: same goal, different tools; when to
    pick which.
  - "Things to review" (`:951`) → note that `identity.name`/`emoji` drive
    `mentionPatterns`/`ackReaction`, so changing them changes how users
    address the bot.
  - **Migration note (A.6)** — the mention/ack behaviour change and the
    `SOUL.md`/`IDENTITY.md` overwrite + `.pre-sync.bak`.
  - Troubleshooting → "coordinator has no name/avatar in Slack" and "my
    single agent still answers as a router" (stale pre-sync session — the
    existing `:1044` entry generalizes).
- **`README.md`** — the ASCII diagram at `:26` shows `main` as "the only agent
  users talk to". Add the single-agent direct variant so the front page
  reflects both topologies.
- **Upstream references** to cite (all verified this session):
  `docs.openclaw.ai/concepts/soul`, `/concepts/agent-workspace`,
  `/gateway/config-agents`, `/cli/agents`,
  `/reference/templates/IDENTITY`.

---

## Sequencing

Two separate commits/PRs, A then B. A is independently shippable and safe; B is
the one that changes live routing.

1. **Feature A** — smallest change, clearest payoff (fixes mentions/ack),
   touches only the coordinator path. Land: `COORDINATOR_FIELDS` +
   `identity`/`soul` + validation + `SOUL.md`/`IDENTITY.md` renderers +
   `coordinator/` seed dir + tests T.1 #1-11 + docs.
   - Ship-blocking check: run `scripts/verify-linux.sh` (two new root-created
     files under `$WORKSPACE_DIR` must land `1000:1000`).
   - Live check: Slack `@Front Desk` resolves and `🧭` ack fires.
2. **Feature B** — larger surface (assemble branch, §6 skip, §8 branch), and
   its A.5/B.5 warnings depend on A's fields existing. Tests T.1 #12-23.
   - **`mode: "auto"` flips this deployment to direct mode on the sync that
     lands it.** Before that sync, do the B.5 pre-flip acceptance check
     (confirm penny refuses an unapproved payment in a direct session). Land B
     behind `mode: "always"` in the committed manifest first if that check
     cannot be scheduled with the merge — the code default stays `auto`, the
     committed manifest can pin `always` until you are ready.
3. Run `scripts/verify-linux.sh` before each push (Linux-root parity —
   `memory/linux-root-parity-gap.md`).
4. Confirm `agents set-identity` on the pinned image once Docker is up; record
   the answer in `DEPLOYMENT.md` either way.

## Ready-to-implement checklist

Everything below is settled; no further decisions needed before coding.

- [x] Manifest surface: `coordinator.{identity,soul,mode}` (§A.1, §B.1)
- [x] Persona content locked and owner-approved (§A.1b)
- [x] `mode` default = `auto` (owner-approved, §B.1)
- [x] Rendered `SOUL.md`/`IDENTITY.md` text specified (§A.2)
- [x] Config write path = existing `config patch --replace-path agents.list`;
      `agents.list` confirmed canonical (§A.3, §A.4c)
- [x] Both `name` and `identity.name` set, roles confirmed (§A.4c)
- [x] Asset home = new tracked `coordinator/` dir, avatar copied into the
      workspace (§A.4b)
- [x] `taskHint` safety assessed against penny's own AGENTS.md (§B.5)
- [x] §8 verify must branch for direct mode (§B.4)
- [x] Test matrix, docs targets, files touched (T.1/T.2, Documentation)
- [ ] Runtime footnote: `agents set-identity` presence on `2026.7.1`
      (non-blocking — plan does not depend on it)

## Files touched

| File | Change |
|---|---|
| `scripts/lib/manifest-compiler.js` | `COORDINATOR_FIELDS` +`identity`/`soul`/`mode`; validation; `assemble()` direct-mode branch; soul/identity renderers |
| `scripts/lib/manifest-compiler.test.js` | ~22 new cases (T.1) |
| `scripts/sync-agents.sh` | §6 write `SOUL.md`/`IDENTITY.md` + skip in direct mode; §8 branch relay checks; `soul.file` existence check |
| `scripts/verify-linux.sh` | cover new workspace files' ownership |
| `agents.manifest.json5` | documented `coordinator` block |
| `coordinator/` (**new**, tracked) | optional `SOUL.md` prose + `avatars/` assets (§A.4b) |
| `AGENTS-PLUGINS.md` | §5.1, §8, new §8.1, §11 |
| `DEPLOYMENT.md` | direct-mode section, identity effects, migration, troubleshooting |
| `README.md` | topology diagram |
