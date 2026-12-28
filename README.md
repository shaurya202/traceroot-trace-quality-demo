# Traceroot Onboarding Trace-Quality Demo (Local Prototype)

> **Prototype notice:** This is an independent local prototype, not an upstream contribution to `traceroot-ai/traceroot`, and it does not connect to any Traceroot service. Inspired by `https://github.com/traceroot-ai/traceroot/issues/3897`, it was built from local requirements using mock traces only, without fetching the upstream issue, installing packages, or collecting real telemetry.

Runs locally with Node.js (tested on Node v24.19.0) and zero dependencies.

## What It Checks

| Check Code | Severity | Flags |
| --- | --- | --- |
| `MISSING_LLM_SPANS` | `error` | No span with LLM kind (`kind: "llm"`, `openinference.span.kind`, `traceloop.span.kind`) or `gen_ai.*` / `llm.*` identity attributes. Does **not** match span names like `GET /llm-docs`. |
| `MISSING_TOKEN_METADATA` | `error` | An LLM span lacks valid non-negative numeric token counts (`input`+`output` or `total`), or contains invalid values (strings, negative numbers, `NaN`, `Infinity`). `0` is valid. |
| `MISSING_COST_METADATA` | `warning` | An LLM span lacks a valid non-negative numeric cost attribute (`gen_ai.usage.cost`, `gen_ai.usage.total_cost`, `llm.usage.cost`, `llm.usage.total_cost`, `traceroot.cost_usd`). `0` is valid. |
| `MISSING_ROOT_SPAN` | `error` | Zero spans have an empty/`null` `parent_span_id` (also catches parent cycles such as `a -> b -> a`). |
| `ORPHAN_SPANS` | `error` | One or more spans reference a missing `parent_span_id` or parent themselves. |
| `EXCESSIVE_HTTP_ONLY_SPANS` | `warning` | HTTP-only spans (HTTP spans that are **not** also LLM spans) meet the default threshold (`>= 4` spans and `>= 75%` of valid spans). |
| `INVALID_TRACE` / `EMPTY_TRACE` / `INVALID_SPAN` / `DUPLICATE_SPAN_IDS` | `error` | Malformed payloads, empty span lists, spans missing a string `span_id`, or duplicate `span_id` values. |

Each finding reports its severity, affected span IDs, a short explanation, and a suggested fix. Traces with no findings return `all_clear`.

## Files

- `checks.js`: pure trace-quality evaluator (CommonJS + browser global, zero dependencies).
- `cli.js`: terminal runner for mock fixtures or custom JSON files (`--json`, `--strict`).
- `server.js`: optional loopback-only (`127.0.0.1:4173`) static server for the browser demo.
- `index.html`: local browser UI (renders untrusted strings via `textContent` only).
- `fixtures/`: representative mock trace JSON files:
  - `all-clear.json`
  - `missing-llm-spans.json`
  - `missing-token-cost.json`
  - `missing-root-and-orphans.json`
  - `excessive-http-only.json`
  - `combined-issues.json`
- `checks.test.js`: fixture, edge-case, CLI, and server tests using `node:test`.

## Usage

Run checks on all mock fixtures:

```powershell
node cli.js
```

Check one file (`--json` prints JSON; `--strict` exits `1` when issues are found):

```powershell
node cli.js fixtures/all-clear.json --strict
node cli.js fixtures/combined-issues.json --json
```

Start the local browser UI (loopback only, no external calls):

```powershell
node server.js
# Open http://127.0.0.1:4173
```

You can also open `index.html` directly in a browser and paste JSON or use **Load JSON File** to pick a file from `fixtures/`.

Run tests:

```powershell
node --test checks.test.js
```

## Limitations

- The mock trace schema is simplified and expects normalized attribute names (`gen_ai.*`, `llm.*`, `http.*`, `traceroot.cost_usd`). It does not parse raw OTLP protobuf or JSON wire envelopes.
- Timestamps, durations, error status codes, and cross-trace parent links are not checked.
- Default HTTP-only thresholds (`>= 4` spans and `>= 75%`) are prototype guesses, not calibrated on production Traceroot traffic.
- Because `traceroot-ai/traceroot` and issue `#3897` were not fetched, upstream copy, severities, and integration points may differ.
- Visually tested against the local server in Playwright Chromium at `1280x800` and `390x844`; direct `file://` loading and the OS file-picker dialog were not driven interactively.
