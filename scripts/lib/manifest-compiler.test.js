// Unit tests for scripts/lib/manifest-compiler.js (spec/AGENTS-DEPS-SPEC.md §11
// checklist: "Compiler unit tests (pure INPUT→output)"). Run via
// scripts/test-compiler.sh, which concatenates manifest-compiler.js with this
// file and pipes the result to the pinned image's `node` — the same trick
// scripts/sync-agents.sh uses to inject `const INPUT` (so `require("json5")`
// resolves without any host node dependency). Every function referenced below
// (lintStatic, lintPostfetch, assemble, ...) is a plain top-level declaration
// in the concatenated compiler file, visible here with no require/module
// plumbing — the compiler file's own auto-run line is guarded off since no
// `INPUT` global is defined in this invocation.

const assert = require("assert");

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (e) {
    console.error(`FAIL: ${name}\n${e.stack}`);
    process.exitCode = 1;
  }
}

function baseManifestObj(agentOverrides) {
  return {
    agents: [
      Object.assign({ source: "../local-pkg", ref: null, id: "widget" }, agentOverrides),
    ],
  };
}

function pkgDoc(overrides) {
  return Object.assign(
    { slug: "local-pkg", hasAgentsMd: true, hasEnvFile: false, agentJson5Text: null, skillDirs: [] },
    overrides
  );
}

// --- system / allowSystemDeps: manifest-level (static) validation ---------

test("system: unknown sub-field errors", () => {
  const text = JSON.stringify(baseManifestObj({ system: { bogus: true } }));
  const res = lintStatic({ manifestText: text });
  assert.strictEqual(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("system") && e.includes("bogus")), res.errors.join("\n"));
});

test("system.apt must be an array of strings", () => {
  const text = JSON.stringify(baseManifestObj({ system: { apt: "libmagic1" } }));
  const res = lintStatic({ manifestText: text });
  assert.strictEqual(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("system.apt")), res.errors.join("\n"));
});

test("system.playwrightBrowsers must be an array of strings", () => {
  const text = JSON.stringify(baseManifestObj({ system: { playwrightBrowsers: [1, 2] } }));
  const res = lintStatic({ manifestText: text });
  assert.strictEqual(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("system.playwrightBrowsers")), res.errors.join("\n"));
});

test("system must be an object, not an array/scalar", () => {
  const text = JSON.stringify(baseManifestObj({ system: "chromium" }));
  const res = lintStatic({ manifestText: text });
  assert.strictEqual(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("'system' must be an object")), res.errors.join("\n"));
});

test("allowSystemDeps must be a boolean", () => {
  const text = JSON.stringify(baseManifestObj({ allowSystemDeps: "yes" }));
  const res = lintStatic({ manifestText: text });
  assert.strictEqual(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("allowSystemDeps")), res.errors.join("\n"));
});

test("valid system + allowSystemDeps passes static lint", () => {
  const text = JSON.stringify(
    baseManifestObj({ system: { apt: ["libmagic1", "poppler-utils"] }, allowSystemDeps: true })
  );
  const res = lintStatic({ manifestText: text });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
});

// --- effective system: manifest overrides package wholesale ---------------

test("manifest system overrides package's system wholesale", () => {
  const manifestText = JSON.stringify(baseManifestObj({ system: { apt: ["poppler-utils"] } }));
  const packages = [
    pkgDoc({ agentJson5Text: JSON.stringify({ id: "widget", system: { apt: ["libmagic1"] } }) }),
  ];
  const res = lintPostfetch({ manifestText, packages });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.deepStrictEqual(res.data.effectiveAgents[0].system.apt, ["poppler-utils"]);
});

test("package system passes through when manifest gives no override", () => {
  const manifestText = JSON.stringify(baseManifestObj({}));
  const packages = [
    pkgDoc({
      agentJson5Text: JSON.stringify({ id: "widget", system: { playwrightBrowsers: ["chromium"] } }),
    }),
  ];
  const res = lintPostfetch({ manifestText, packages });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.deepStrictEqual(res.data.effectiveAgents[0].system.playwrightBrowsers, ["chromium"]);
});

test("empty manifest system:{} blanks out the package's request", () => {
  const manifestText = JSON.stringify(baseManifestObj({ system: {} }));
  const packages = [
    pkgDoc({ agentJson5Text: JSON.stringify({ id: "widget", system: { apt: ["libmagic1"] } }) }),
  ];
  const res = lintPostfetch({ manifestText, packages });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.strictEqual(res.data.effectiveAgents[0].system.apt, undefined);
});

test("package's own invalid system is still validated at postfetch", () => {
  const manifestText = JSON.stringify(baseManifestObj({}));
  const packages = [
    pkgDoc({ agentJson5Text: JSON.stringify({ id: "widget", system: { apt: [123] } }) }),
  ];
  const res = lintPostfetch({ manifestText, packages });
  assert.strictEqual(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("system.apt")), res.errors.join("\n"));
});

test("allowSystemDeps defaults false in effectiveAgents", () => {
  const manifestText = JSON.stringify(baseManifestObj({}));
  const res = lintPostfetch({ manifestText, packages: [pkgDoc({})] });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.strictEqual(res.data.effectiveAgents[0].allowSystemDeps, false);
});

test("allowSystemDeps: true is carried into effectiveAgents", () => {
  const manifestText = JSON.stringify(baseManifestObj({ allowSystemDeps: true }));
  const res = lintPostfetch({ manifestText, packages: [pkgDoc({})] });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.strictEqual(res.data.effectiveAgents[0].allowSystemDeps, true);
});

// --- coordinator entry: requester-aware spawn + push delivery --------------

test("coordinator gets the narrow cross-profile spawn/message tool set (no yield)", () => {
  // mode: "always" — this is a coordinator-path test; a bare single-agent
  // manifest would default to direct mode (§B.1) and never build a coordinator
  // entry at all.
  const manifestText = JSON.stringify({ coordinator: { mode: "always" }, ...baseManifestObj({ role: "Widgets." }) });
  const post = lintPostfetch({ manifestText, packages: [pkgDoc({})] });
  const asm = assemble({
    coordinator: post.data.coordinator,
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm.ok, true, JSON.stringify(asm));
  const coordEntry = asm.data.patch.agents.list[0];
  assert.strictEqual(coordEntry.tools.profile, "full");
  // sessions_yield deliberately absent — it lured the model into ending
  // dispatch turns with NO_REPLY, suppressing the user-facing ack.
  assert.deepStrictEqual(coordEntry.tools.allow, [
    "sessions_list", "sessions_history", "sessions_spawn", "message",
  ]);
  assert.deepStrictEqual(coordEntry.subagents, {
    delegationMode: "prefer",
    allowAgents: ["widget"],
  });
});

test("native subagent timeout uses the largest specialist budget rounded up", () => {
  const effectiveAgents = [
    { id: "fast", timeoutMs: 45001 },
    { id: "slow", timeoutMs: 900000 },
  ];
  const asm = assemble({
    coordinator: { ...COORDINATOR_DEFAULTS },
    effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm.ok, true, JSON.stringify(asm));
  assert.strictEqual(asm.data.subagentRunTimeoutSeconds, 900);
  assert.strictEqual(asm.data.patch.agents.defaults.subagents.runTimeoutSeconds, 900);
});

// --- resume-watchdog raise rides the sync-owned config patch ---------------

test("assemble patch pins the claude-cli resume watchdog at 180s", () => {
  const manifestText = JSON.stringify(baseManifestObj({ role: "Widgets." }));
  const post = lintPostfetch({ manifestText, packages: [pkgDoc({})] });
  const asm = assemble({
    coordinator: post.data.coordinator,
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm.ok, true, JSON.stringify(asm));
  assert.deepStrictEqual(
    asm.data.patch.agents.defaults.cliBackends["claude-cli"].reliability.watchdog.resume,
    { noOutputTimeoutMs: 180000 }
  );
});

// --- taskHint: per-specialist dispatch requirement --------------------------

test("taskHint flows through to coordinator routing rows", () => {
  const manifestText = JSON.stringify(
    baseManifestObj({ role: "Widgets.", taskHint: "Always render the PDF." })
  );
  const post = lintPostfetch({ manifestText, packages: [pkgDoc({})] });
  assert.strictEqual(post.ok, true, JSON.stringify(post));
  assert.strictEqual(post.data.effectiveAgents[0].taskHint, "Always render the PDF.");
  const asm = assemble({
    coordinator: post.data.coordinator,
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm.ok, true, JSON.stringify(asm));
  assert.strictEqual(asm.data.coordinatorRoutingRows[0].taskHint, "Always render the PDF.");
});

test("taskHint defaults to null in routing rows when not given", () => {
  const manifestText = JSON.stringify(baseManifestObj({ role: "Widgets." }));
  const post = lintPostfetch({ manifestText, packages: [pkgDoc({})] });
  const asm = assemble({
    coordinator: post.data.coordinator,
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm.ok, true, JSON.stringify(asm));
  assert.strictEqual(asm.data.coordinatorRoutingRows[0].taskHint, null);
});

test("taskHint must be a non-empty string", () => {
  for (const bad of ["", "   ", 42, { text: "x" }]) {
    const manifestText = JSON.stringify(baseManifestObj({ taskHint: bad }));
    const post = lintPostfetch({ manifestText, packages: [pkgDoc({})] });
    assert.strictEqual(post.ok, false, `expected failure for ${JSON.stringify(bad)}`);
    assert.ok(post.errors.some((e) => e.includes("taskHint")), post.errors.join("\n"));
  }
});

// --- thinking: per-agent spawn-time thinking override ------------------------

test("thinking flows through to coordinator routing rows", () => {
  const manifestText = JSON.stringify(baseManifestObj({ role: "Widgets.", thinking: "off" }));
  const post = lintPostfetch({ manifestText, packages: [pkgDoc({})] });
  assert.strictEqual(post.ok, true, JSON.stringify(post));
  const asm = assemble({
    coordinator: post.data.coordinator,
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm.ok, true, JSON.stringify(asm));
  assert.strictEqual(asm.data.coordinatorRoutingRows[0].thinking, "off");
});

test("thinking defaults to null and warns on unknown level", () => {
  const post0 = lintPostfetch({
    manifestText: JSON.stringify(baseManifestObj({ role: "W." })),
    packages: [pkgDoc({})],
  });
  const asm0 = assemble({
    coordinator: post0.data.coordinator,
    effectiveAgents: post0.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm0.data.coordinatorRoutingRows[0].thinking, null);

  const postWeird = lintPostfetch({
    manifestText: JSON.stringify(baseManifestObj({ role: "W.", thinking: "ultra" })),
    packages: [pkgDoc({})],
  });
  assert.strictEqual(postWeird.ok, true, JSON.stringify(postWeird));
  assert.ok(postWeird.warnings.some((w) => w.includes("thinking")), postWeird.warnings.join("\n"));

  const postBad = lintPostfetch({
    manifestText: JSON.stringify(baseManifestObj({ thinking: "  " })),
    packages: [pkgDoc({})],
  });
  assert.strictEqual(postBad.ok, false);
  assert.ok(postBad.errors.some((e) => e.includes("thinking")), postBad.errors.join("\n"));
});

// --- dispatch: per-agent spawn vs send routing -------------------------------

test("dispatch defaults to spawn; send flows to rows and unlocks sessions_send", () => {
  // mode: "always" — a coordinator-path test; single-agent would otherwise
  // default to direct mode (§B.1) and drop the coordinator tools entirely.
  const postDefault = lintPostfetch({
    manifestText: JSON.stringify({ coordinator: { mode: "always" }, ...baseManifestObj({ role: "W." }) }),
    packages: [pkgDoc({})],
  });
  assert.strictEqual(postDefault.data.effectiveAgents[0].dispatch, "spawn");
  const asmDefault = assemble({
    coordinator: postDefault.data.coordinator,
    effectiveAgents: postDefault.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asmDefault.data.coordinatorRoutingRows[0].dispatch, "spawn");
  assert.ok(!asmDefault.data.patch.agents.list[0].tools.allow.includes("sessions_send"));

  const postSend = lintPostfetch({
    manifestText: JSON.stringify({ coordinator: { mode: "always" }, ...baseManifestObj({ role: "W.", dispatch: "send" }) }),
    packages: [pkgDoc({})],
  });
  assert.strictEqual(postSend.ok, true, JSON.stringify(postSend));
  const asmSend = assemble({
    coordinator: postSend.data.coordinator,
    effectiveAgents: postSend.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asmSend.data.coordinatorRoutingRows[0].dispatch, "send");
  assert.ok(asmSend.data.patch.agents.list[0].tools.allow.includes("sessions_send"));
});

test("dispatch rejects values other than spawn/send", () => {
  const post = lintPostfetch({
    manifestText: JSON.stringify(baseManifestObj({ dispatch: "carrier-pigeon" })),
    packages: [pkgDoc({})],
  });
  assert.strictEqual(post.ok, false);
  assert.ok(post.errors.some((e) => e.includes("dispatch")), post.errors.join("\n"));
});

// --- tools.alsoAllow: additive grant on top of profile (not a replacement) ---

test("tools.alsoAllow must be an array of non-empty strings (static)", () => {
  for (const bad of ["message", 42, [1, 2], [""]]) {
    const text = JSON.stringify(baseManifestObj({ tools: { profile: "coding", alsoAllow: bad } }));
    const res = lintStatic({ manifestText: text });
    assert.strictEqual(res.ok, false, `expected failure for ${JSON.stringify(bad)}`);
    assert.ok(res.errors.some((e) => e.includes("alsoAllow")), res.errors.join("\n"));
  }
});

test("tools.alsoAllow flows through to the effective agent's tools, alongside profile", () => {
  const manifestText = JSON.stringify(baseManifestObj({ tools: { profile: "coding", alsoAllow: ["message"] } }));
  const post = lintPostfetch({ manifestText, packages: [pkgDoc({})] });
  assert.strictEqual(post.ok, true, JSON.stringify(post));
  assert.deepStrictEqual(post.data.effectiveAgents[0].tools, { profile: "coding", alsoAllow: ["message"] });
});

test("tools.alsoAllow reaches the assembled specialist entry unchanged (does not replace profile)", () => {
  const manifestText = JSON.stringify(baseManifestObj({ tools: { profile: "coding", alsoAllow: ["message"] }, role: "W." }));
  const post = lintPostfetch({ manifestText, packages: [pkgDoc({})] });
  const asm = assemble({
    coordinator: { ...COORDINATOR_DEFAULTS, mode: "never" },
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm.ok, true, JSON.stringify(asm));
  const entry = asm.data.patch.agents.list[0];
  assert.deepStrictEqual(entry.tools, { profile: "coding", alsoAllow: ["message"] });
});

test("tools.alsoAllow omitted stays omitted (no empty-array residue)", () => {
  const manifestText = JSON.stringify(baseManifestObj({ tools: { profile: "coding" } }));
  const post = lintPostfetch({ manifestText, packages: [pkgDoc({})] });
  assert.strictEqual(post.ok, true, JSON.stringify(post));
  assert.strictEqual(post.data.effectiveAgents[0].tools.alsoAllow, undefined);
});

// --- regression: existing behavior (env, assemble) stays intact -----------

test("regression: env required/optional validation still works", () => {
  const text = JSON.stringify(baseManifestObj({ env: { required: ["FOO"], optional: ["BAR"] } }));
  const res = lintStatic({ manifestText: text });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
});

test("regression: basic manifest with no system/env still assembles cleanly", () => {
  const manifestText = JSON.stringify(baseManifestObj({ role: "Widgets." }));
  const post = lintPostfetch({ manifestText, packages: [pkgDoc({})] });
  assert.strictEqual(post.ok, true, JSON.stringify(post));
  const asm = assemble({
    coordinator: post.data.coordinator,
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm.ok, true, JSON.stringify(asm));
  assert.deepStrictEqual(asm.data.summary.added, ["widget"]);
});

// --- looksLikeBranch: warning, not error ------------------------------------

test("looksLikeBranch warns on a branch-shaped ref but not on a tag or SHA", () => {
  const manifestObj = (ref) => ({
    agents: [{ source: "git@github.com:acme/repo.git", ref, id: "widget" }],
  });

  const branchRes = lintStatic({ manifestText: JSON.stringify(manifestObj("chore/foo")) });
  assert.strictEqual(branchRes.ok, true, JSON.stringify(branchRes));
  assert.ok(branchRes.warnings.some((w) => w.includes("looks like a branch")), branchRes.warnings.join("\n"));

  const tagRes = lintStatic({ manifestText: JSON.stringify(manifestObj("v1.2.0")) });
  assert.strictEqual(tagRes.ok, true, JSON.stringify(tagRes));
  assert.ok(!tagRes.warnings.some((w) => w.includes("looks like a branch")), tagRes.warnings.join("\n"));

  const shaRes = lintStatic({ manifestText: JSON.stringify(manifestObj("a1b2c3d")) });
  assert.strictEqual(shaRes.ok, true, JSON.stringify(shaRes));
  assert.ok(!shaRes.warnings.some((w) => w.includes("looks like a branch")), shaRes.warnings.join("\n"));
});

// --- duplicate id rejection: explicit (static) vs effective (post-fetch) ---

test("duplicate explicit id in the manifest is a static-lint error", () => {
  const manifestText = JSON.stringify({
    agents: [
      { source: "../pkg-a", ref: null, id: "dup" },
      { source: "../pkg-b", ref: null, id: "dup" },
    ],
  });
  const res = lintStatic({ manifestText });
  assert.strictEqual(res.ok, false);
  assert.ok(res.errors.some((e) => /duplicate explicit id 'dup'/.test(e)), res.errors.join("\n"));
});

test("duplicate effective id (from package openclaw.agent.json5, no manifest override) is a post-fetch error", () => {
  const manifestText = JSON.stringify({
    agents: [
      { source: "../pkg-a", ref: null },
      { source: "../pkg-b", ref: null },
    ],
  });
  const packages = [
    pkgDoc({ slug: "pkg-a", agentJson5Text: JSON.stringify({ id: "dup" }) }),
    pkgDoc({ slug: "pkg-b", agentJson5Text: JSON.stringify({ id: "dup" }) }),
  ];
  const res = lintPostfetch({ manifestText, packages });
  assert.strictEqual(res.ok, false);
  assert.ok(res.errors.some((e) => /duplicate effective id/.test(e)), res.errors.join("\n"));
});

// --- slug dedupe: two local sources slugifying to the same base ------------

test("slug dedupe appends -2 to the second colliding slug", () => {
  const manifestText = JSON.stringify({
    agents: [
      { source: "../pkg", ref: null, id: "one" },
      { source: "./pkg", ref: null, id: "two" },
    ],
  });
  const res = lintStatic({ manifestText });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  const slugs = res.data.agents.map((a) => a.slug);
  assert.deepStrictEqual(slugs, ["pkg", "pkg-2"]);
});

// --- foreign-agent detection -------------------------------------------------

test("foreignIds: hand-added entry at a non-sync-owned workspace is foreign", () => {
  const asm = assemble({
    coordinator: { ...COORDINATOR_DEFAULTS },
    effectiveAgents: [],
    currentAgentsList: [
      { id: "handmade", workspace: "/home/node/.openclaw/workspace/handmade" },
    ],
  });
  assert.strictEqual(asm.ok, true, JSON.stringify(asm));
  assert.deepStrictEqual(asm.data.foreignIds, ["handmade"]);
});

test("foreignIds: entry at the sync-owned path for an id no longer in the manifest is dropped idempotently, not foreign", () => {
  const asm = assemble({
    coordinator: { ...COORDINATOR_DEFAULTS },
    effectiveAgents: [],
    currentAgentsList: [
      { id: "retired", workspace: "/home/node/.openclaw/agents/retired/workspace" },
    ],
  });
  assert.strictEqual(asm.ok, true, JSON.stringify(asm));
  // Not foreign (no abort-worthy hand-added entry) even though it IS reported
  // as removed from the specialist list — foreignIds gates the abort/--prune
  // path, summary.removed is just "no longer in the new agents.list".
  assert.deepStrictEqual(asm.data.foreignIds, []);
  assert.deepStrictEqual(asm.data.summary.removed, ["retired"]);
});

test("foreignIds: the coordinator's own id is never foreign", () => {
  const asm = assemble({
    coordinator: { ...COORDINATOR_DEFAULTS },
    effectiveAgents: [],
    currentAgentsList: [
      { id: COORDINATOR_DEFAULTS.id, workspace: "/anything" },
    ],
  });
  assert.strictEqual(asm.ok, true, JSON.stringify(asm));
  assert.deepStrictEqual(asm.data.foreignIds, []);
});

// --- env:{} blanks a package's env request (twin of the system:{} test) ---

test("empty manifest env:{} blanks out the package's env request", () => {
  const manifestText = JSON.stringify(baseManifestObj({ env: {} }));
  const packages = [
    pkgDoc({ agentJson5Text: JSON.stringify({ id: "widget", env: { required: ["FOO"] } }) }),
  ];
  const res = lintPostfetch({ manifestText, packages });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.deepStrictEqual(res.data.effectiveAgents[0].env, { required: [], optional: [] });
});

test("package env passes through when manifest gives no override", () => {
  const manifestText = JSON.stringify(baseManifestObj({}));
  const packages = [
    pkgDoc({ agentJson5Text: JSON.stringify({ id: "widget", env: { required: ["FOO"] } }) }),
  ];
  const res = lintPostfetch({ manifestText, packages });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.deepStrictEqual(res.data.effectiveAgents[0].env.required, ["FOO"]);
});

// --- disableSkills / skillDirsToSkip filtering ------------------------------

test("disableSkills removes matching entries from an explicit skills allowlist", () => {
  const manifestText = JSON.stringify(baseManifestObj({ disableSkills: ["foo"] }));
  const packages = [
    pkgDoc({
      agentJson5Text: JSON.stringify({ id: "widget", skills: ["foo", "bar"] }),
      skillDirs: [{ dirBasename: "foo", frontmatterName: "foo" }, { dirBasename: "bar", frontmatterName: "bar" }],
    }),
  ];
  const res = lintPostfetch({ manifestText, packages });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.deepStrictEqual(res.data.effectiveAgents[0].skills, ["bar"]);
  assert.deepStrictEqual(res.data.effectiveAgents[0].skillDirsToSkip, ["foo"]);
});

test("an omitted skills allowlist stays omitted even with disableSkills set", () => {
  const manifestText = JSON.stringify(baseManifestObj({ disableSkills: ["foo"] }));
  const packages = [
    pkgDoc({
      agentJson5Text: JSON.stringify({ id: "widget" }),
      skillDirs: [{ dirBasename: "foo", frontmatterName: "foo" }],
    }),
  ];
  const res = lintPostfetch({ manifestText, packages });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.strictEqual(res.data.effectiveAgents[0].skills, undefined);
  assert.deepStrictEqual(res.data.effectiveAgents[0].skillDirsToSkip, ["foo"]);
});

// --- timeoutMs: must be a positive finite number ----------------------------

test("timeoutMs rejects a string (previously silently coerced)", () => {
  const manifestText = JSON.stringify(baseManifestObj({ timeoutMs: "600000" }));
  const res = lintStatic({ manifestText });
  assert.strictEqual(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("timeoutMs")), res.errors.join("\n"));
});

test("timeoutMs accepts a positive number", () => {
  const manifestText = JSON.stringify(baseManifestObj({ timeoutMs: 600000 }));
  const res = lintStatic({ manifestText });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
});

// =====================================================================
// Feature A — coordinator identity + soul
// =====================================================================

test("A1: coordinator.identity flows onto coordinatorEntry in the assemble patch", () => {
  const manifestText = JSON.stringify({
    coordinator: { identity: { name: "Front Desk", emoji: "🧭" } },
    agents: [
      { source: "../a", ref: null, id: "a", role: "A." },
      { source: "../b", ref: null, id: "b", role: "B." },
    ],
  });
  const post = lintPostfetch({
    manifestText,
    packages: [pkgDoc({ slug: "a" }), pkgDoc({ slug: "b" })],
  });
  assert.strictEqual(post.ok, true, JSON.stringify(post));
  const asm = assemble({
    coordinator: post.data.coordinator,
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm.ok, true, JSON.stringify(asm));
  assert.deepStrictEqual(asm.data.patch.agents.list[0].identity, { name: "Front Desk", emoji: "🧭" });
});

test("A2: coordinator.name flows onto coordinatorEntry.name (regression — previously dropped)", () => {
  const manifestText = JSON.stringify({
    coordinator: { name: "🧭 Front Desk" },
    agents: [
      { source: "../a", ref: null, id: "a", role: "A." },
      { source: "../b", ref: null, id: "b", role: "B." },
    ],
  });
  const post = lintPostfetch({
    manifestText,
    packages: [pkgDoc({ slug: "a" }), pkgDoc({ slug: "b" })],
  });
  const asm = assemble({
    coordinator: post.data.coordinator,
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm.ok, true, JSON.stringify(asm));
  assert.strictEqual(asm.data.patch.agents.list[0].name, "🧭 Front Desk");
});

test("A3: identity omitted is derived from coordinator.name", () => {
  const res = lintStatic({ manifestText: JSON.stringify({ agents: [] }) });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.deepStrictEqual(res.data.coordinator.identity, { emoji: "🧭", name: "Front Desk" });
});

test("A4: identity unknown sub-field is a static-lint error", () => {
  const res = lintStatic({
    manifestText: JSON.stringify({ coordinator: { identity: { bogus: "x" } }, agents: [] }),
  });
  assert.strictEqual(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("identity") && e.includes("bogus")), res.errors.join("\n"));
});

test("A5: identity.emoji non-string / empty is an error", () => {
  for (const bad of [42, "", "   "]) {
    const res = lintStatic({
      manifestText: JSON.stringify({ coordinator: { identity: { emoji: bad } }, agents: [] }),
    });
    assert.strictEqual(res.ok, false, `expected failure for ${JSON.stringify(bad)}`);
    assert.ok(res.errors.some((e) => e.includes("identity.emoji")), res.errors.join("\n"));
  }
});

test("A6: soul unknown sub-field is an error", () => {
  const res = lintStatic({
    manifestText: JSON.stringify({ coordinator: { soul: { bogus: true } }, agents: [] }),
  });
  assert.strictEqual(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("soul") && e.includes("bogus")), res.errors.join("\n"));
});

test("A7: soul.tone/principles/boundaries reject non-string-arrays", () => {
  for (const field of ["tone", "principles", "boundaries"]) {
    const res = lintStatic({
      manifestText: JSON.stringify({ coordinator: { soul: { [field]: [1, 2] } }, agents: [] }),
    });
    assert.strictEqual(res.ok, false, `expected failure for ${field}`);
    assert.ok(res.errors.some((e) => e.includes(`soul.${field}`)), res.errors.join("\n"));
  }
});

test("A8: soul.file + structured fields together warns, file wins", () => {
  const res = lintStatic({
    manifestText: JSON.stringify({
      coordinator: { soul: { file: "coordinator/SOUL.md", role: "a router" } },
      agents: [],
    }),
  });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.ok(res.warnings.some((w) => w.includes("soul") && w.includes("file")), res.warnings.join("\n"));
  assert.strictEqual(res.data.coordinator.soul.file, "coordinator/SOUL.md");
});

test("A9: soul omitted still renders the default router soul", () => {
  const post = lintPostfetch({
    manifestText: JSON.stringify({ agents: [] }),
    packages: [],
  });
  assert.strictEqual(post.ok, true, JSON.stringify(post));
  const asm = assemble({
    coordinator: post.data.coordinator,
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm.ok, true, JSON.stringify(asm));
  assert.ok(asm.data.soulMd.length > 0);
  assert.ok(asm.data.soulMd.includes("front desk of a specialist team"));
  assert.ok(asm.data.soulMd.includes("You are a router. You relay; you never author."));
});

test("A10: rendered SOUL.md/IDENTITY.md bodies are returned as compiler output", () => {
  const post = lintPostfetch({
    manifestText: JSON.stringify({ agents: [] }),
    packages: [],
  });
  const asm = assemble({
    coordinator: post.data.coordinator,
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(typeof asm.data.soulMd, "string");
  assert.strictEqual(typeof asm.data.identityMd, "string");
  assert.ok(asm.data.soulMd.includes("# SOUL.md — who you are"));
  assert.ok(asm.data.identityMd.includes("# IDENTITY.md — who am I?"));
});

test("A11: IDENTITY.md renders parseable '- Label: value' lines and omits unset fields", () => {
  const post = lintPostfetch({
    manifestText: JSON.stringify({
      coordinator: { identity: { name: "Front Desk", emoji: "🧭" } },
      agents: [],
    }),
    packages: [],
  });
  const asm = assemble({
    coordinator: post.data.coordinator,
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm.data.identityMd, "# IDENTITY.md — who am I?\n\n- Name: Front Desk\n- Emoji: 🧭");
  assert.ok(!asm.data.identityMd.includes("Theme"));
  assert.ok(!asm.data.identityMd.includes("Avatar"));
});

// =====================================================================
// Feature B — single-agent direct mode
// =====================================================================

function directPost(overridesA, overridesB) {
  const agents = [{ source: "../a", ref: null, id: "a", role: "A." }];
  const packages = [pkgDoc({ slug: "a" })];
  if (overridesA) Object.assign(agents[0], overridesA);
  if (overridesB) {
    agents.push({ source: "../b", ref: null, id: "b", role: "B.", ...overridesB });
    packages.push(pkgDoc({ slug: "b" }));
  }
  return { agents, packages };
}

test("B12: mode 'auto' + 1 agent -> no main entry; the agent is default:true", () => {
  const { agents, packages } = directPost();
  const post = lintPostfetch({ manifestText: JSON.stringify({ agents }), packages });
  assert.strictEqual(post.ok, true, JSON.stringify(post));
  assert.strictEqual(post.data.directMode, true);
  const asm = assemble({
    coordinator: post.data.coordinator,
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm.ok, true, JSON.stringify(asm));
  assert.strictEqual(asm.data.directMode, true);
  assert.strictEqual(asm.data.patch.agents.list.length, 1);
  assert.strictEqual(asm.data.patch.agents.list[0].id, "a");
  assert.strictEqual(asm.data.patch.agents.list[0].default, true);
  assert.ok(!asm.data.patch.agents.list.some((e) => e.id === "main"));
});

test("B13: mode 'auto' + 2 agents -> coordinator present (unchanged behavior)", () => {
  const { agents, packages } = directPost(null, {});
  const post = lintPostfetch({ manifestText: JSON.stringify({ agents }), packages });
  assert.strictEqual(post.ok, true, JSON.stringify(post));
  assert.strictEqual(post.data.directMode, false);
  const asm = assemble({
    coordinator: post.data.coordinator,
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm.data.directMode, false);
  assert.strictEqual(asm.data.patch.agents.list.length, 3);
  assert.strictEqual(asm.data.patch.agents.list[0].id, "main");
});

test("B14: mode 'always' + 1 agent -> coordinator present", () => {
  const { agents, packages } = directPost();
  const manifestText = JSON.stringify({ coordinator: { mode: "always" }, agents });
  const post = lintPostfetch({ manifestText, packages });
  assert.strictEqual(post.ok, true, JSON.stringify(post));
  assert.strictEqual(post.data.directMode, false);
  const asm = assemble({
    coordinator: post.data.coordinator,
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm.data.directMode, false);
  assert.strictEqual(asm.data.patch.agents.list[0].id, "main");
});

test("B15: mode 'never' + 2 agents -> static... post-fetch error", () => {
  const { agents, packages } = directPost(null, {});
  const manifestText = JSON.stringify({ coordinator: { mode: "never" }, agents });
  const post = lintPostfetch({ manifestText, packages });
  assert.strictEqual(post.ok, false);
  assert.ok(post.errors.some((e) => e.includes("never") || e.includes("direct mode")), post.errors.join("\n"));
});

test("B16: mode rejects unknown values", () => {
  const res = lintStatic({
    manifestText: JSON.stringify({ coordinator: { mode: "sometimes" }, agents: [] }),
  });
  assert.strictEqual(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("coordinator.mode")), res.errors.join("\n"));
});

test("B17: direct mode entry has no sessions_spawn/message/subagents; package tools survive", () => {
  const { agents, packages } = directPost({ tools: { profile: "coding" } });
  const post = lintPostfetch({ manifestText: JSON.stringify({ agents }), packages });
  const asm = assemble({
    coordinator: post.data.coordinator,
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  const entry = asm.data.patch.agents.list[0];
  assert.strictEqual(entry.subagents, undefined);
  assert.deepStrictEqual(entry.tools, { profile: "coding" });
});

test("B18: direct mode sets tools.agentToAgent.enabled === false", () => {
  const { agents, packages } = directPost();
  const post = lintPostfetch({ manifestText: JSON.stringify({ agents }), packages });
  const asm = assemble({
    coordinator: post.data.coordinator,
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm.data.patch.tools.agentToAgent.enabled, false);
});

test("B19: direct mode - a leftover 'main' in currentAgentsList is not foreign", () => {
  const { agents, packages } = directPost();
  const post = lintPostfetch({ manifestText: JSON.stringify({ agents }), packages });
  const asm = assemble({
    coordinator: post.data.coordinator,
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [
      { id: "main", workspace: "/home/node/.openclaw/workspace" },
      { id: "a", workspace: "/home/node/.openclaw/agents/a/workspace" },
    ],
  });
  assert.strictEqual(asm.ok, true, JSON.stringify(asm));
  assert.deepStrictEqual(asm.data.foreignIds, []);
});

test("B20: direct mode + taskHint warns naming the agent", () => {
  const { agents, packages } = directPost({ taskHint: "Never do the write path." });
  const post = lintPostfetch({ manifestText: JSON.stringify({ agents }), packages });
  assert.strictEqual(post.ok, true, JSON.stringify(post));
  assert.ok(post.warnings.some((w) => w.includes("'a'") && w.includes("taskHint")), post.warnings.join("\n"));
});

test("B21: direct mode + dispatch:'send' / thinking warns (inert)", () => {
  const { agents, packages } = directPost({ dispatch: "send", thinking: "low" });
  const post = lintPostfetch({ manifestText: JSON.stringify({ agents }), packages });
  assert.strictEqual(post.ok, true, JSON.stringify(post));
  assert.ok(post.warnings.some((w) => w.includes("dispatch")), post.warnings.join("\n"));
  assert.ok(post.warnings.some((w) => w.includes("thinking")), post.warnings.join("\n"));
});

test("B22: direct mode + coordinator.identity/soul warns (ignored)", () => {
  const { agents, packages } = directPost();
  const manifestText = JSON.stringify({
    coordinator: { identity: { name: "X" }, soul: { role: "y" } },
    agents,
  });
  const post = lintPostfetch({ manifestText, packages });
  assert.strictEqual(post.ok, true, JSON.stringify(post));
  assert.ok(post.warnings.some((w) => w.includes("direct mode") && w.includes("identity")), post.warnings.join("\n"));
});

test("B23: coordinator-mode regression — tool set/subagent timeout/send-unlock tests still pass unchanged", () => {
  // Regression sentinel: the three original coordinator-path assertions this
  // plan's changes must not disturb (see the earlier tests in this file:
  // "coordinator gets the narrow cross-profile spawn/message tool set",
  // "native subagent timeout uses the largest specialist budget rounded up",
  // "dispatch defaults to spawn; send flows to rows and unlocks sessions_send").
  // Re-run the first as a same-file smoke check that direct-mode branching
  // didn't change 2-agent (coordinator-present) output shape.
  const manifestText = JSON.stringify({
    agents: [
      { source: "../a", ref: null, id: "a", role: "A." },
      { source: "../b", ref: null, id: "b", role: "B." },
    ],
  });
  const post = lintPostfetch({ manifestText, packages: [pkgDoc({ slug: "a" }), pkgDoc({ slug: "b" })] });
  const asm = assemble({
    coordinator: post.data.coordinator,
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm.ok, true, JSON.stringify(asm));
  const coordEntry = asm.data.patch.agents.list[0];
  assert.strictEqual(coordEntry.tools.profile, "full");
  assert.deepStrictEqual(coordEntry.tools.allow, [
    "sessions_list", "sessions_history", "sessions_spawn", "message",
  ]);
});

// =====================================================================
// heartbeat — spec/PLAN-proactive-agent-delivery.md
// =====================================================================

test("heartbeat: accepted on a manifest entry (no error)", () => {
  const manifestText = JSON.stringify(baseManifestObj({
    heartbeat: { every: "30m", target: "slack", to: "C0123ABCD" },
  }));
  const res = lintStatic({ manifestText });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
});

test("heartbeat: unknown sub-field errors naming 'heartbeat'", () => {
  const manifestText = JSON.stringify(baseManifestObj({ heartbeat: { bogus: true } }));
  const res = lintStatic({ manifestText });
  assert.strictEqual(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("heartbeat") && e.includes("bogus")), res.errors.join("\n"));
});

test("heartbeat: directPolicy 'sometimes' errors", () => {
  const manifestText = JSON.stringify(baseManifestObj({ heartbeat: { directPolicy: "sometimes" } }));
  const res = lintStatic({ manifestText });
  assert.strictEqual(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("directPolicy")), res.errors.join("\n"));
});

test("heartbeat: every 'notaduration' errors", () => {
  const manifestText = JSON.stringify(baseManifestObj({ heartbeat: { every: "notaduration" } }));
  const res = lintStatic({ manifestText });
  assert.strictEqual(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("every")), res.errors.join("\n"));
});

test("heartbeat: every accepts ms/s/m/h and a bare number", () => {
  for (const every of ["30m", "45s", "2h", "1500ms", "10"]) {
    const manifestText = JSON.stringify(baseManifestObj({ heartbeat: { every, target: "slack" } }));
    const res = lintStatic({ manifestText });
    assert.strictEqual(res.ok, true, `expected ok for every=${every}: ${JSON.stringify(res)}`);
  }
});

test("heartbeat: 'every' without 'target' warns, still ok", () => {
  const manifestText = JSON.stringify(baseManifestObj({ heartbeat: { every: "30m" } }));
  const res = lintStatic({ manifestText });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.ok(res.warnings.some((w) => w.includes("heartbeat") && w.includes("target")), res.warnings.join("\n"));
});

test("heartbeat: 'to' without 'target' warns", () => {
  const manifestText = JSON.stringify(baseManifestObj({ heartbeat: { to: "C0123ABCD" } }));
  const res = lintStatic({ manifestText });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.ok(res.warnings.some((w) => w.includes("heartbeat") && w.includes("'to'")), res.warnings.join("\n"));
});

test("heartbeat: in a package's openclaw.agent.json5 is a post-fetch error (deploy-only)", () => {
  const manifestText = JSON.stringify(baseManifestObj({}));
  const packages = [
    pkgDoc({ agentJson5Text: JSON.stringify({ id: "widget", heartbeat: { every: "30m" } }) }),
  ];
  const res = lintPostfetch({ manifestText, packages });
  assert.strictEqual(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("heartbeat")), res.errors.join("\n"));
});

test("heartbeat: block round-trips unmodified into the emitted entry (fields it set)", () => {
  const manifestText = JSON.stringify(baseManifestObj({
    role: "Widgets.",
    heartbeat: {
      every: "30m",
      target: "slack",
      to: "C0123ABCD",
      directPolicy: "allow",
      isolatedSession: true,
      skipWhenBusy: true,
    },
  }));
  const post = lintPostfetch({ manifestText, packages: [pkgDoc({})] });
  assert.strictEqual(post.ok, true, JSON.stringify(post));
  const asm = assemble({
    coordinator: { ...COORDINATOR_DEFAULTS, mode: "never" },
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm.ok, true, JSON.stringify(asm));
  const entry = asm.data.patch.agents.list[0];
  assert.strictEqual(entry.heartbeat.every, "30m");
  assert.strictEqual(entry.heartbeat.target, "slack");
  assert.strictEqual(entry.heartbeat.to, "C0123ABCD");
  assert.strictEqual(entry.heartbeat.directPolicy, "allow");
  assert.strictEqual(entry.heartbeat.isolatedSession, true);
  assert.strictEqual(entry.heartbeat.skipWhenBusy, true);
});

test("heartbeat: to '${VAR}' passes the compiler verbatim (resolution is sync-agents.sh's job)", () => {
  const manifestText = JSON.stringify(baseManifestObj({
    heartbeat: { every: "30m", target: "slack", to: "${SLACK_HUNTER_CHANNEL_ID}" },
  }));
  const post = lintPostfetch({ manifestText, packages: [pkgDoc({})] });
  assert.strictEqual(post.ok, true, JSON.stringify(post));
  assert.strictEqual(post.data.effectiveAgents[0].heartbeat.to, "${SLACK_HUNTER_CHANNEL_ID}");
});

test("heartbeat: activeHours unknown sub-field errors", () => {
  const manifestText = JSON.stringify(baseManifestObj({
    heartbeat: { activeHours: { start: "08:00", end: "20:00", bogus: "x" } },
  }));
  const res = lintStatic({ manifestText });
  assert.strictEqual(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("activeHours") && e.includes("bogus")), res.errors.join("\n"));
});

test("heartbeat: no default 'to' or 'every' is ever injected (no template-blessed destination)", () => {
  const manifestText = JSON.stringify(baseManifestObj({ role: "Widgets." }));
  const post = lintPostfetch({ manifestText, packages: [pkgDoc({})] });
  const asm = assemble({
    coordinator: { ...COORDINATOR_DEFAULTS, mode: "never" },
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm.ok, true, JSON.stringify(asm));
  assert.strictEqual(asm.data.patch.agents.list[0].heartbeat, undefined);
});

// Regression guard (user-specified): an agent that declares `heartbeat` but
// leaves `directPolicy` unset must NOT silently inherit an unsafe default —
// the house default ("block") must be materialized into the emitted entry, or
// this reproduces the exact DM-leak `doctor` flags (§4.2/§4.6).
test("heartbeat: house directPolicy/activeHours default fill in when the agent's own block omits them", () => {
  const manifestText = JSON.stringify(baseManifestObj({
    role: "Widgets.",
    heartbeat: { every: "30m", target: "slack", to: "C0123ABCD" },
  }));
  const post = lintPostfetch({ manifestText, packages: [pkgDoc({})] });
  assert.strictEqual(post.ok, true, JSON.stringify(post));
  const asm = assemble({
    coordinator: { ...COORDINATOR_DEFAULTS, mode: "never" },
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  assert.strictEqual(asm.ok, true, JSON.stringify(asm));
  const hb = asm.data.patch.agents.list[0].heartbeat;
  assert.strictEqual(hb.directPolicy, "block");
  assert.deepStrictEqual(hb.activeHours, { start: "08:00", end: "21:00", timezone: "UTC" });
});

test("heartbeat: an agent's own directPolicy/activeHours override the house default", () => {
  const manifestText = JSON.stringify(baseManifestObj({
    role: "Widgets.",
    heartbeat: {
      every: "30m", target: "slack", to: "C0123ABCD",
      directPolicy: "allow",
      activeHours: { start: "00:00", end: "23:59", timezone: "America/Bogota" },
    },
  }));
  const post = lintPostfetch({ manifestText, packages: [pkgDoc({})] });
  const asm = assemble({
    coordinator: { ...COORDINATOR_DEFAULTS, mode: "never" },
    effectiveAgents: post.data.effectiveAgents,
    currentAgentsList: [],
  });
  const hb = asm.data.patch.agents.list[0].heartbeat;
  assert.strictEqual(hb.directPolicy, "allow");
  assert.deepStrictEqual(hb.activeHours, { start: "00:00", end: "23:59", timezone: "America/Bogota" });
});

test("heartbeat: mode-independence — same block emits unchanged in direct mode and coordinator mode", () => {
  const heartbeat = { every: "30m", target: "slack", to: "C0123ABCD" };
  // Direct mode: exactly one enabled agent.
  const directManifest = JSON.stringify(baseManifestObj({ role: "Widgets.", heartbeat }));
  const directPost = lintPostfetch({ manifestText: directManifest, packages: [pkgDoc({})] });
  assert.strictEqual(directPost.data.directMode, true);
  const directAsm = assemble({
    coordinator: directPost.data.coordinator,
    effectiveAgents: directPost.data.effectiveAgents,
    currentAgentsList: [],
  });
  const directEntry = directAsm.data.patch.agents.list.find((e) => e.id === "widget");

  // Coordinator mode: a second agent enabled, same heartbeat block on "widget".
  const coordManifestText = JSON.stringify({
    agents: [
      { source: "../local-pkg", ref: null, id: "widget", role: "Widgets.", heartbeat },
      { source: "../other-pkg", ref: null, id: "other", role: "Other." },
    ],
  });
  const coordPost = lintPostfetch({
    manifestText: coordManifestText,
    packages: [pkgDoc({}), pkgDoc({ slug: "other-pkg" })],
  });
  assert.strictEqual(coordPost.data.directMode, false);
  const coordAsm = assemble({
    coordinator: coordPost.data.coordinator,
    effectiveAgents: coordPost.data.effectiveAgents,
    currentAgentsList: [],
  });
  const coordEntry = coordAsm.data.patch.agents.list.find((e) => e.id === "widget");

  assert.deepStrictEqual(directEntry.heartbeat, coordEntry.heartbeat);
});

console.log(`manifest-compiler.test.js: ${passed} passed`);
if (process.exitCode) {
  console.error("manifest-compiler.test.js: FAILURES ABOVE");
}
