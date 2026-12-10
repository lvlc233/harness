# @new-harness/web

English | [中文](README.zh.md)

## Summary

A web host for the harness: a built shell served from `HARNESS_DIST` (dev override, any directory with `index.html`) or from the supervisor's current release artifact, the `@new-harness/host-api` routes, and a `SessionHost` that can switch sessions. It reuses `createHarness` from `@new-harness/base`; the server owns no page markup. A missing shell source fails startup instead of falling back to any other page.

## Usage

```sh
npx tsx apps/supervisor/src/bin.ts up     # supervised: boot the current release artifact
npm run web:serve                          # serves that release's shell; no HARNESS_DIST

npm run build:studio                      # dev: build the studio shell into apps/studio/dist
HARNESS_DIST=apps/studio/dist npm run web:serve
HARNESS_DIST=apps/studio/dist npm run web:serve -- --port 4173 --cwd ./project --home ./.harness
HARNESS_DIST=apps/studio/dist npm run web:serve -- --profile coder
```

Open the printed URL. `Ctrl+C` stops the server and disposes the harness. With a token configured, open `<url>/?token=<secret>` so the page can authorize its API calls.

### Security model

The default deployment is **loopback + no token**, and that is only safe because of two checks. The server binds `127.0.0.1` and accepts only `Host` headers naming `127.0.0.1`, `localhost` or `[::1]` (port ignored); anything else gets `403 host not allowed`. That allowlist is what stops DNS rebinding: a page loaded from `evil.com` that rebinds the name to `127.0.0.1` sends `Host: evil.com` with `Origin: http://evil.com` — a same-origin pair the `Origin`/`Host` equality check alone cannot reject. Cross-site writes are additionally rejected by the `Origin`/`Sec-Fetch-Site` check.

Binding a non-loopback address (`WebHostOptions.host`) turns the allowlist off, so the host requires an explicit token: with no `--token`/`HARNESS_WEB_TOKEN` it refuses to start (`refusing to bind <host> without a token`) instead of exposing an unauthenticated API. There is no TLS, so on a non-loopback bind the bearer token crosses the network in clear text — put a TLS-terminating proxy in front of it.

`--home` is the *base* home (the `profiles/` container). `default` uses it directly; with `--profile <name>` the server resolves the data root to `<home>/profiles/<name>`, so sessions, `settings.json`, plugin data and `ui-plugins/` live next to that profile's `profile.json`. `WebHostOptions.home` keeps the base-home meaning; the server maps it with `profileDataHome()`.

Each session is built with the profile as its base, then the explicit `WebHostOptions` fields. `--dump-profile` loads once, prints, and exits before the socket is opened. The resolved profile is passed to `createHarness` as `profile`, so its `bundles` choose the bundle packages and its `compose` patches their rows; ignored compose entries are written to stderr as `profile: compose: ...` when a harness is built. `WebHostOptions.profile` stays the profile *name* — the server resolves it and passes the `ResolvedProfile` itself.

The first message's model in the supervised path comes from hostd, not from `--model`: `web:serve` only proxies API calls, and the supervisor starts hostd without a model flag. hostd's route is the entry's explicit route when there is one, otherwise the top-level `default: { provider, model }` of the data home's `llm.json` (`<home>/llm.json`, or `<home>/profiles/<name>/llm.json`), otherwise the profile's `route` row, otherwise `deepseek / deepseek-chat`. `GET /api/llm` reports that `default` (omitted when the file has none) and `PUT /api/llm` sets it with `{ "default": { "provider", "model" } }` or clears it with `{ "default": null }`; a bad `default` — unmounted provider or empty model — is dropped into `llmWarnings` and the route keeps its fallback instead of blocking startup. The dev path that embeds hostd (`HARNESS_DIST=... npm run web:serve`) still honours `--model` through the same entry-route layer.

A running host hot-reloads its profile: when `<baseHome>/profiles/<name>/profile.json` exists at startup the server watches it with `watchProfile()` and, on a content change, re-reads the profile, rebuilds the active harness under the same session id, serves the new snapshot at `/api/profile`, and disposes the previous harness. A broken manifest or a failed rebuild keeps the old profile/harness, logs `profile: ...` to stderr, and appends the failure to `/api/profile`'s `warnings` — the process does not exit. The `default` profile without a file is never watched, so its behaviour is unchanged. Reload is a rebuild, not a patch: the JSONL conversation survives (same session id) but in-memory session state such as the todo list, mounted MCP/LSP clients and plugin runtime state starts over.

## API

- `GET /` — the shell entry `index.html`, from `HARNESS_DIST` when set, otherwise from the supervisor's current release artifact; a missing shell source fails startup instead of serving another page; other GET paths fall back to the entry (SPA);
- `GET /assets/*`, `/favicon.svg` — build assets with their content type, no token required;
- `GET /ui-plugins/boot.json` — the composed UI plugin boot graph: `{ release: { version, commit }, revision, entries: [{ id, url, inject, rows, rev, external, styles }], warnings }`. Entries come from `<home>/ui-plugins/*/package.json` (`newHarness.client`), are topologically sorted by `inject`, and plugins that are disabled, missing, or part of a cycle are dropped with a warning; `entry.rev` is that plugin's artifact hash, `external`/`styles` are passed through from the manifest, and `revision` changes whenever the composed graph or any artifact changes;
- `GET /ui-plugins/<dir>/<file>` — files of a plugin package (two path segments, `.js`/`.mjs`/`.css`/`.json`/`.map` only, `text/javascript` for modules) with `cache-control: no-store`; escapes, subdirectories beyond the package, symlinks, and other extensions are `404`;
- `GET /ui-plugins/events` — SSE stream pushing `{ revision }` when plugin manifests or files change; the page hot-swaps plugin rows on the new graph and reloads only when the host `release` changed;
- `POST /api/chat` with `{ "message": "..." }` or `{ "blocks": [...] }` — `text/event-stream`; blocks are `{ type: "text", text }` / `{ type: "image", attachment }` and take priority over `message` when present:
  - `delta { text }` — streaming assistant text;
  - `tool { name }` — a tool call;
  - `tool-result { content, isError }` — the result;
  - `approval { id, command, cwd }` — a shell command needs a decision; answer with `POST /api/approval { id, allow }`;
  - `error { message }` — turn failure;
  - `done { sessionId }`;
- `GET /api/session`, `POST /api/session` — the current session, its model selection (`selection`), planning (`plan`) and Agent mode id (`mode`), and create or switch. `POST` accepts `{ sessionId?, mode?, budget? }`; `mode` is honoured only for a new session (an already-open session with a different mode is `400`, because the core has no runtime `setMode`);
- `GET /api/modes`, `GET /api/modes/<id>`, `POST /api/modes`, `DELETE /api/modes/<id>`, `POST /api/modes/validate` — the built-in modes plus `<home>/modes/*.md`, wired to `@new-harness/mode`: list rows are `{ id, description?, builtin }`, the detail is `{ mode, builtin, content }` (the mode itself carries id/description/prompt/capabilities/organization/policies and never a model, tool name or topology), validate/create take `{ id, content }`, and delete only removes a file (a builtin with no file reports `deleted: false`, a file overriding a builtin is removed so the builtin applies again);
- `POST /api/session/model` with `{ provider, model, reasoningEffort? }` — switch the model selection of the current session (or the one named by `x-session-id`); it is written into the session header and applies from the next model request. Switching during a run is allowed and the streaming request keeps its own selection;
- `POST /api/session/plan` with `{ active: boolean }` — switch the session's planning and return `{ sessionId, plan }`. While active the next request's system prompt gains a plan policy section (the tool catalog is unchanged), and `exit_plan` submits the plan for review through the approval overlay: approval leaves planning, rejection keeps it and returns feedback. Plan review reuses the `approval` SSE event and `POST /api/approval { id, allow }` (`allow: true` approves);
- `GET /api/profile` — the profile snapshot `{ name, dir, bundles, rows, sessionRows, warnings }`: `bundles` keep declaration order, `rows`/`sessionRows` are the composed row ids in mount order (profile + bundle `compose` applied), and `warnings` merges profile-resolution and compose warnings, including a failed hot reload. Requires the same authorization as `/api/*`; non-GET is `405`;
- `GET /api/sessions` (rows may carry `mode`), `GET /api/sessions/search?q=&limit=`, `GET /api/trace?sessionId=`, `GET /api/turns` — saved sessions, cross-session full-text search (titles plus user/assistant/tool text, bounded results with `skippedLines`/`error` diagnostics), execution trace (turn→step→model/tool, unknown session is 404), and a session's turn summaries;
- `GET /api/jobs`, `GET /api/jobs/<id>/output?offset=`, `POST /api/jobs/<id>/kill` — background jobs visible to this session (live plus history folded from the record), retained output read by offset (never consuming the model cursor), and stopping on the user's behalf. The owner fence is enforced by the job registry through `x-session-id`; historical jobs have no output ring, so the output route answers `unavailable`. The tasks page polls `/api/jobs` every 2 s because the host has no session-wide push channel;
- `GET /api/subagents`, `POST /api/subagents/stop` — active child agents and stop;
- `GET /api/plugins`, `POST /api/plugins/reload|disable|enable|install|remove` — plugin list (version/status/kind/dependencies/description) and lifecycle; `install` takes `{ path }` and installs a local plugin package, `remove` takes `{ name }` and deletes it; the page keeps its list plus enable/disable/reload actions, while install/remove are API-only for now;
- `GET /api/status`, `GET /api/history` — host status and projected turns; `status.model`/`status.provider` report the current session's model selection (no longer the configured default once a switch happened), `status.plan` reports planning, and `status.context` carries the latest step's context pressure (`estimatedInputTokens`, `contextWindow?`, `ratio?`, `partial`) when the session has a recorded estimate;
- `GET /api/models` — `{ schemaVersion, default, primaryRoutes, selection, providers, llmWarnings }`. `selection` is the active session's current model selection; every request asks each mounted provider's endpoint for its catalog and `providers` is projected from the refreshed `ctx.llm.listProviders()`: `[{ id, label?, configured, error?, models: [{ id, label?, contextWindow?, maxOutputTokens?, reasoningEfforts?, inputModalities?, systemPromptUpdate? }], catalogError? }]`. `models` is the last successfully discovered catalog (empty until a refresh succeeds), and a failed refresh on one provider is recorded as that provider's `catalogError` without hiding the others. `llmWarnings` is the active session's `llm.json` diagnostics (`Harness.llmWarnings`, `[]` when clean), so a client can list mounted providers, their config status, and model metadata; `default`/`primaryRoutes` still report the host route;
- `GET /api/usage` — the active session's usage: totals and per-model rows (tokens plus cost from `<home>/pricing.json`); models without a price are counted in `unknownCalls` instead of being priced by guesswork. `context` repeats the latest context pressure from `/api/status` when the session has a recorded estimate. Usage is reported per model only — the per-node rows were removed together with the preset design;
- `POST /api/session/queue`, `GET /api/session/queue`, `DELETE /api/session/queue/<id>` — queue while running: enqueue, list messages that have not started, delete one that has not started; queued messages run in order after the current turn. The queue lives only in the host process: a page refresh re-reads it from `/api/session/queue`, and a host restart drops it;
- `POST /api/session/steer` with `{ message }` — inject into the running turn's next step without opening a new turn; with no running turn it returns `409`;
- `POST /api/session/fork` with `{ sessionId, atSeq? }` — fork by event prefix; `atSeq` is inclusive and may cut inside an open turn, while omitting it copies to the nearest turn boundary;
- `GET /api/tree?path=<dir>`, `GET /api/file?path=<file>` — one directory level and one text file, both relative to `--cwd`. Paths are resolved with `realpath` and rejected when they leave `--cwd` (`400`); files must be regular files of at most 1 MiB, and a directory listing is cut at 2000 entries with `truncated: true`;
- `POST /api/attachments` with `{ mediaType, data, name? }` — store an image by content and return `{ ref }`; errors map to `400`/`413`/`415` (invalid base64/shape, oversized, unsupported type);
- `GET /api/attachments/<sha256>` — return the stored bytes with the reference's `content-type` and `cache-control: immutable`; unknown or invalid ids are `404`;
- `GET /api/health`.

One message is processed at a time; a second concurrent POST gets `409`. Input is not dropped while a turn runs: plain text in the composer queues through `POST /api/session/queue`, and `/steer <text>` injects into the running turn through `POST /api/session/steer`. Queued turns have no SSE stream of their own, so the client sees them on the next history refresh.

The workbench composer recognises a `/plan` prefix: `/plan` and `/plan off` only switch planning and are never sent to the model, while `/plan <message>` switches planning on first and then sends the rest as an ordinary message (`/plan` and `/plan off` do not send attachments; they stay in the composer). While planning is active a notice strip appears above the composer, and an `exit_plan` review shows up as a plan card in the conversation; only "approve and execute" leaves planning.

The workbench "Tasks" page is real data: it lists background jobs visible to the current session (status, output bytes, start time and duration), opens a live job's output (reading `/api/jobs/<id>/output`, which never consumes the model cursor) and stops it; history rows show lifecycle facts only, with the output pane explicitly reporting that output is unavailable. Empty, load-failure and missing-settlement (`unknown`) states are all real — no seeded jobs or demo automations remain.

## Options

| Option | Meaning |
|---|---|
| `--port <n>` | listen port, default 4173, 0 = random |
| `--home <dir>` | base harness home, default `.harness`; a non-default profile keeps its data in `<home>/profiles/<name>` |
| `--cwd <dir>` | working directory for tools |
| `--model <name>` | model for the session opened at startup when this process embeds hostd, default `deepseek-chat`; a proxied supervisor hostd ignores it and takes its route from `llm.json`'s `default` |
| `--mode <id>` | Agent mode id for the session opened at startup: a builtin or `<home>/modes/<id>.md`; default `react` |
| `--profile <name>` | capability profile from `<home>/profiles/<name>/profile.json`, default `default`; its sessions/settings/plugins are stored in the same directory |
| `--dump-profile` | print the resolved profile as JSON and exit 0 |
| `--title <text>` | session title |
| `--yes` | allow shell commands without approval (default deny) |
| `--token <secret>` | require `Authorization: Bearer`; also `HARNESS_WEB_TOKEN` |

## Known Limitations

- Single user, one active session; opened sessions stay cached in `SessionHost`, so switching does not rebuild the harness. A profile change rebuilds only the active session (same session id) and disposes the other cached harnesses. Bearer token optional on a loopback bind, required on any other bind; no accounts, no TLS.
- Model switching is session-level: `POST /api/session/model` writes the session header and applies from the next request; after a refresh the client shows it from `provider`/`model`/`reasoningEffort` in `/api/sessions`. A switch to an unconfigured provider or a model outside the catalog still succeeds; the error surfaces from `ctx.llm` at call time. When an entry route exists — including `llm.json`'s `default` — a rebuilt or resumed harness takes that route instead of the saved header selection.
- Planning is session-level too: `POST /api/session/plan` writes the session header and `/api/sessions` exposes `plan` after a refresh. Review only exists through this page's approval overlay; without a browser connection the review hangs until it times out and is treated as a rejection (planning stays). Neither `/plan` nor `/plan <message>` ever enters the model history.
- Jobs live only in the host process: `/api/jobs` can list history, but a restart loses the output rings and `/output` answers `unavailable` for history rows; the tasks page polls instead of receiving pushes.
- Shell approval is a per-request Allow/Deny in the page; `--yes` auto-allows. `ask_user` has no dialog because the host passes no `ask` handler.
- Search: at startup `TAVILY_API_KEY` or `SEARXNG_URL` (first match) provides `web_search`; with neither, the tool is not registered.
- The shell is served from `HARNESS_DIST` when set, otherwise from the supervisor's current release artifact; a missing shell source fails startup (no fallback page). A dropped stream does not reconnect.
- No agent-tree or DAG view: parentage shows up only as grouping in the session picker and `depth` in the Subagents panel.
