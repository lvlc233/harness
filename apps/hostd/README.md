---
description: "The independent local hostd that owns one home's record log, sessions and capability daemon; Web/TUI are clients."
kind: "application-reference"
---

# @new-harness/hostd

English | [中文](README.zh.md)

## Summary

`hostd` is the long-lived host process for one harness home. It owns the append-only record log, session views and the capability daemon. Browser and terminal shells connect to it; they do not create a second host.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Failure paths](#failure-paths)
- [Known Limitations](#known-limitations)

<a id="use-this-package"></a>
## Use this package

```text
npx tsx apps/hostd/src/bin.ts --home <home> --port 4391
```

The process writes `<home>/records/daemon.json` for discovery and refuses to start when another live hostd owns the same home.

<a id="understand-the-implementation"></a>
## Understand the implementation

- One writer per home: a pid lock is taken at startup; a live owner causes a clear refusal.
- Startup folds `records/capabilities.jsonl`; a corrupt record fails startup. A trailing half line is repaired atomically.
- Capability preview/keep/cancel/confirm/state/action are record events; `session` is a view, not the storage unit.
- Web (`apps/web`) is a static shell and proxy; TUI connects directly. Discovery is `<home>/records/daemon.json`.
- Keep and confirm require a one-time gesture token bound to record/activation/action/args; `--yes` cannot create it.
- Model configuration is one provider at a time over `GET /api/llm` (providers, effective endpoint, masked key, catalog) and `PUT /api/llm`. A save validates the entry with the registry's own rules, writes `<home>/llm.json` atomically, applies it through `ctx.llm.configure()`, and refreshes the catalog so the new endpoint's models appear in the same response. A key is stored under `apiKey` and excludes `apiKeyEnv`; only the mask ever leaves the process. The file is created with POSIX mode `0600`. On Windows Node cannot express POSIX modes — its `chmod` only toggles the read-only bit — so there the key file is exactly as private as `<home>`'s directory ACL: a home inside the user profile inherits a user-only ACL, and a home on a shared directory (for example a machine-wide temp directory) is readable by other local users. Keep the home inside the user profile when the file stores a key.
- The deployment default model lives in the same file: top-level `default: { provider, model }` in `<home>/llm.json` is the route whenever the entry supplies no explicit `route` — the supervisor-started hostd gets no `--model`, so this is where a deployment pins its model. Without `default` the route stays `deepseek / deepseek-chat`. `GET /api/llm` reports it as `default` and omits the field when the file has none; `PUT /api/llm` accepts `{ "default": { "provider", "model" } }` or `{ "default": null }`, with or without provider fields in the same body. A saved `default` becomes the route immediately and the running session moves to it through `selectModel()`, so the next message uses the new model; a cleared `default` only restores the entry/profile fallback. `default.provider` must be a mounted provider and `default.model` a non-empty string.

<a id="failure-paths"></a>
## Failure paths

- Another live hostd: startup refuses with the owning pid.
- Corrupt record: startup refuses with the record path and event position.
- Host down: Web API returns 503; TUI reports `daemon-unavailable`; neither starts a second writer.
- Stale gesture token: 403; replay or changed binding fails.
- `PUT /api/llm` with an unknown provider (including `default.provider`), a non-`http(s)` `baseURL`, an empty `default.model`, or both `apiKey` and `apiKeyEnv`: 400 and the file is untouched. A `llm.json` that is not valid JSON is 500 and never overwritten, so a hand-edited file cannot be silently replaced.
- A `llm.json` whose `default` names an unmounted provider or has an empty model does not block startup: that field is dropped, the reason goes to `llmWarnings`, and the route falls back to `deepseek / deepseek-chat`. The other provider entries stay in effect.

<a id="known-limitations"></a>
## Known Limitations

- Windows-only OS-level network isolation for capability handlers; other platforms deny writes/reads/spawn but cannot block network at the OS level.
- App shell does not exist.
