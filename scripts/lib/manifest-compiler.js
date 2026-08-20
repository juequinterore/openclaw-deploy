// Manifest-heavy logic for `scripts/sync-agents.sh` (spec/AGENTS-PLUGINS.md).
//
// Runs INSIDE the pinned OpenClaw image via `docker compose run --entrypoint
// node openclaw-cli`, fed over stdin, so it can `require("json5")` from the
// image's own node_modules without adding a host dependency (verified in
// spec/AGENTS-PLUGINS.md §4.1/§13). It never touches the filesystem: the caller
// (sync-agents.sh) reads every file this needs — the manifest text, staged
// packages' openclaw.agent.json5, skill frontmatter names, the live
// agents.list — and hands it all over as one JSON blob on a global `INPUT`
// object, injected as a `const INPUT = {...};` line prepended before this
// file is concatenated and piped to `node`. That keeps this file pure and
// testable: same INPUT always produces the same output.
//
// Contract: reads global INPUT, writes one line of JSON to stdout:
//   { ok: true,  data: {...} }              — shape depends on INPUT.phase
//   { ok: false, errors: [...], warnings: [...] }
// sync-agents.sh aborts the whole sync on ok:false, printing errors/warnings.

const JSON5 = require("json5");

const ID_RE = /^[a-z0-9][a-z0-9_-]*$/;

// Fields recognized in an agent package's own openclaw.agent.json5 (§3.1).
// `notes` is a free-form documentation field: authors may leave prose about the
// package here. The compiler accepts it and otherwise ignores it (never copied
// into openclaw.json).
const PACKAGE_FIELDS = new Set([
  "id", "name", "role", "tools", "model", "skills", "identity", "env", "system",
  "notes",
]);
// Deploy-only fields, valid ONLY in agents.manifest.json5 entries (§4).
// `allowInstallScripts` is deploy-only on purpose: whether to run a third-party
// package's npm lifecycle scripts at sync time is the deployer's security call,
// not something the agent repo gets to request (§7.1). `allowSystemDeps` is the
// same idea for root-level OS packages (spec/AGENTS-DEPS-SPEC.md §6.1) — a package
// may *declare* `system.apt`, but it only takes effect when the deployer opts
// in on this box.
// `heartbeat` is deploy-only for the same reason as `allowInstallScripts`: an
// agent package may want to speak proactively, but whether it may — and into
// which destination — is the deployer's call (spec/PLAN-proactive-agent-delivery.md
// §4.1). Kept out of PACKAGE_FIELDS so an agent repo can't provision its own
// outbound broadcast.
const MANIFEST_ONLY_FIELDS = new Set([
  "source", "ref", "enabled", "disableSkills", "denyTools", "timeoutMs",
  "routeHint", "taskHint", "thinking", "dispatch", "allowInstallScripts", "allowSystemDeps",
  "heartbeat",
]);
// How the coordinator reaches this specialist. "spawn" (default): one-shot
// background job via sessions_spawn with requester-bound completion delivery
// — right for anything longer than the coordinator's safe synchronous window
// (~45s). "send": synchronous request/reply via sessions_send to the
// specialist's persistent main session — right for quick stateful responders
// (sub-30s replies) where conversational continuity matters; there is NO
// background delivery on this path, so never use it for long jobs.
const DISPATCH_MODES = new Set(["spawn", "send"]);
// Passed through as sessions_spawn's per-spawn `thinking` override. "off" cut
// a measured 17 minutes of wall-clock from virginia's brief-authoring stage
// (two ~30K-token extended-thinking blocks under the gateway's default
// thinking=adaptive). Loose allowlist: warn (not error) on unknown values so
// a newer image's levels aren't rejected by this repo.
const KNOWN_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "adaptive"]);
const MANIFEST_AGENT_FIELDS = new Set([...PACKAGE_FIELDS, ...MANIFEST_ONLY_FIELDS]);
const MANIFEST_TOP_FIELDS = new Set(["coordinator", "agents"]);
const COORDINATOR_FIELDS = new Set(["id", "name", "maxPingPongTurns", "defaultTimeoutMs", "identity", "soul", "mode"]);
// `alsoAllow` merges ON TOP of `profile`'s default tool set (per the gateway's
// own config schema: "Extra tool allowlist entries merged on top of the
// selected tool profile"). This is deliberately separate from a bare `allow`
// (which the schema documents as "replaces profile-derived defaults wholesale"
// — used for the coordinator's OWN absolute allowlist, §8/assemble()) because
// a specialist entry's `tools.profile` request already came from its package;
// `alsoAllow` lets the DEPLOYER grant one extra tool (e.g. `message`, for a
// direct-mode agent that must attach its own files with no coordinator to do
// it) without having to enumerate and keep in sync every tool the package's
// chosen profile already grants.
const TOOLS_REQUEST_FIELDS = new Set(["profile", "alsoAllow"]);
const IDENTITY_FIELDS = new Set(["name", "theme", "emoji", "avatar"]);
const COORDINATOR_SOUL_FIELDS = new Set(["role", "tone", "principles", "boundaries", "file"]);
const COORDINATOR_MODES = new Set(["auto", "always", "never"]);
const ENV_FIELDS = new Set(["required", "optional"]);
// OS-level deps a package requests (spec/AGENTS-DEPS-SPEC.md §6.1): apt package
// names, and an optional explicit Playwright browser set (else auto-derived
// from detected Python deps — §6.2).
const SYSTEM_FIELDS = new Set(["apt", "playwrightBrowsers"]);
// POSIX-ish env var name (what a shell and Node both accept as a key).
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Mirrors the runtime's HeartbeatSchema (.strict()) — PLAN-proactive-agent-
// delivery.md §3/§4.3. Unknown keys must be rejected here, before the file is
// written, or a typo fails `config validate` after the fact.
const HEARTBEAT_FIELDS = new Set([
  "every", "activeHours", "target", "to", "directPolicy", "accountId",
  "prompt", "session", "isolatedSession", "skipWhenBusy", "timeoutSeconds",
  "lightContext", "ackMaxChars", "model",
]);
const HEARTBEAT_ACTIVE_HOURS_FIELDS = new Set(["start", "end", "timezone"]);
const HEARTBEAT_DIRECT_POLICIES = new Set(["allow", "block"]);
// `every` duration: an integer/decimal followed by an optional unit
// (ms/s/m/h); a bare number defaults to minutes, per parseDurationMs (§3).
const DURATION_RE = /^\d+(\.\d+)?(ms|s|m|h)?$/i;
// `${NAME}` — a value-blind placeholder resolved later by sync-agents.sh
// (§4.4), never by the compiler.
const VAR_PLACEHOLDER_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

const COORDINATOR_DEFAULTS = {
  id: "main",
  name: "🧭 Front Desk",
  maxPingPongTurns: 0,
  defaultTimeoutMs: 180000,
  mode: "auto",
};

// House heartbeat policy (spec/PLAN-proactive-agent-delivery.md §4.6) — constants,
// not manifest input: `directPolicy: "block"` clears the `doctor` security
// finding and stops any agent DMing a person by accident; `activeHours`
// stops anything waking someone at 03:00. Applied to every emitted per-agent
// heartbeat block that doesn't already set its own value for a given field
// (the runtime does not deep-merge agents.defaults.heartbeat with a per-agent
// block — a per-agent heartbeat replaces wholesale — so these are
// materialized directly into each entry here, not emitted as a separate
// defaults key). Deliberately excludes `target`/`to`: no template-blessed
// destination (§4.2).
const HEARTBEAT_HOUSE_DEFAULTS = {
  directPolicy: "block",
  activeHours: { start: "08:00", end: "21:00", timezone: "UTC" },
};

// Owner-approved default router soul (PLAN §A.1b) — rendered whenever
// `coordinator.soul` is omitted entirely, so every deployment gets a coherent
// coordinator persona instead of the contradictory stock upstream scaffold.
const DEFAULT_SOUL = {
  role: "the front desk of a specialist team",
  tone: ["terse", "factual", "no filler", "no hedging"],
  principles: [
    "You are a router. You relay; you never author.",
    "Never predict, preview, or restate what a specialist will say.",
    "Attribute every relayed answer to the specialist that produced it.",
    "If no specialist matches, say so plainly and ask — never improvise.",
  ],
  boundaries: [
    "Never invent, paraphrase from memory, or summarize away a specialist's answer.",
    "Never answer a specialist's domain question yourself, even when you know the answer.",
  ],
};

// A leading-emoji + label convention shared with specialist names (e.g.
// "🧭 Front Desk"). Splits on the first run of whitespace after an initial
// emoji-ish grapheme cluster; anything that doesn't match is left as a plain
// name with no derived emoji. Deliberately simple (no full Unicode emoji
// property matching available without a regex-engine upgrade) — good enough
// for the manifest's own convention.
const LEADING_EMOJI_RE = /^(\p{Emoji_Presentation}|\p{Extended_Pictographic})(️)?\s+(.+)$/u;

function deriveIdentityFromName(name) {
  if (typeof name !== "string") return undefined;
  const m = LEADING_EMOJI_RE.exec(name.trim());
  if (!m) return undefined;
  const emoji = m[1] + (m[2] || "");
  const label = m[3].trim();
  if (!label) return undefined;
  return { emoji, name: label };
}

// Validate `coordinator.identity` (§A.4). Reuses IDENTITY_FIELDS (shared with
// specialist entries) via unknownFieldErrors.
function normalizeCoordinatorIdentity(identity, errors, warnings, workspaceAssetNames) {
  if (identity === undefined) return undefined;
  if (!isPlainObject(identity)) {
    errors.push("coordinator.identity: must be an object");
    return undefined;
  }
  errors.push(...unknownFieldErrors(identity, IDENTITY_FIELDS, "coordinator.identity"));
  const out = {};
  for (const field of ["name", "theme", "emoji", "avatar"]) {
    if (identity[field] === undefined) continue;
    if (typeof identity[field] !== "string" || !identity[field].trim()) {
      errors.push(`coordinator.identity.${field}: must be a non-empty string`);
      continue;
    }
    out[field] = identity[field].trim();
  }
  if (out.avatar && !/^https?:\/\//.test(out.avatar) && !/^data:/.test(out.avatar)) {
    if (Array.isArray(workspaceAssetNames) && !workspaceAssetNames.includes(out.avatar)) {
      warnings.push(`coordinator.identity.avatar '${out.avatar}' is not http(s)/data: and was not found in the coordinator asset dir — it will not resolve at runtime (see coordinator/ in PLAN §A.4b)`);
    }
  }
  return out;
}

// Validate `coordinator.soul` (§A.4). `file` wins over structured fields when
// both are given (warns). Existence of `soul.file` is checked in the SHELL,
// not here — the compiler is pure INPUT→output and does no I/O (this mirrors
// how `hasAgentsMd` is passed in as a fact rather than stat'd here).
function normalizeCoordinatorSoul(soul, errors, warnings) {
  if (soul === undefined) return undefined;
  if (!isPlainObject(soul)) {
    errors.push("coordinator.soul: must be an object");
    return undefined;
  }
  errors.push(...unknownFieldErrors(soul, COORDINATOR_SOUL_FIELDS, "coordinator.soul"));
  const out = {};
  if (soul.file !== undefined) {
    if (typeof soul.file !== "string" || !soul.file.trim()) {
      errors.push("coordinator.soul.file: must be a non-empty string");
    } else {
      out.file = soul.file.trim();
    }
  }
  const hasStructured = soul.role !== undefined || soul.tone !== undefined
    || soul.principles !== undefined || soul.boundaries !== undefined;
  if (soul.role !== undefined) {
    if (typeof soul.role !== "string" || !soul.role.trim()) {
      errors.push("coordinator.soul.role: must be a non-empty string");
    } else {
      out.role = soul.role.trim();
    }
  }
  for (const field of ["tone", "principles", "boundaries"]) {
    if (soul[field] === undefined) continue;
    if (!isStringArray(soul[field])) {
      errors.push(`coordinator.soul.${field}: must be an array of (non-empty) strings`);
    } else {
      out[field] = soul[field];
    }
  }
  if (out.file && hasStructured) {
    warnings.push("coordinator.soul: both 'file' and structured fields (role/tone/principles/boundaries) were given — 'file' wins, structured fields are ignored");
  }
  return out;
}

// Render SOUL.md body (without the GENERATED banner — the caller/shell
// prepends that, since the banner text differs when `soul.file` names an
// external source). `soul` is the normalized coordinator.soul (or undefined,
// in which case DEFAULT_SOUL is used).
function renderSoulMd(soul) {
  const s = soul && (soul.role || soul.tone || soul.principles || soul.boundaries)
    ? soul
    : DEFAULT_SOUL;
  const role = s.role || DEFAULT_SOUL.role;
  const tone = s.tone && s.tone.length ? s.tone : DEFAULT_SOUL.tone;
  const principles = s.principles && s.principles.length ? s.principles : DEFAULT_SOUL.principles;
  const boundaries = s.boundaries && s.boundaries.length ? s.boundaries : DEFAULT_SOUL.boundaries;

  const lines = [];
  lines.push("# SOUL.md — who you are");
  lines.push("");
  lines.push(`You are ${role}.`);
  lines.push("");
  lines.push("## Voice");
  lines.push("");
  lines.push(`${tone.map((t, i) => (i === 0 ? t[0].toUpperCase() + t.slice(1) : t)).join(", ")}.`);
  lines.push("");
  lines.push("## Principles");
  lines.push("");
  for (const p of principles) lines.push(`- ${p}`);
  lines.push("");
  lines.push("## Boundaries");
  lines.push("");
  for (const b of boundaries) lines.push(`- ${b}`);
  return lines.join("\n");
}

// Render IDENTITY.md body in upstream's `- Label: value` format. Unset fields
// are OMITTED (never emit placeholder text — upstream ignores it, §A.2).
function renderIdentityMd(identity) {
  const lines = ["# IDENTITY.md — who am I?", ""];
  const labels = [["name", "Name"], ["emoji", "Emoji"], ["avatar", "Avatar"], ["theme", "Theme"]];
  let any = false;
  for (const [key, label] of labels) {
    if (identity && identity[key]) {
      lines.push(`- ${label}: ${identity[key]}`);
      any = true;
    }
  }
  if (!any) lines.pop(); // drop the trailing blank line if nothing was emitted
  return lines.join("\n");
}

function fail(errors, warnings) {
  return { ok: false, errors, warnings: warnings || [] };
}
function ok(data, warnings) {
  return { ok: true, data, warnings: warnings || [] };
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isStringArray(v) {
  return Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim().length > 0);
}

function unknownFieldErrors(obj, allowed, label) {
  const errs = [];
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) errs.push(`${label}: unknown field '${k}'`);
  }
  return errs;
}

// Validate and normalize an `env` declaration (§7.2) to {required, optional}
// arrays of NAMES only — values never live here or anywhere in the repo. Pushes
// any problems onto `errors` and returns a normalized block, or undefined when
// none was declared. De-dupes and drops a name from `optional` if it is also
// `required` (required wins).
function normalizeEnv(env, label, errors) {
  if (env === undefined) return undefined;
  if (!isPlainObject(env)) {
    errors.push(`${label}: 'env' must be an object with 'required'/'optional' arrays`);
    return undefined;
  }
  errors.push(...unknownFieldErrors(env, ENV_FIELDS, `${label}.env`));
  const out = { required: [], optional: [] };
  for (const kind of ["required", "optional"]) {
    if (env[kind] === undefined) continue;
    if (!Array.isArray(env[kind])) {
      errors.push(`${label}.env.${kind}: must be an array of env var names`);
      continue;
    }
    for (const v of env[kind]) {
      if (typeof v !== "string" || !ENV_NAME_RE.test(v)) {
        errors.push(`${label}.env.${kind}: '${v}' is not a valid env var name`);
      } else if (!out[kind].includes(v)) {
        out[kind].push(v);
      }
    }
  }
  out.optional = out.optional.filter((v) => !out.required.includes(v));
  return out;
}

// Validate and normalize a `system` declaration (spec/AGENTS-DEPS-SPEC.md §6.1) to
// {apt?, playwrightBrowsers?} — only the keys actually given are present, so a
// caller can tell "not requested" (key absent) apart from "explicitly empty"
// (key present as `[]`, e.g. to opt a package out of Playwright
// auto-derivation — §6.2). Pushes problems onto `errors` and returns a
// normalized block, or undefined when no `system` was declared at all.
function normalizeSystem(system, label, errors) {
  if (system === undefined) return undefined;
  if (!isPlainObject(system)) {
    errors.push(`${label}: 'system' must be an object`);
    return undefined;
  }
  errors.push(...unknownFieldErrors(system, SYSTEM_FIELDS, `${label}.system`));
  const out = {};
  if (system.apt !== undefined) {
    if (!isStringArray(system.apt)) errors.push(`${label}.system.apt: must be an array of (non-empty) strings`);
    else out.apt = [...new Set(system.apt)];
  }
  if (system.playwrightBrowsers !== undefined) {
    if (!isStringArray(system.playwrightBrowsers)) errors.push(`${label}.system.playwrightBrowsers: must be an array of (non-empty) strings`);
    else out.playwrightBrowsers = [...new Set(system.playwrightBrowsers)];
  }
  return out;
}

// Validate and normalize a manifest-only `heartbeat` block
// (spec/PLAN-proactive-agent-delivery.md §3/§4.1/§4.3). Deploy-only — callers must
// never accept this from a package's own openclaw.agent.json5 (enforced by
// keeping it out of PACKAGE_FIELDS, checked separately in lintPostfetch).
// `to`/`target`/`accountId`/`session`/`prompt` are passed through verbatim,
// including any `${VAR}` placeholder — resolution happens in sync-agents.sh
// (§4.4), never here (the compiler is value-blind). Pushes problems onto
// `errors`/`warnings` and returns a normalized block, or undefined when no
// `heartbeat` was declared at all.
function normalizeHeartbeat(heartbeat, label, errors, warnings) {
  if (heartbeat === undefined) return undefined;
  if (!isPlainObject(heartbeat)) {
    errors.push(`${label}: 'heartbeat' must be an object`);
    return undefined;
  }
  errors.push(...unknownFieldErrors(heartbeat, HEARTBEAT_FIELDS, `${label}.heartbeat`));
  const out = {};

  if (heartbeat.every !== undefined) {
    if (typeof heartbeat.every !== "string" || !DURATION_RE.test(heartbeat.every.trim())) {
      errors.push(`${label}.heartbeat.every: must be a duration like "30m", "2h", "45s" (got ${JSON.stringify(heartbeat.every)})`);
    } else {
      out.every = heartbeat.every.trim();
    }
  }

  if (heartbeat.activeHours !== undefined) {
    if (!isPlainObject(heartbeat.activeHours)) {
      errors.push(`${label}.heartbeat.activeHours: must be an object`);
    } else {
      errors.push(...unknownFieldErrors(heartbeat.activeHours, HEARTBEAT_ACTIVE_HOURS_FIELDS, `${label}.heartbeat.activeHours`));
      const ah = {};
      for (const field of ["start", "end", "timezone"]) {
        if (heartbeat.activeHours[field] === undefined) continue;
        if (typeof heartbeat.activeHours[field] !== "string" || !heartbeat.activeHours[field].trim()) {
          errors.push(`${label}.heartbeat.activeHours.${field}: must be a non-empty string`);
        } else {
          ah[field] = heartbeat.activeHours[field].trim();
        }
      }
      out.activeHours = ah;
    }
  }

  for (const field of ["target", "to", "accountId", "session", "prompt"]) {
    if (heartbeat[field] === undefined) continue;
    if (typeof heartbeat[field] !== "string" || !heartbeat[field].trim()) {
      errors.push(`${label}.heartbeat.${field}: must be a non-empty string`);
    } else {
      out[field] = heartbeat[field].trim();
    }
  }

  if (heartbeat.directPolicy !== undefined) {
    if (typeof heartbeat.directPolicy !== "string" || !HEARTBEAT_DIRECT_POLICIES.has(heartbeat.directPolicy)) {
      errors.push(`${label}.heartbeat.directPolicy: must be one of ${[...HEARTBEAT_DIRECT_POLICIES].join("/")} (got ${JSON.stringify(heartbeat.directPolicy)})`);
    } else {
      out.directPolicy = heartbeat.directPolicy;
    }
  }

  for (const field of ["isolatedSession", "skipWhenBusy", "lightContext"]) {
    if (heartbeat[field] === undefined) continue;
    if (typeof heartbeat[field] !== "boolean") {
      errors.push(`${label}.heartbeat.${field}: must be a boolean`);
    } else {
      out[field] = heartbeat[field];
    }
  }

  for (const field of ["timeoutSeconds", "ackMaxChars"]) {
    if (heartbeat[field] === undefined) continue;
    if (!(typeof heartbeat[field] === "number" && Number.isFinite(heartbeat[field]) && heartbeat[field] > 0)) {
      errors.push(`${label}.heartbeat.${field}: must be a positive finite number`);
    } else {
      out[field] = heartbeat[field];
    }
  }

  // §4.3.3/§4.3.4 — the exact silent-drop bug this feature exists to prevent:
  // `every` with no `target` never resolves ("none", §2), and `to` alone
  // (no `target`) is inert (targets-CEmdA82a.js:33-40's rawTarget branch).
  if (out.every !== undefined && out.target === undefined) {
    warnings.push(`${label}.heartbeat: 'every' is set but 'target' is not — the heartbeat will resolve to target "none" and silently drop every reply (spec/PLAN-proactive-agent-delivery.md §2). Set 'target'.`);
  }
  if (out.to !== undefined && out.target === undefined) {
    warnings.push(`${label}.heartbeat: 'to' is set but 'target' is not — 'to' alone never resolves a destination. Set 'target'.`);
  }

  return out;
}

// Cosmetic only (staging-dir naming) — not load-bearing for correctness.
function slugify(source) {
  let s = String(source).trim().toLowerCase();
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, ""); // https://, ssh://
  s = s.replace(/^[^@/]+@/, ""); // git@
  s = s.replace(/^(github\.com|gitlab\.com|bitbucket\.org)[:/]/, "");
  s = s.replace(/\.git$/, "");
  s = s.replace(/[^a-z0-9]+/g, "-");
  s = s.replace(/^-+|-+$/g, "");
  return s || "agent";
}

function dedupeSlugs(entries) {
  const seen = new Map();
  for (const e of entries) {
    const base = e.slug;
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    if (n > 1) e.slug = `${base}-${n}`;
  }
}

// Best-effort only: we can't know a ref's true kind without contacting the
// remote. Anything that isn't clearly a SHA or a version-ish tag is flagged
// as "looks like a branch" per spec/AGENTS-PLUGINS.md §4.2 (warning, not an error).
function looksLikeBranch(ref) {
  if (/^[0-9a-f]{7,40}$/i.test(ref)) return false; // SHA (or short SHA)
  if (/^v?\d+(\.\d+){0,3}([.-].*)?$/i.test(ref)) return false; // v1.2.0, 1.2.3, 2026.6.11
  return true;
}

// Git sources are either a URL (scheme://...) or scp-like shorthand
// (user@host:path, e.g. git@github.com:acme/repo.git). Anything else —
// including a bare relative path with no leading "./", per the §11 default
// manifest's own `source: "examples/agents/echo-bot"` — is a local path.
function isLocalSource(source) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) return false;
  if (/^[^\s/]+@[^\s:]+:/.test(source)) return false;
  return true;
}

function parseManifest(manifestText) {
  let raw;
  try {
    raw = JSON5.parse(manifestText);
  } catch (e) {
    return fail([`agents.manifest.json5: JSON5 parse error: ${e.message}`]);
  }
  if (!isPlainObject(raw)) {
    return fail(["agents.manifest.json5: root must be an object"]);
  }

  const errors = [];
  const warnings = [];
  errors.push(...unknownFieldErrors(raw, MANIFEST_TOP_FIELDS, "agents.manifest.json5"));

  const coordinator = { ...COORDINATOR_DEFAULTS };
  if (raw.coordinator !== undefined) {
    if (!isPlainObject(raw.coordinator)) {
      errors.push("agents.manifest.json5: 'coordinator' must be an object");
    } else {
      errors.push(...unknownFieldErrors(raw.coordinator, COORDINATOR_FIELDS, "coordinator"));
      Object.assign(coordinator, raw.coordinator);
    }
  }
  if (coordinator.id !== undefined && (typeof coordinator.id !== "string" || !ID_RE.test(coordinator.id))) {
    errors.push(`coordinator.id '${coordinator.id}' must match ${ID_RE}`);
  }

  // identity/soul/mode: normalize now that `coordinator` holds the raw
  // (unvalidated) fields merged over defaults above. `explicitIdentity`/
  // `explicitSoul` track whether the MANIFEST actually configured these
  // (vs. `identity` ending up populated only via the always-on
  // derive-from-name fallback) — the direct-mode "ignored" warning (§A.5)
  // should fire only for a deployer's real config, not for every
  // single-agent deployment via the harmless derived default.
  const rawIdentity = coordinator.identity;
  const rawSoul = coordinator.soul;
  const explicitIdentity = rawIdentity !== undefined;
  const explicitSoul = rawSoul !== undefined;
  coordinator.identity = normalizeCoordinatorIdentity(rawIdentity, errors, warnings, undefined);
  if (coordinator.identity === undefined) {
    coordinator.identity = deriveIdentityFromName(coordinator.name);
  }
  coordinator.soul = normalizeCoordinatorSoul(rawSoul, errors, warnings);
  coordinator._explicitIdentity = explicitIdentity;
  coordinator._explicitSoul = explicitSoul;

  if (coordinator.mode === undefined) {
    coordinator.mode = COORDINATOR_DEFAULTS.mode;
  } else if (typeof coordinator.mode !== "string" || !COORDINATOR_MODES.has(coordinator.mode)) {
    errors.push(`coordinator.mode '${coordinator.mode}' must be one of ${[...COORDINATOR_MODES].join("/")}`);
  }

  if (!Array.isArray(raw.agents)) {
    errors.push("agents.manifest.json5: 'agents' must be an array");
    return errors.length ? fail(errors, warnings) : ok({ coordinator, agents: [] }, warnings);
  }

  const agents = [];
  const explicitIds = new Map(); // id -> [indices]
  raw.agents.forEach((entry, index) => {
    const label = `agents[${index}]`;
    if (!isPlainObject(entry)) {
      errors.push(`${label}: must be an object`);
      return;
    }
    errors.push(...unknownFieldErrors(entry, MANIFEST_AGENT_FIELDS, label));

    if (typeof entry.source !== "string" || !entry.source.trim()) {
      errors.push(`${label}: 'source' is required`);
    }
    const enabled = entry.enabled === undefined ? true : entry.enabled;
    if (typeof enabled !== "boolean") {
      errors.push(`${label}: 'enabled' must be a boolean`);
    }
    const source = typeof entry.source === "string" ? entry.source.trim() : "";
    const local = source ? isLocalSource(source) : false;
    const ref = entry.ref === undefined ? null : entry.ref;
    if (!local) {
      if (typeof ref !== "string" || !ref.trim()) {
        errors.push(`${label} (source=${source || "?"}): 'ref' is required for git sources`);
      } else if (looksLikeBranch(ref)) {
        warnings.push(`${label} (source=${source}): ref '${ref}' looks like a branch name — prefer a tag or SHA (branch pins are mutable)`);
      }
    }

    if (entry.id !== undefined) {
      if (typeof entry.id !== "string" || !ID_RE.test(entry.id)) {
        errors.push(`${label}: id '${entry.id}' must match ${ID_RE}`);
      } else {
        if (entry.id === coordinator.id) {
          errors.push(`${label}: id '${entry.id}' claims the coordinator's id ('${coordinator.id}') — reserved`);
        }
        const list = explicitIds.get(entry.id) || [];
        list.push(index);
        explicitIds.set(entry.id, list);
      }
    }

    if (entry.tools !== undefined) {
      if (!isPlainObject(entry.tools)) errors.push(`${label}: 'tools' must be an object`);
      else {
        errors.push(...unknownFieldErrors(entry.tools, TOOLS_REQUEST_FIELDS, `${label}.tools`));
        if (entry.tools.alsoAllow !== undefined && !isStringArray(entry.tools.alsoAllow)) {
          errors.push(`${label}: 'tools.alsoAllow' must be an array of (non-empty) strings`);
        }
      }
    }
    if (entry.identity !== undefined) {
      if (!isPlainObject(entry.identity)) errors.push(`${label}: 'identity' must be an object`);
      else errors.push(...unknownFieldErrors(entry.identity, IDENTITY_FIELDS, `${label}.identity`));
    }
    for (const arrField of ["skills", "disableSkills", "denyTools"]) {
      if (entry[arrField] !== undefined && !Array.isArray(entry[arrField])) {
        errors.push(`${label}: '${arrField}' must be an array`);
      }
    }
    // Validate a manifest-side env override statically (fail-fast, before any
    // fetch). A package-side env block is validated later, in post-fetch.
    const envOverride = normalizeEnv(entry.env, label, errors);
    const systemOverride = normalizeSystem(entry.system, label, errors);
    const heartbeatOverride = normalizeHeartbeat(entry.heartbeat, label, errors, warnings);
    if (entry.allowInstallScripts !== undefined && typeof entry.allowInstallScripts !== "boolean") {
      errors.push(`${label}: 'allowInstallScripts' must be a boolean`);
    }
    if (entry.allowSystemDeps !== undefined && typeof entry.allowSystemDeps !== "boolean") {
      errors.push(`${label}: 'allowSystemDeps' must be a boolean`);
    }
    if (entry.timeoutMs !== undefined && !(typeof entry.timeoutMs === "number" && Number.isFinite(entry.timeoutMs) && entry.timeoutMs > 0)) {
      errors.push(`${label}: 'timeoutMs' must be a positive finite number`);
    }

    agents.push({
      index,
      source,
      ref: local ? null : ref,
      enabled,
      isLocal: local,
      slug: slugify(source || `agent-${index}`),
      explicitId: entry.id || null,
      allowInstallScripts: entry.allowInstallScripts === true,
      allowSystemDeps: entry.allowSystemDeps === true,
      overrides: {
        name: entry.name,
        role: entry.role,
        tools: entry.tools,
        model: entry.model,
        skills: entry.skills,
        identity: entry.identity,
        // Presence-tracked separately from the normalized value: an explicit
        // `env: {}` in the manifest should still override (blank out) a
        // package's env request, so we key "was it given?" off entry.env.
        env: entry.env,
        envNormalized: envOverride,
        // Same presence-tracking as env: an explicit `system: {}` overrides
        // (blanks out) a package's system request wholesale.
        system: entry.system,
        systemNormalized: systemOverride,
        disableSkills: entry.disableSkills || [],
        denyTools: entry.denyTools || [],
        timeoutMs: entry.timeoutMs,
        routeHint: entry.routeHint,
        taskHint: entry.taskHint,
        thinking: entry.thinking,
        dispatch: entry.dispatch,
        heartbeat: heartbeatOverride,
      },
    });
  });

  for (const [id, indices] of explicitIds) {
    if (indices.length > 1) {
      errors.push(`duplicate explicit id '${id}' at agents[${indices.join(", ")}]`);
    }
  }
  dedupeSlugs(agents.filter((a) => a.enabled));

  if (errors.length) return fail(errors, warnings);
  return ok({ coordinator, agents }, warnings);
}

function lintStatic(input) {
  const res = parseManifest(input.manifestText);
  if (!res.ok) return res;
  return ok(
    {
      coordinator: res.data.coordinator,
      agents: res.data.agents.map((a) => ({
        index: a.index,
        source: a.source,
        ref: a.ref,
        enabled: a.enabled,
        isLocal: a.isLocal,
        slug: a.slug,
        explicitId: a.explicitId,
      })),
    },
    res.warnings
  );
}

function lintPostfetch(input) {
  const res = parseManifest(input.manifestText);
  if (!res.ok) return res;
  const { coordinator, agents } = res.data;
  const errors = [];
  const warnings = [...res.warnings];
  const packagesBySlug = new Map((input.packages || []).map((p) => [p.slug, p]));

  const effectiveAgents = [];
  const seenIds = new Map();

  for (const a of agents) {
    if (!a.enabled) continue;
    const label = `agents[${a.index}] (source=${a.source}, slug=${a.slug})`;
    const pkg = packagesBySlug.get(a.slug);
    if (!pkg) {
      errors.push(`${label}: internal error — no staged package data for this slug`);
      continue;
    }
    if (pkg.hasEnvFile) {
      errors.push(`${label}: .env found in package workspace/ — refusing to sync (secrets must come from the deployment's own .env, never an agent repo)`);
      continue;
    }
    if (!pkg.hasAgentsMd) {
      errors.push(`${label}: workspace/AGENTS.md is missing — it is the only REQUIRED file in an agent package`);
      continue;
    }

    let packageConfig = {};
    if (pkg.agentJson5Text != null) {
      try {
        packageConfig = JSON5.parse(pkg.agentJson5Text);
      } catch (e) {
        errors.push(`${label}: openclaw.agent.json5 failed to parse: ${e.message}`);
        continue;
      }
      if (!isPlainObject(packageConfig)) {
        errors.push(`${label}: openclaw.agent.json5 root must be an object`);
        continue;
      }
      errors.push(...unknownFieldErrors(packageConfig, PACKAGE_FIELDS, `${label} openclaw.agent.json5`));
    }

    // Effective config = package request, overridden per top-level field by
    // the manifest entry (shallow — nested objects like `tools`/`identity`
    // replace wholesale, they are not deep-merged; see spec/AGENTS-PLUGINS.md §4).
    const ov = a.overrides;
    const effective = {
      id: a.explicitId || packageConfig.id,
      name: ov.name !== undefined ? ov.name : packageConfig.name,
      role: ov.role !== undefined ? ov.role : packageConfig.role,
      tools: ov.tools !== undefined ? ov.tools : packageConfig.tools,
      model: ov.model !== undefined ? ov.model : packageConfig.model,
      skills: ov.skills !== undefined ? ov.skills : packageConfig.skills,
      identity: ov.identity !== undefined ? ov.identity : packageConfig.identity,
    };

    // Effective env (§7.2): a manifest `env` (even `{}`) overrides the
    // package's request wholesale; otherwise use the package's own block.
    // The manifest side was already validated in parseManifest; validate the
    // package side here (it's only now been parsed).
    const effectiveEnv = ov.env !== undefined
      ? ov.envNormalized
      : normalizeEnv(packageConfig.env, `${label} openclaw.agent.json5`, errors);

    // Effective system (spec/AGENTS-DEPS-SPEC.md §6.1): same override-wholesale
    // pattern as env — a manifest `system` (even `{}`) replaces the package's
    // request; otherwise use the package's own block (validated here, now
    // that packageConfig has been parsed).
    const effectiveSystem = ov.system !== undefined
      ? ov.systemNormalized
      : normalizeSystem(packageConfig.system, `${label} openclaw.agent.json5`, errors);

    if (!effective.id || typeof effective.id !== "string") {
      errors.push(`${label}: no id resolvable — package ships no openclaw.agent.json5 id and the manifest gives no override id`);
      continue;
    }
    if (!ID_RE.test(effective.id)) {
      errors.push(`${label}: effective id '${effective.id}' must match ${ID_RE}`);
      continue;
    }
    if (effective.id === coordinator.id) {
      errors.push(`${label}: effective id '${effective.id}' claims the coordinator's id ('${coordinator.id}') — reserved`);
      continue;
    }
    const dupe = seenIds.get(effective.id);
    if (dupe) {
      errors.push(`duplicate effective id '${effective.id}': ${dupe} and ${label}`);
      continue;
    }
    seenIds.set(effective.id, label);

    if (effective.tools !== undefined) {
      if (!isPlainObject(effective.tools)) errors.push(`${label}: effective 'tools' must be an object`);
      else {
        errors.push(...unknownFieldErrors(effective.tools, TOOLS_REQUEST_FIELDS, `${label} effective tools`));
        if (effective.tools.alsoAllow !== undefined && !isStringArray(effective.tools.alsoAllow)) {
          errors.push(`${label}: effective 'tools.alsoAllow' must be an array of (non-empty) strings`);
        }
      }
    }
    if (effective.identity !== undefined && !isPlainObject(effective.identity)) {
      errors.push(`${label}: effective 'identity' must be an object`);
    }

    // Capability subtraction (§7): drop disableSkills from an explicit
    // allowlist (only if one exists — an omitted allowlist stays omitted,
    // since skip-copying the directory already prevents that skill loading
    // regardless of any allowlist), and compute which skill dirs to skip
    // copying, matched on SKILL.md frontmatter name (dir basename fallback).
    const disableSkills = ov.disableSkills || [];
    const denyTools = ov.denyTools || [];
    let effectiveSkills = effective.skills;
    if (Array.isArray(effectiveSkills) && disableSkills.length) {
      effectiveSkills = effectiveSkills.filter((s) => !disableSkills.includes(s));
    }
    const skillDirsToSkip = (pkg.skillDirs || [])
      .filter((d) => disableSkills.includes(d.frontmatterName || d.dirBasename))
      .map((d) => d.dirBasename);

    const tools = {};
    if (effective.tools && effective.tools.profile) tools.profile = effective.tools.profile;
    if (effective.tools && Array.isArray(effective.tools.alsoAllow) && effective.tools.alsoAllow.length) {
      tools.alsoAllow = effective.tools.alsoAllow;
    }
    if (denyTools.length) tools.deny = denyTools;

    const timeoutMs = ov.timeoutMs !== undefined ? ov.timeoutMs : coordinator.defaultTimeoutMs;
    const routeHint = ov.routeHint || effective.role || "(no role/routeHint given — edit the manifest)";
    if (!ov.routeHint && !effective.role) {
      warnings.push(`${label}: no role (package) or routeHint (manifest) given — coordinator routing table will show a placeholder for '${effective.id}'`);
    }
    if (ov.taskHint !== undefined && (typeof ov.taskHint !== "string" || !ov.taskHint.trim())) {
      errors.push(`${label}: 'taskHint' must be a non-empty string`);
    }
    const taskHint = typeof ov.taskHint === "string" ? ov.taskHint.trim() : undefined;
    if (ov.thinking !== undefined && (typeof ov.thinking !== "string" || !ov.thinking.trim())) {
      errors.push(`${label}: 'thinking' must be a non-empty string (e.g. "off", "low")`);
    }
    const thinking = typeof ov.thinking === "string" ? ov.thinking.trim() : undefined;
    const dispatch = ov.dispatch === undefined ? "spawn" : ov.dispatch;
    if (!DISPATCH_MODES.has(dispatch)) {
      errors.push(`${label}: 'dispatch' must be one of ${[...DISPATCH_MODES].join("/")} (got '${ov.dispatch}')`);
    }
    if (thinking !== undefined && !KNOWN_THINKING_LEVELS.has(thinking)) {
      warnings.push(`${label}: thinking '${thinking}' is not one of the known levels (${[...KNOWN_THINKING_LEVELS].join(", ")}) — passing through anyway in case the runtime supports it`);
    }

    effectiveAgents.push({
      slug: a.slug,
      id: effective.id,
      name: effective.name || undefined,
      model: effective.model || undefined,
      identity: effective.identity || undefined,
      skills: effectiveSkills,
      tools: Object.keys(tools).length ? tools : undefined,
      routeHint,
      taskHint,
      thinking,
      dispatch,
      timeoutMs,
      disableSkills,
      denyTools,
      skillDirsToSkip,
      hasDisabledFeatures: disableSkills.length > 0 || denyTools.length > 0,
      env: effectiveEnv || { required: [], optional: [] },
      allowInstallScripts: a.allowInstallScripts === true,
      system: effectiveSystem || undefined,
      allowSystemDeps: a.allowSystemDeps === true,
      heartbeat: ov.heartbeat || undefined,
    });
  }

  // Direct mode (§B.1): "auto" (default) picks direct mode iff exactly one
  // agent is enabled; "always" keeps the coordinator regardless; "never"
  // forces direct mode and is an error with >1 enabled agent (nothing could
  // route). Zero enabled agents always keeps the coordinator (existing
  // sync-agents.sh:501 warning covers that case elsewhere).
  const mode = coordinator.mode || "auto";
  let directMode = false;
  if (mode === "always") {
    directMode = false;
  } else if (mode === "never") {
    directMode = true;
    if (effectiveAgents.length > 1) {
      errors.push(`coordinator.mode is 'never' (direct mode forced) but ${effectiveAgents.length} agents are enabled — direct mode requires exactly one agent to route to`);
    }
  } else {
    directMode = effectiveAgents.length === 1;
  }

  if (directMode) {
    // Only warn when the MANIFEST actually configured identity/soul — the
    // always-on derive-from-name fallback (§A.1) would otherwise fire this
    // warning on every single-agent deployment, even ones that never touched
    // `coordinator` at all.
    if (coordinator._explicitIdentity || coordinator._explicitSoul) {
      warnings.push("direct mode is active (no coordinator) — coordinator.identity/coordinator.soul are configured but ignored; they only apply when the coordinator is present");
    }
    for (const a of effectiveAgents) {
      if (a.taskHint) {
        warnings.push(`direct mode is active — '${a.id}'.taskHint is no longer injected (there is no router to append it). Dropped taskHint text (confirm the same rule lives in '${a.id}'s own workspace/AGENTS.md):\n    ${a.taskHint}`);
      }
      if (a.dispatch === "send") {
        warnings.push(`direct mode is active — '${a.id}'.dispatch is dispatch/routing metadata interpreted by the router and is inert with no coordinator`);
      }
      if (a.thinking !== undefined) {
        warnings.push(`direct mode is active — '${a.id}'.thinking is dispatch metadata interpreted by the router and is inert with no coordinator`);
      }
    }
  }

  if (errors.length) return fail(errors, warnings);
  return ok({ coordinator, effectiveAgents, directMode }, warnings);
}

function assemble(input) {
  const { coordinator, effectiveAgents, currentAgentsList } = input;
  const warnings = [];
  // sessions_spawn has one configured run timeout for all native subagents,
  // not a per-call timeout. Use the largest specialist completion budget so a
  // slow specialist is not killed merely because a faster one is also wired
  // into the same deployment. Per-row timeoutMs remains a user-facing estimate
  // in the generated routing table.
  const subagentRunTimeoutSeconds = Math.max(
    1,
    ...effectiveAgents.map((a) => Math.ceil(a.timeoutMs / 1000))
  );

  // Direct mode (§B.1): "auto" (default) picks direct mode iff exactly one
  // agent is enabled; "always" keeps the coordinator; "never" forces direct
  // mode (lintPostfetch already errored if that's impossible with >1 agent).
  const mode = coordinator.mode || "auto";
  const directMode = mode === "never" || (mode === "auto" && effectiveAgents.length === 1);

  const specialistEntries = effectiveAgents.map((a) => {
    const entry = {
      id: a.id,
      workspace: `/home/node/.openclaw/agents/${a.id}/workspace`,
      agentDir: `/home/node/.openclaw/agents/${a.id}/agent`,
    };
    if (a.name) entry.name = a.name;
    if (a.model) entry.model = a.model;
    if (a.identity) entry.identity = a.identity;
    if (a.skills !== undefined) entry.skills = a.skills;
    if (a.tools) entry.tools = a.tools;
    // §4.5 — the agent that owns the output carries the heartbeat, unchanged
    // across direct mode and coordinator mode (mode-independence requirement).
    // §4.6 — house policy fills in any field the agent's own block left unset
    // (a per-agent heartbeat is NOT deep-merged with defaults by the runtime,
    // so it is materialized here, once, per entry).
    if (a.heartbeat) {
      entry.heartbeat = {
        directPolicy: HEARTBEAT_HOUSE_DEFAULTS.directPolicy,
        activeHours: HEARTBEAT_HOUSE_DEFAULTS.activeHours,
        ...a.heartbeat,
      };
    }
    return entry;
  });

  let newAgentsList;
  let newSpecialistIds;
  let coordinatorTools;

  if (directMode) {
    // §B.3: the single agent becomes agents.list[0] with default:true; no
    // coordinator entry at all. It keeps its own package-declared `tools` —
    // no relay toolset is granted (nothing to delegate to with no router).
    const only = { ...specialistEntries[0], default: true };
    newAgentsList = [only];
    newSpecialistIds = [only.id];
    coordinatorTools = null;
  } else {
    const coordinatorEntry = {
      id: coordinator.id,
      default: true,
      // A native subagent run records the requester's channel/account/target and
      // emits a completion event back to that requester (the spawn registration
      // does this — no extra subscription step needed). `message` delivers
      // results/acks to the current source conversation without hardcoding
      // Discord/Slack/etc.
      //
      // sessions_yield is deliberately ABSENT: completions arrive without it
      // (verified repeatedly), and when the model could call it, it treated
      // yield as "wait silently" and ended dispatch turns with NO_REPLY —
      // suppressing the user-facing acknowledgement (observed live on
      // sonnet-5, 2026-07-17).
      //
      // sessions_send appears ONLY when a send-mode specialist exists: it is
      // the synchronous request/reply primitive for quick stateful responders
      // (dispatch: "send"), and granting it unconditionally invites the model
      // to misuse it for long jobs (the original false-timeout failure).
      tools: {
        profile: "full",
        allow: [
          "sessions_list",
          "sessions_history",
          "sessions_spawn",
          ...(effectiveAgents.some((a) => a.dispatch === "send") ? ["sessions_send"] : []),
          "message",
        ],
      },
      subagents: {
        delegationMode: "prefer",
        allowAgents: effectiveAgents.map((a) => a.id),
      },
      workspace: "/home/node/.openclaw/workspace",
    };
    if (coordinator.name) coordinatorEntry.name = coordinator.name;
    if (coordinator.identity) coordinatorEntry.identity = coordinator.identity;

    newAgentsList = [coordinatorEntry, ...specialistEntries];
    newSpecialistIds = specialistEntries.map((e) => e.id);
    coordinatorTools = coordinatorEntry.tools;
  }

  const patch = {
    agents: {
      list: newAgentsList,
      defaults: {
        skipBootstrap: true,
        subagents: {
          runTimeoutSeconds: subagentRunTimeoutSeconds,
        },
        cliBackends: {
          "claude-cli": {
            reliability: { watchdog: { resume: { noOutputTimeoutMs: 180000 } } },
          },
        },
      },
    },
    tools: {
      sessions: { visibility: "all" },
      // Despite the schema's "Agent-to-Agent Target Allow" title, runtime
      // testing (2026-07-09, image 2026.6.11) showed the CALLING agent must
      // also be in `allow`, not just the callee — a coordinator-only-missing
      // allow entry fails `sessions_send` with a `forbidden` session status.
      // Include the coordinator alongside every specialist rather than
      // relying on the schema description alone. In direct mode there is no
      // coordinator and no A2A traffic (one agent, nothing to delegate to).
      agentToAgent: directMode
        ? { enabled: false, allow: newSpecialistIds }
        : { enabled: true, allow: [coordinator.id, ...newSpecialistIds] },
    },
    session: { agentToAgent: { maxPingPongTurns: coordinator.maxPingPongTurns } },
  };

  const current = Array.isArray(currentAgentsList) ? currentAgentsList : [];
  const currentSpecialistIds = current.filter((e) => e && e.id !== coordinator.id).map((e) => e.id);

  // An entry is "foreign" (hand-added, outside the manifest) if it isn't the
  // coordinator, isn't in the list we're about to write, AND its workspace
  // doesn't already match the path convention a sync would generate for that
  // id. That last clause is what lets "delete an entry from the manifest,
  // re-sync" drop it cleanly without --prune (spec/AGENTS-PLUGINS.md §5.1 promises
  // this is idempotent/residue-free) — a workspace at the sync-owned path is
  // strong evidence a *previous* sync put it there, not a human. In direct
  // mode a leftover coordinator.id entry from a PREVIOUS coordinator-mode sync
  // is sync-owned residue (§5.1), not foreign — same idempotency rule, just
  // for the coordinator's own id instead of a specialist's.
  const foreignIds = [];
  for (const e of current) {
    if (!e || typeof e.id !== "string") continue;
    if (e.id === coordinator.id) continue;
    if (newSpecialistIds.includes(e.id)) continue;
    const ownedWorkspace = `/home/node/.openclaw/agents/${e.id}/workspace`;
    if (e.workspace === ownedWorkspace) continue;
    foreignIds.push(e.id);
  }

  const summary = {
    added: newSpecialistIds.filter((id) => !currentSpecialistIds.includes(id)),
    removed: currentSpecialistIds.filter((id) => !newSpecialistIds.includes(id)),
    kept: newSpecialistIds.filter((id) => currentSpecialistIds.includes(id)),
  };

  const coordinatorRoutingRows = effectiveAgents.map((a) => ({
    id: a.id,
    routeHint: a.routeHint,
    taskHint: a.taskHint ?? null,
    thinking: a.thinking ?? null,
    dispatch: a.dispatch ?? "spawn",
    timeoutMs: a.timeoutMs,
  }));

  // Rendered persona files (§A.2) — text only; the shell writes them to disk
  // and skips this entirely in direct mode (no coordinator workspace).
  const soulMd = renderSoulMd(coordinator.soul);
  const identityForFile = coordinator.identity || {};
  const identityMd = renderIdentityMd(identityForFile);

  return ok({
    patch,
    foreignIds,
    summary,
    coordinatorRoutingRows,
    coordinatorName: coordinator.name,
    coordinatorTools,
    maxPingPongTurns: coordinator.maxPingPongTurns,
    subagentRunTimeoutSeconds,
    directMode,
    soulMd,
    identityMd,
    soulFile: (coordinator.soul && coordinator.soul.file) || null,
  }, warnings);
}

function run(input) {
  switch (input.phase) {
    case "lint-static":
      return lintStatic(input);
    case "lint-postfetch":
      return lintPostfetch(input);
    case "assemble":
      return assemble(input);
    default:
      return fail([`unknown phase '${input.phase}'`]);
  }
}

// Guarded so this file can be concatenated ahead of a test script (piped to
// the same in-image `node`, no INPUT defined) purely for its function
// declarations, without trying to execute a phase — see
// scripts/lib/manifest-compiler.test.js / scripts/test-compiler.sh.
if (typeof INPUT !== "undefined") {
  process.stdout.write(JSON.stringify(run(INPUT)));
}
