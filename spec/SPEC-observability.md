# SPEC — Deployment Traceability via OpenTelemetry → Grafana Cloud

Status: **ready to implement** — every mechanism below was validated live on this
deployment (macOS, image `2026.7.1`, agent `penny`) on 2026-08-20. The only
untested leg is the actual Grafana Cloud ingest, which needs the account
credentials from §4; §7.3 defines the smoke test that closes that gap.

## 1. Goal

Every deployment built from this template exports **traces, metrics, and
structured logs** for all agent activity (runs, model calls, tool executions,
message dispatch/delivery, webhook errors, token usage, estimated cost) to one
central Grafana Cloud stack, so that:

- usage per deployment is visible without SSH-ing into the box,
- errors surface as Slack alerts with enough context to debug,
- "the agent went quiet" is detectable centrally (a dead box can't report itself).

Non-goals (v1): centralizing full conversation transcripts (they stay local in
`.openclaw-data/config/agents/<id>/sessions/*.jsonl`); per-session cost
attribution (session IDs are deliberately not exported — use the gateway
`sessions.usage` RPC if ever needed); running our own collector.

## 2. Validated facts (what this spec is allowed to assume)

| # | Fact | Evidence (2026-08-20, this repo) |
|---|---|---|
| V1 | `diagnostics-otel` plugin is **bundled in the stock image** at the pinned version (`stock:diagnostics-otel/index.js`, v2026.7.1, disabled by default). No ClawHub install, no network, no image change needed. | `openclaw plugins list` |
| V2 | Enabling it = patch `openclaw.json` (`plugins.entries["diagnostics-otel"].enabled: true` + `diagnostics` block) and restart the gateway. Gateway logs `diagnostics-otel: logs exporter enabled (OTLP/Protobuf)`. | live enable + gateway logs |
| V3 | With `diagnostics.otel.{enabled, endpoint, traces, metrics, logs}` set, the gateway POSTs OTLP/HTTP protobuf to `<endpoint>/v1/traces`, `/v1/metrics`, `/v1/logs`; payloads carry the configured `serviceName` as `service.name`. | local OTLP sink received all three paths after one `agent --agent penny` dispatch |
| V4 | `OTEL_EXPORTER_OTLP_HEADERS` set **in `.env`** reaches the gateway via the compose `env_file` and is attached to all three signal exports (tested `Authorization=Basic …` with a space in the value, unquoted — works). No compose file change needed. | sink logged the `Authorization` header on `/v1/traces`, `/v1/metrics`, `/v1/logs` |
| V5 | **Fail-safe**: with the endpoint pointing at a dead port, agent replies are unaffected (normal ~7.7 s round-trip, correct reply). Telemetry cannot block or break the agent. | timed dispatch against `http://host.docker.internal:59999` |
| V6 | The `diagnostics` and `plugins.entries` keys **survive `--sync-agents`**: the sync's config patch only writes `agents.*`, `tools.*`, `session.*` (via `config patch --replace-path agents.list`, merge elsewhere). | `scripts/sync-agents.sh:929-937`, `scripts/lib/manifest-compiler.js:1009-1038` |
| V7 | `.env` changes require container **recreate** (`docker compose up -d openclaw-gateway`), not just `restart`; `openclaw.json` changes are detected by the gateway's config reloader but a restart applies them deterministically. | reload log lines during testing |
| V8 | Do **not** add a `plugins.allow` list: this deployment runs with an empty allow list and relies on auto-load for the npm-installed `slack` plugin; introducing `allow` would restrict loading. Only touch `plugins.entries`. | gateway warning log during testing |

## 3. Architecture

```
per deployment (this template)                 central (one Grafana Cloud stack)
┌─────────────────────────────────┐
│ openclaw-gateway container      │   OTLP/HTTP + Basic auth (outbound only)
│  └─ diagnostics-otel (stock)  ──┼──────────────▶  otlp-gateway-…grafana.net
│     traces / metrics / logs     │                  ├─ Tempo   (traces)
│     serviceName =               │                  ├─ Mimir   (metrics)
│     openclaw-<deployment>       │                  ├─ Loki    (logs)
└─────────────────────────────────┘                  └─ Alerting ──▶ Slack
```

- **Push, outbound-only.** No new ports, no change to `OPENCLAW_GATEWAY_BIND=loopback`.
- **No collector in v1.** The plugin posts straight to Grafana's OTLP gateway
  with a Basic auth header. A collector can be inserted later by changing only
  the endpoint value.
- **Content off by default.** Spans/logs carry bounded identifiers (channel,
  provider, model, error category), never prompt/response text. Flipping
  `captureContent: true` per deployment is a supported debug escalation.

## 4. ⚠️ FILL-IN SECTION — values you must provide

All of these go into the deployment's `.env` (gitignored). Get them from
**Grafana Cloud portal → your stack → "OpenTelemetry" → Configure**
(the page shows the endpoint + instance ID and lets you generate a token; the
token needs a Cloud Access Policy with `metrics:write`, `logs:write`,
`traces:write`).

```bash
# --- Observability (Grafana Cloud) — fill these in ---------------------------

# OTLP gateway base URL for your stack's region, INCLUDING the /otlp suffix.
# Portal shows it as e.g. https://otlp-gateway-prod-us-east-2.grafana.net/otlp
GRAFANA_OTLP_ENDPOINT=<<< FILL ME e.g. https://otlp-gateway-prod-us-east-2.grafana.net/otlp >>>

# Numeric "Instance ID" from the same portal page (this is the Basic-auth username).
GRAFANA_OTLP_INSTANCE_ID=<<< FILL ME e.g. 1234567 >>>

# Token from "Generate now" / Cloud Access Policy (starts with glc_). Basic-auth password.
GRAFANA_OTLP_TOKEN=<<< FILL ME glc_... >>>

# Unique name for THIS deployment — becomes service.name on every signal.
# Convention: openclaw-<agent/deployment>, e.g. openclaw-hunter, openclaw-penny.
OBSERVABILITY_SERVICE_NAME=<<< FILL ME e.g. openclaw-penny >>>

# Optional knobs (defaults shown; leave as-is initially):
# OBSERVABILITY_SAMPLE_RATE=1.0        # root-span sampling; lower if volume grows
# OBSERVABILITY_CAPTURE_CONTENT=false  # true = bounded, redacted prompt/response text in spans/logs
```

For **Slack alert delivery** (§6) you additionally configure, once, in the
Grafana Cloud UI (not in this repo): a Slack contact point. Reuse the existing
alerts channel (the `SLACK_ALERT_CHANNEL_ID` audience) — you'll need a Slack
webhook URL or the Grafana Slack app authorized to post there:

```
Grafana → Alerting → Contact points → New → Slack
  webhook URL: <<< FILL ME >>>   (or install the Grafana Slack app)
```

## 5. Deliverables

### 5.1 `scripts/enable-observability.sh` (new)

Idempotent enable/disable, mirroring the repo's existing script conventions
(`set -euo pipefail`, `fail()`, jq required, config paths resolved from
`docker compose config` like `sync-agents.sh:503-512`).

```
Usage: scripts/enable-observability.sh [--disable] [--dry-run]
```

**Enable path:**

1. Read `.env`; `fail` with a named list if any of `GRAFANA_OTLP_ENDPOINT`,
   `GRAFANA_OTLP_INSTANCE_ID`, `GRAFANA_OTLP_TOKEN`,
   `OBSERVABILITY_SERVICE_NAME` is missing/placeholder (still contains `FILL ME`).
   Validate endpoint starts with `https://` and ends with `/otlp` (warn +
   append if missing); validate service name is `[a-z0-9-]+`.
2. Compute `B64=$(printf '%s:%s' "$INSTANCE_ID" "$TOKEN" | base64 | tr -d '\n')`.
3. Write/replace a **marker-delimited block** in `.env` (same pattern for both
   runs — idempotent):
   ```
   # >>> observability (managed by enable-observability.sh) >>>
   OTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic <B64>
   # <<< observability <<<
   ```
   (V4: `env_file` delivers this to the gateway; no compose edit needed.
   Value stays unquoted — tested working with the embedded space.)
4. Back up `openclaw.json` to `openclaw.json.pre-observability` (refuse if one
   already exists, mirroring the `.presync` guard at `sync-agents.sh:911`),
   then jq-patch (merge, never replace whole file, never touch `plugins.allow` — V8):
   ```json5
   plugins.entries["diagnostics-otel"] = { enabled: true }
   diagnostics = {
     enabled: true,
     otel: {
       enabled: true,
       endpoint: "<GRAFANA_OTLP_ENDPOINT>",
       protocol: "http/protobuf",
       serviceName: "<OBSERVABILITY_SERVICE_NAME>",
       traces: true, metrics: true, logs: true,
       logsExporter: "otlp",
       sampleRate: <OBSERVABILITY_SAMPLE_RATE default 1.0>,
       flushIntervalMs: 60000,
       captureContent: <OBSERVABILITY_CAPTURE_CONTENT default false>
     }
   }
   ```
5. `docker compose up -d openclaw-gateway` (recreate — V7), wait for healthy
   (poll `docker compose ps`, timeout 60 s).
6. Verify: grep the last 60 s of gateway logs for
   `diagnostics-otel: logs exporter enabled`; print PASS/FAIL summary and
   remove the `.pre-observability` backup on success.

**Disable path (`--disable`):** jq-delete `.diagnostics` and
`.plugins.entries["diagnostics-otel"]`, remove the `.env` marker block,
recreate the gateway. Must leave the file byte-identical to a never-enabled
config (modulo unrelated keys).

**Error handling:** any failure after the config write restores the backup and
recreates the gateway (trap, like `sync-agents.sh`'s rollback).

### 5.2 `.env.example` (edit)

Replace the bare `OTEL_*` comment block (lines 165–174) with the §4 fill-in
block (placeholders + the managed-block explanation). Keep the raw
`OTEL_EXPORTER_OTLP_*` vars documented as "managed by
enable-observability.sh — do not hand-edit inside the markers".

### 5.3 `DEPLOYMENT.md` (edit)

New "Observability (Grafana Cloud)" section: where to get the §4 values, how
to run the script, the §7 verification commands, the §6 alert setup checklist,
how to flip `captureContent` for a misbehaving deployment, and the note that
transcripts remain local (with their path) for deep post-mortems.

### 5.4 Test scripts (new) — see §7

- `scripts/test-observability-config.sh` (unit, no Docker)
- `scripts/verify-observability.sh` (integration, local sink, no Grafana creds)
- `scripts/verify-grafana-auth.sh` (E2E auth smoke, needs §4 values)

## 6. Dashboards & alerts (Grafana Cloud UI, one-time)

Alert rules (contact point: the Slack channel from §4). Metric names arrive in
Mimir with OTLP→Prometheus translation (dots → underscores, counters gain
`_total`); confirm exact names in Explore before saving the rules — expected
forms shown:

| Alert | Query sketch | Meaning |
|---|---|---|
| **Deployment silent** | `absent_over_time(openclaw_memory_rss_bytes{service_name="<svc>"}[15m])` — one rule per deployment, or a single `count by (service_name)` presence rule | gateway down / box dead / export broken |
| **Run or webhook errors** | `increase(openclaw_webhook_error_total[10m]) > 0`, and error-category counters on runs/tools | agent failing visibly |
| **Session stuck** | `increase(openclaw_session_stuck_total[15m]) > 0` | agent hung mid-run |
| **Cost spike** | `sum by (service_name) (increase(openclaw_cost_usd_total[24h])) > <budget>` | runaway usage |

Dashboard (v1, manual): one row per deployment filtered on `service_name` —
tokens & cost (rate), run duration histogram, message dispatch/delivery
counters, error counters; a Tempo panel listing recent `openclaw.run` traces;
a Loki panel filtered to `level=error`. Export the dashboard JSON into
`observability/dashboard.json` in this repo once it stabilizes (nice-to-have).

## 7. Tests

### 7.1 Unit — `scripts/test-observability-config.sh` (no Docker, CI-safe)

Runs `enable-observability.sh` against a **sandbox**: temp dir with a fixture
`.env` and a fixture `openclaw.json` copying this deployment's real shape
(`agents`, `plugins.entries: {anthropic, slack}`, no `diagnostics`). The script
must support `OBSERVABILITY_CONFIG_JSON` / `OBSERVABILITY_ENV_FILE` overrides
(or a `--config/--env` pair) so tests never touch the live deployment, and
`--no-restart` so no Docker is needed.

Assertions:

1. **Patch correctness**: after enable, `jq` shows the exact §5.1 diagnostics
   block; `plugins.entries.anthropic/slack` untouched; **no `plugins.allow` key
   introduced** (V8); `agents`/`tools`/`session` byte-identical.
2. **Idempotency**: running enable twice → `openclaw.json` and `.env`
   byte-identical to the single run; exactly one managed block in `.env`.
3. **Header math**: decoded `OTEL_EXPORTER_OTLP_HEADERS` equals
   `Basic base64(instanceid:token)` for a known fixture pair.
4. **Placeholder guard**: fixture `.env` still containing `FILL ME` → non-zero
   exit, error names every missing var, `openclaw.json` unmodified.
5. **Disable**: enable → disable → both files equal the original fixtures.
6. **Rollback**: inject a failure (e.g. read-only `openclaw.json` after backup)
   → original config restored, `.pre-observability` backup not leaked.

Pass = all assertions; wire into the same habit as `scripts/test-compiler.sh`.

### 7.2 Integration — `scripts/verify-observability.sh` (Docker, no Grafana creds)

Automates exactly the validation performed on 2026-08-20 (V2–V5). Requires the
deployment to be set up (image built, at least one agent synced). Guard: refuse
to run if `.env` contains real `GRAFANA_OTLP_*` values unless `--force`
(it temporarily rewires the live deployment).

Steps (with trap-based full restore of `.env` + `openclaw.json` + gateway):

1. Start a local OTLP sink (node one-liner HTTP server on `:4318`, logging
   method/path/auth-header/body-size to a JSONL file — the tested sink lives in
   this spec's history; commit it as `scripts/lib/otlp-sink.js`).
2. Run `enable-observability.sh` pointed at
   `http://host.docker.internal:4318` with a fake instance/token pair
   (`test-instance:test-token`) and service name `otel-verify`.
3. Dispatch: `docker compose run --rm --entrypoint node openclaw-cli
   dist/index.js agent --agent <first configured agent> --message
   "Reply with exactly: otel-verify-ping" --json --timeout 120`.
4. **Assert** within 90 s the sink saw ≥1 POST to each of `/v1/traces`,
   `/v1/metrics`, `/v1/logs`; every request carries
   `Authorization: Basic dGVzdC1pbnN0YW5jZTp0ZXN0LXRva2Vu`; ≥1 payload contains
   the bytes `otel-verify` (service.name) — all three observed live (V3, V4).
5. **Fail-safe assert**: repoint endpoint at a dead port
   (`host.docker.internal:59999`), restart, dispatch again; assert the reply
   text arrives and wall-clock < 60 s (observed 7.7 s — V5).
6. **Sync-survival assert** (optional flag `--with-sync`): run
   `./setup.sh --sync-agents`, then assert
   `jq -e '.diagnostics.otel.enabled == true' openclaw.json` (V6).
7. Restore everything; final `docker compose ps` must show the gateway healthy.

Pass = steps 4–6 assertions green AND post-restore config identical to
pre-run backups.

### 7.3 E2E — `scripts/verify-grafana-auth.sh` (needs §4 values filled)

Closes the one untested leg (real Grafana ingest) without waiting for UI
navigation:

1. **Auth probe** (no gateway involved): POST an empty body to
   `$GRAFANA_OTLP_ENDPOINT/v1/traces` with the computed Basic header and
   `Content-Type: application/x-protobuf`. Assert HTTP status is **not
   401/403** (401/403 ⇒ wrong instance ID/token; 200/400/415 ⇒ auth accepted).
2. Run `enable-observability.sh` for real, dispatch one
   `"Reply with exactly: grafana-e2e-ping"` message, then print the manual
   check: *Grafana → Explore → Tempo → search `service.name =
   <OBSERVABILITY_SERVICE_NAME>` within last 15 min → expect an `openclaw.run`
   trace; Explore → Mimir → `openclaw_tokens_total` filtered on the service.*
3. Optional `--query` mode (if a stack API token with read scope is provided
   via `GRAFANA_QUERY_TOKEN` + `GRAFANA_QUERY_URL`): curl the Tempo search API
   for the service name and assert ≥1 trace, making step 2 fully automatic.

### 7.4 Regression guardrails

- Add the §7.1 unit script to `scripts/verify-linux.sh`'s call list (it's
  pure bash+jq, runs fine in the Linux-root parity container).
- `verify-observability.sh` is the pre-push check whenever
  `enable-observability.sh` or the compose files change.

## 8. Rollout

1. Implement §5 + §7.1/7.2; run both locally (7.2 already has a known-good
   baseline: this validation run).
2. Fill §4 for **one** deployment (suggest the currently-active local one,
   `penny`) and run §7.3; do the Explore checks; build the dashboard + the
   4 alert rules; force one error (dead-port variant) to see the Slack alert
   fire end-to-end.
3. Roll to the VPS deployments (`hunter`, `hubert`): copy the §4 block into
   each `.env` with per-deployment `OBSERVABILITY_SERVICE_NAME`, run the
   script, confirm each shows up in the dashboard. Remember the Linux-root
   parity rule: run `scripts/verify-linux.sh` before pushing script changes.
4. Merge the `.env.example` + DEPLOYMENT.md changes so every future
   agent deployment inherits the flow.

## 9. Future (explicitly out of scope v1)

- **Per-incident content capture**: `--capture-content` flag on the enable
  script flipping `captureContent` temporarily.
- **Transcript shipping**: if central transcript search is ever needed, ship
  `sessions/*.jsonl` with a log shipper — privacy call to make first.
- **Session-level cost reports**: script over the gateway `sessions.usage` RPC.
- **Local collector**: only if buffering/fan-out becomes necessary; endpoint
  swap only.
- **Alert/dashboard provisioning as code** (Grafana HTTP API) once they settle.
