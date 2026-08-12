# PLAN — Proactive agent delivery (heartbeat)

Status: **design, ready to implement**. No code changed yet. Every runtime
claim below was verified against `openclaw-deploy-py:2026.7.1` (§10 Evidence).

Goal: let any deployed agent speak **unprompted** — no human message first —
identically in **direct mode** (single agent, no coordinator) and
**coordinator mode** (2+ agents).

Hunter is used throughout as the *motivating example*. Nothing in the contract
is Hunter-specific; per-agent quirks are expressed as per-agent values for the
generic fields in §4.1.

## 1. Problem

An agent produces something worth saying on a heartbeat and cannot deliver it.
Observed with Hunter (2026-08-11 AM):

> Couldn't post to the team channel (HUNTER_SLACK_BOT_TOKEN still not
> configured), so it logged to memory/daily/2026-08-11.md under
> [INTEL — undelivered] as designed.

The same day's PM run found nothing, replied `HEARTBEAT_OK`, and correctly
stayed silent. Those two runs are a natural A/B test: **suppression works in
production today; delivery is the half that is switched off.**

## 2. Root cause (verified — not a missing token)

OpenClaw has first-class heartbeat delivery built in. This deployment has never
configured it.

`resolveHeartbeatDeliveryTarget` (`/app/dist/targets-CEmdA82a.js:33-40`):

```js
const heartbeat = params.heartbeat ?? cfg.agents?.defaults?.heartbeat;
const rawTarget = heartbeat?.target;
let target = "none";                       // <-- default when unset
if (rawTarget === "none" || rawTarget === "last") target = rawTarget;
```

`agents.defaults.heartbeat` and every `agents.list[].heartbeat` are absent in
the live config. Target resolves to `"none"`, the runtime returns
`buildNoHeartbeatDeliveryTarget({reason: "target-none"})`, and **the reply is
computed and then dropped before any channel call.**

An agent reporting "my Slack token isn't configured" is describing *its own
prompt's* fallback path — it cannot see `heartbeat.target`. Both are true at
their own level: the token is the agent-side symptom, the unset target is the
platform-side cause. Fixing the target makes the token unnecessary.

## 3. The mechanism that already exists

Per-agent `heartbeat` object, `HeartbeatSchema`
(`/app/dist/zod-schema.agent-runtime-C02vY4RT.js:59-81`), `.strict()`:

| field | meaning |
| --- | --- |
| `every` | interval; `ms/s/m/h` (`parseDurationMs`, default unit `m`) |
| `activeHours` | `{start, end, timezone}` — quiet hours |
| `target` | `"last"`, `"none"`, or a channel id |
| `to` | explicit destination within that channel |
| `directPolicy` | `"allow"` \| `"block"` — gate DM delivery |
| `accountId` | which channel account |
| `prompt` | override the default heartbeat prompt |
| `session`, `isolatedSession` | session reuse vs. a clean one |
| `skipWhenBusy` | defer if the agent is mid-task |
| `timeoutSeconds`, `lightContext`, `ackMaxChars`, `model` | run shaping |

### 3.1 The delivery contract (agent-agnostic)

From `/app/dist/heartbeat-Butmf3AR.js`. This is the whole interface an agent
author needs:

- Default prompt: *"Read HEARTBEAT.md if it exists (workspace context). Follow
  it strictly. Do not infer or repeat old tasks from prior chats. If nothing
  needs attention, reply HEARTBEAT_OK."*
- Reply contains `HEARTBEAT_OK` (plus ≤ `ackMaxChars` of extra text)
  ⇒ `shouldSkip: true` — **silent**.
- **Any other reply ⇒ delivered verbatim to the configured target.**
- Attachments/`MEDIA:` ⇒ the `message` tool (needs `alsoAllow: ["message"]`).

So "post my finding somewhere" is, for every agent, just *return it as your
reply*. No channel SDK, no per-agent bot token, no `message` call on the
common path.

## 4. Design

### 4.1 New manifest field: `heartbeat`

Add `heartbeat` to `MANIFEST_ONLY_FIELDS` in
[scripts/lib/manifest-compiler.js:38-41](scripts/lib/manifest-compiler.js#L38-L41).

**Deploy-only, deliberately.** Same reasoning as `allowInstallScripts`: an
agent package may *want* to speak proactively, but whether it may — and into
which destination — is the deployer's call. An agent repo must not be able to
provision its own outbound broadcast. Keep it out of `PACKAGE_FIELDS`.

Generic shape (any agent):

```json5
{ source: "…",
  ref: "…",
  heartbeat: {
    every: "30m",
    activeHours: { start: "08:30", end: "19:15", timezone: "America/Bogota" },
    target: "slack",
    to: "${SOME_CHANNEL_ID_VAR}",   // deployment names its own var
    directPolicy: "block",
    isolatedSession: true,
    skipWhenBusy: true,
  },
}
```

Filled in for Hunter (**example only** — the intel channel is Hunter's
concern, not the template's):

```json5
{ source: "git@bitbucket.org:57blocks/hunter.git",
  ref: "d52b2de...",
  timeoutMs: 1800000,
  heartbeat: {
    every: "30m",
    activeHours: { start: "08:30", end: "19:15", timezone: "America/Bogota" },
    target: "slack",
    to: "${SLACK_HUNTER_CHANNEL_ID}",
    directPolicy: "block",
    isolatedSession: true,
    skipWhenBusy: true,
  },
}
```

### 4.2 Two Slack destinations, kept separate

This deployment has **two unrelated outbound purposes**. They must not share a
variable.

| | `SLACK_ALERT_CHANNEL_ID` (exists) | `heartbeat.to` (new) |
| --- | --- | --- |
| Carries | infrastructure liveness | agent product output |
| Written by | host cron (`claude-login-heartbeat.sh`, `check-claude-login.sh`) | the gateway, per agent |
| Audience | whoever babysits the box | the work's consumers |
| Scope | one per deployment | **one per agent** |
| Current value here | `U01CMBZDY7L` — **a DM to the operator** | unset |

**`SLACK_ALERT_CHANNEL_ID` must NOT become the heartbeat default.** Three
reasons, in order of force:

1. Its value here is a `U…` user ID — a DM. Defaulting to it means every
   heartbeat-enabled agent DMs the operator unprompted, which is exactly what
   `directPolicy` exists to prevent and what `doctor` already warns about
   (`doctor-security-688WBtBI.js:25-37`). The template's default would trip its
   own security check.
2. Different audiences and retention. Fusing them puts market briefs in the
   ops-alert stream and vice versa.
3. Coupling. Repointing login alerts — a purely local change — would silently
   move every agent's proactive output with it.

**Rule: no template-blessed default destination.** Every heartbeat-enabled
agent names its own `to`. The failure mode of the alternative (an agent
broadcasting somewhere it never asked for, silently) is worse than the
boilerplate. Deployments where several agents share a destination point them at
one self-named var; the template blesses no name.

Shared policy that *is* safe to default lives in `agents.defaults.heartbeat`
(§4.6) — `directPolicy`, `activeHours`. Policy, never destination.

### 4.3 Compiler work

1. **Validate** the block up front — the runtime schema is `.strict()`, so an
   unknown key fails `config validate` *after* we have written the file, which
   is a bad failure mode. Reject unknown keys; validate `every` parses as a
   duration, `directPolicy` ∈ {`allow`,`block`}, `target`/`to`/`accountId`/
   `session`/`prompt` are non-empty strings, `activeHours.*` are strings,
   booleans are booleans, numerics are positive.
2. **Pass through** into the emitted `agents.list[]` entry (§4.4 decides whose).
3. **Warn** when `every` is set but `target` is absent — that is precisely
   today's silent-drop bug, and it must be loud.
4. **Warn** when `to` is set but `target` is not (`to` alone never resolves —
   see the `rawTarget` branch in §2).

### 4.4 `${VAR}` resolution happens in `sync-agents.sh`, not the compiler

**Constraint (verified):** the compiler is deliberately value-blind. It
receives env var *names* only — `collect_env_names` at
[sync-agents.sh:185-190](scripts/sync-agents.sh#L185-L190) states "Only names
are ever read out — values stay in the file."

So do not resolve `${VAR}` inside the compiler. Split it:

- **Compiler:** accepts `to: "${NAME}"` verbatim, records the referenced name
  so it can be reported, and validates syntax.
- **`sync-agents.sh`:** substitutes the value when writing the patch, using the
  same sources `collect_env_names` reads (`$ROOT_DIR/.env`, `$CONFIG_DIR/.env`).
- **Fail loud** if a referenced var is unset or empty — a heartbeat pointing at
  an empty destination resolves to `"none"` and silently drops, reproducing the
  original bug.

This keeps channel IDs out of the committed manifest and preserves the
value-blindness invariant.

### 4.5 Mode behaviour — must work in both

The **agent that owns the output** carries the heartbeat. The compiler already
knows the mode (`directMode`,
[manifest-compiler.js:737-750](scripts/lib/manifest-compiler.js#L737-L750)).

**Direct mode (single agent).** That agent *is* the user-facing agent. Put
`heartbeat` on its own `agents.list[]` entry. It wakes, runs `HEARTBEAT.md`,
and a non-`HEARTBEAT_OK` reply goes straight to `to`.

**Coordinator mode (2+ agents).** Two shapes:

- **(a) The agent speaks directly — recommended.** Keep `heartbeat` on that
  agent's entry with explicit `target`/`to`. A heartbeat is proactive work with
  **no requester** — there is no conversation for a coordinator to own, so
  routing it through one adds a hop and a lossy summarisation step for no
  benefit.
- **(b) Coordinator relays.** `heartbeat` on the coordinator entry, whose
  `HEARTBEAT.md` fans out via `sessions_spawn`. Only if you want a single voice
  in the channel. Costs a hop plus coordinator prompt work.

**Recommendation: (a)** — the same `heartbeat` block is then correct before and
after a second agent is enabled, which is the mode-independence requirement.

This crosses the "coordinator owns user-facing delivery" note at
[agents.manifest.json5:194-197](agents.manifest.json5#L194-L197). That note is
about **request/response** delivery, where it still holds. Proactive output has
no requester, so it is a different lane. Say so explicitly in the manifest
comment rather than leaving two rules in apparent conflict.

### 4.6 Deployment-level defaults (policy, not destination)

Set in `agents.defaults.heartbeat`:

- `directPolicy: "block"` — clears the `doctor` security finding and stops any
  agent DMing a person by accident.
- house `activeHours` — nothing wakes anyone at 03:00.

Do **not** set `agents.defaults.heartbeat.every` (wakes every agent) or a
default `to` (§4.2).

### 4.7 Channel prerequisites

- Slack scopes: [slack/hunter.yaml](slack/hunter.yaml) already grants
  `chat:write` (+ `im:write`, `files:write`). **No app change, no reinstall, no
  token rotation.**
- The bot must be `/invite`d to each destination channel.
- Per-agent bot tokens (e.g. `HUNTER_SLACK_*`) stay **unset**; the manifest's
  withhold note stands. Delivery goes through the gateway's existing connection
  — one bot identity, one secret to rotate.

## 5. Agent-side contract (goes in NEW-AGENT-GUIDE.md, not here)

The template owns the contract; each agent's prompt is its own business. Any
agent wanting proactive delivery follows §3.1:

1. Nothing to say ⇒ reply exactly `HEARTBEAT_OK`.
2. Something to say ⇒ **return it as the reply**; the runtime delivers it.
3. Attachments ⇒ `message` tool.
4. Do not hand-roll a channel SDK call or a per-agent bot token.

For Hunter specifically (tracked in the hunter repo, **not** a step in this
plan): rewrite `HEARTBEAT.md`'s Reporting/Degradation to reply-based delivery,
demoting the token branch to a last resort. Its safety rule — never post
contact details to a group channel — stays and stops being theoretical once
delivery works.

## 6. Risks

- **Noise.** Silence was free while delivery was broken. `every` +
  `activeHours` + the agent's own relevance filter are the throttles, and that
  filter is unproven against a live destination. Start narrow.
- **Session growth.** `isolatedSession: true` keeps recurring polls from
  accreting context into the agent's main session.
- **Long runs.** `skipWhenBusy: true` stops a heartbeat landing mid-pipeline
  (Hunter's runs reach 30 min).
- **Strict schema.** Any typo fails `config validate` at gateway start — hence
  §4.3.1 validating before the file is written.
- **Unset `${VAR}`.** Silently degrades to `"none"` — hence the hard failure in
  §4.4.

## 7. Work plan

| # | Change | Where | Size |
| --- | --- | --- | --- |
| 1 | `heartbeat` → `MANIFEST_ONLY_FIELDS`; full validation (§4.3) | `scripts/lib/manifest-compiler.js` | M |
| 2 | Pass through to emitted `agents.list[]` entry | same | S |
| 3 | Warn: `every` without `target`; `to` without `target` | same | S |
| 4 | `${VAR}` substitution + fail-loud on unset | `scripts/sync-agents.sh` | M |
| 5 | Unit tests (§8) | `scripts/lib/manifest-compiler.test.js` | M |
| 6 | Document the new per-agent channel var; note it is **distinct** from `SLACK_ALERT_CHANNEL_ID` | `.env.example` | S |
| 7 | `heartbeat` block for Hunter + mode note (§4.5) | `agents.manifest.json5` | S |
| 8 | `defaults.heartbeat` policy (§4.6) | manifest/compiler | S |
| 9 | Contract + `heartbeat` field reference | `NEW-AGENT-GUIDE.md`, `AGENTS-PLUGINS.md`, `DEPLOYMENT.md` | M |

Order: 1-3 → 5 (red/green) → 4 → 6-8 → verify (§9) → 9.
Step 8 of the previous draft (rewriting Hunter's `HEARTBEAT.md`) is **not** in
this plan — different repo, tracked separately per §5.

## 8. Tests

Add to `scripts/lib/manifest-compiler.test.js` (conventions: `test(name, fn)` +
`assert`, run via `scripts/test-compiler.sh`):

1. `heartbeat` accepted on a manifest entry (no error).
2. Unknown sub-field ⇒ error naming `heartbeat`.
3. `directPolicy: "sometimes"` ⇒ error.
4. `every: "notaduration"` ⇒ error.
5. `every` without `target` ⇒ **warning**, still `ok`.
6. `to` without `target` ⇒ **warning**.
7. `heartbeat` in a *package* `openclaw.agent.json5` ⇒ error (deploy-only).
8. Block round-trips unmodified into the emitted entry.
9. `to: "${VAR}"` passes the compiler verbatim (resolution is §4.4's job).

## 9. Verification (post-implementation)

1. `openclaw config validate` on the generated config — must pass.
2. Temporarily `every: "2m"` with a forced non-OK reply ⇒ message appears at
   `to`. Restore after.
3. Forced noise path ⇒ `HEARTBEAT_OK` ⇒ **nothing** posted.
4. `directPolicy: "block"` + a `user:` target ⇒ suppressed (`dm-blocked`).
5. Unset the `${VAR}` ⇒ sync **fails loudly** (never silently "none").
6. Enable a second agent ⇒ coordinator mode ⇒ the **same** block still
   delivers (proves mode-independence).
7. Login monitor still alerts to `SLACK_ALERT_CHANNEL_ID`, unaffected (proves
   the two destinations stayed separate).
8. `scripts/verify-linux.sh` before pushing (root/chown parity).

## 10. Evidence

Image `openclaw-deploy-py:2026.7.1`.

- `HeartbeatSchema` — `/app/dist/zod-schema.agent-runtime-C02vY4RT.js:59-81`
- Default `target = "none"` — `/app/dist/targets-CEmdA82a.js:33-40`
- `directPolicy` enforcement — `targets-CEmdA82a.js:133,217,242`
- Prompt + `HEARTBEAT_OK` strip — `/app/dist/heartbeat-Butmf3AR.js:7-9,117-165`
- `target` help "last, none, or a channel id" — `/app/dist/schema-DRyO1XBt.js:3116-3126`
- `directPolicy` docs — `schema-DRyO1XBt.js:1115-1116`
- Unset `directPolicy` is a security finding — `/app/dist/doctor-security-688WBtBI.js:25-37`
- `message` `send` accepts `to`/`target` — `/app/dist/channel-target-BYp_rGup.js:68-72`
- Compiler is value-blind — [sync-agents.sh:185-190](scripts/sync-agents.sh#L185-L190)
- `SLACK_ALERT_CHANNEL_ID` consumers — [check-claude-login.sh:57,68](scripts/check-claude-login.sh#L57),
  [claude-login-heartbeat.sh:37,65](scripts/claude-login-heartbeat.sh#L37)

Tests run (artifacts deleted; live config byte-identical afterwards):

- Compiler rejects the new key today:
  `{"ok":false,"errors":["agents[0]: unknown field 'heartbeat'"]}` — confirms
  step 1 is required.
- Full §4.1 block on a scratch config ⇒ `Config valid`.
- Bad values ⇒ rejected: `heartbeat.directPolicy: Invalid input (allowed:
  "allow", "block")` — validation is strict, not permissive.
