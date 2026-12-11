# @new-harness/cli

English | [中文](README.zh.md)

## Summary

`new-harness chat` is the terminal entry to the harness. It mounts `@new-harness/base`, reads one message per line, sends it to the agent, prints assistant/tool events, and persists the session as JSONL under the harness home. The CLI is a shell: composition lives in `@new-harness/base`.

## Usage

```sh
npm run chat
npm run chat -- --resume        # resumes the latest session
npm run chat -- --session my-session
npm run chat -- --cwd ./project --home ./.harness
npm run chat -- --profile coder
npm run chat -- coder           # runs the entrance declared in the profile (entry)
npm run chat -- coder --resume
npm run chat -- --profile coder --dump-profile
npm run chat -- --profile coder --dump-config
npm run chat -- --profile coder --dump-config-schema
npm run chat -- sessions --profile coder
npm run chat -- settings --profile coder
npm run chat -- sessions
npm run chat -- search hello
npm run chat -- export <id> --out session.md
npm run chat -- turns <id>
npm run chat -- usage <id>
npm run chat -- usage            # most recently updated session
npm run chat -- usage <id> --json
npm run chat -- trace <id>
npm run chat -- trace            # most recently updated session
npm run chat -- trace <id> --json
npm run chat -- replay <id>
npm run chat -- replay           # most recently updated session
npm run chat -- replay <id> --json
npm run chat -- eval run tests/fixtures
npm run chat -- eval run tests/fixtures --json
npm run chat -- fork <id> [--seq <seq>]
npm run chat -- plugins list --json
npm run chat -- plugins install ./my-plugin
npm run chat -- plugins add @scope/plugin@1.2.0
npm run chat -- settings
npm run chat -- settings set model deepseek-chat
npm run chat -- providers
npm run chat -- providers --profile coder
npm run chat -- providers --json
npm run chat -- providers --refresh
npm run chat -- profile install ./bundle-hello --profile coder
npm run chat -- profile sync --profile coder
npm run chat -- profile list --profile coder
npm run chat -- profile remove @scope/bundle-x --profile coder
npm run chat -- attachments gc --profile coder
npm run chat -- up
npm run chat -- up --port 4190 --no-browser
npm run chat -- run "explain the build"
npm run chat -- run "explain the build" --json   # one JSON event per line
npm run chat -- rpc --home .harness
npm run chat -- browser open https://example.com/
npm run chat -- browser open https://example.com/ --json
npm run chat -- browser shot https://example.com/ --out example.png
```

Set `DEEPSEEK_API_KEY` before the first real turn. `AGENTS.md` files from the working directory and its ancestors are loaded into the system prompt. The agent can read/write files and asks before each shell command.

### Product startup

`new-harness up` (here `npm run chat -- up`) starts the whole product in one process tree and stays in the foreground:

- it reads `<home>/supervisor/supervisor.lock`: when the lock names a live process the control plane is already running for that home and is left alone, otherwise it starts `new-harness-supervisor up` for the home;
- it starts `new-harness-web` on `--port`, waits for both entries to print their ready lines, then prints the address and opens the default browser.

When something already answers on `--port`, `up` starts nothing and only prints/opens the address; when only the control plane is missing it starts just that. Ctrl+C / SIGTERM stops the entries it started: each gets a grace period to shut down on the signal, then the whole process tree is ended (on Windows `taskkill /T /F`, so the hostd started by the supervisor goes with it). If either entry exits on its own, `up` stops the rest and exits 1; a tree it could not stop is reported and also exits 1.

| Option | Meaning |
|---|---|
| `--port <n>` | web shell port, default 4173; `0` lets the web shell pick a free one |
| `--home <dir>` | base home shared by the supervisor and the web shell, default `.harness` |
| `--control-port <n>` | control port of the supervisor it starts, default 4178 |
| `--hostd-port <n>` | hostd port of that supervisor, default 4175; its candidate and preview ports derive from it |
| `--no-browser` | do not open a browser once the address is ready |
| `--model <name>` | model name passed to the web shell |

`up` never builds or bootstraps a release artifact: a home without `<home>/supervisor/state.json` and a current world makes the supervisor fail and name the `bootstrap` command. It also reads no `env` file, so gateway variables come from the process environment it inherits.

### Machine-readable run

`run --json` writes one JSON object per line and nothing else on stdout (diagnostics go to stderr); plain `run` is unchanged and still prints the final text.

| Event | Shape |
|---|---|
| `delta` | `{ "type": "delta", "text": "…" }` — one model text increment |
| `tool` | call `{ "type": "tool", "phase": "call", "callId", "name", "arguments" }`; result `{ "type": "tool", "phase": "result", "callId", "content", "isError" }` |
| `present` | `{ "type": "present", "ok": true, "by", "reason", "form", "blocks" }` or `{ "type": "present", "ok": false, "error" }` |
| `action` | `{ "type": "action", "ok": true, "action", "title", "args", "receipt"?, "result"?, "stateVersion"? }` or `{ "type": "action", "ok": false, "error" }` |
| `error` | `{ "type": "error", "message" }` |
| `done` | `{ "type": "done", "ok", "exitCode", "text", "sessionId"? }` — final assistant text and exit status |

Every run ends with `done`; a failed turn writes `error` first, `done` carries `ok:false` and `exitCode:1`, and the process exits 1. Only events written by this turn are emitted, so `--resume` does not replay history.

### Profile entries

`new-harness <profile>` (here `npm run chat -- <profile>`) reads the profile before anything else and starts whatever its `entry` says; `chat` is the default. Known subcommands win over profile names, so `chat`, `run`, `sessions`, … can still only be selected with `--profile <name>`:

| `entry` | What starts | Extra options passed through |
|---|---|---|
| `chat` (default) | the terminal REPL, exactly like `chat --profile <name>` | all chat flags |
| `web` | `startWebHost()` from `@new-harness/web`; prints the URL and stays up until SIGINT/SIGTERM | `--port <n>`, `--token <secret>`, `--yes`, `--model`, `--mode`, `--title` |
| `headless` | `runOnce()` from `@new-harness/headless` with the remaining positional arguments joined into one prompt; prints the final text | `--yes` |
| `sdk` | `createClient()` from `@new-harness/sdk` and a one-line REPL that streams deltas and exits on `/exit`; a non-TTY stdin exits immediately | — |
| `acp` | nothing: exits 1 with `profile entry "acp" is not available in this build` | — |

Options the entrance does not consume are still parsed only by that entrance; `new-harness <profile> --dump-profile` (and `--dump-config` / `--dump-config-schema`) inspects the profile and exits before launching anything. A headless entry with no positional arguments fails with `headless entry needs a prompt`. The Web host uses `<home>/profiles/<name>` as its data root and keeps watching `profile.json` for hot reload, just like `new-harness-web --profile <name>`.

The CLI rebuilds the harness on profile changes between inputs. When `profile.json` exists at REPL start, the CLI watches it (debounced); after a change it rebuilds from the new rows before the next prompt, reusing the current session id, prints `[profile reloaded] <name>  session <id>`, and releases the old harness. A rebuild failure prints `profile: reload failed: …; keeping the current harness` and keeps the old one. A `default` profile without a file is not watched. The Web host uses the same open-new-then-dispose-old order but swaps immediately.

If a profile name equals a built-in subcommand (for example `chat`), the subcommand wins; the CLI prints `profile: profile "chat" is shadowed by the "chat" subcommand; use --profile chat to start that profile`.

Inside the REPL:

- `/exit` — quit;
- `/session` — print the current session id;
- `/queue <text>` — while a turn is running, queue it after the current turn (runs in order, source `queue`); with no turn running it is sent immediately;
- `/queue` — list messages that have not started;
- `/steer <text>` — inject into the running turn's next request (no new turn, source `steer`); with no running turn it says so and points at `/queue`;
- `/jobs` — list background jobs visible in this process (its own plus unowned), with status, output bytes and owner;
- `/job <id>` — read output added after the model cursor (advancing it) and print the settlement detail;
- `/job kill <id>` — stop the job and await settlement (reason `cancelled by the user`);
- `/help` — list commands;
- `/plan` — enter planning (session-level state written into the session header; the next request's system prompt gains a plan policy section and the tool catalog is unchanged);
- `/plan off` — leave planning;
- `/plan <message>` — enter planning and send `<message>` as an ordinary message;
- `Ctrl-C` — cancel the running turn; at the prompt, exit.

While planning is active the model may call `exit_plan` to submit a plan: the CLI prints the plan text, then asks `approve plan? [y/N]`. `y` leaves planning and returns `{"approved":true}`; any other answer triggers one more optional feedback line, planning stays, and the tool result carries the feedback. A rejection or missing interactive input makes `exit_plan` fail closed. `/plan`, `/plan off` and the review prompts themselves never enter the model history.

The REPL reads input through a line queue instead of nested `rl.question` calls, so a pipe or script that writes several lines at once (`/plan`, the message, `y`) has them consumed in order. That is what makes scripted end-to-end smoke runs possible. Input keeps being read while a turn runs: `/queue`, `/steer`, `/jobs`, `/job` and friends are handled immediately, plain text is queued automatically, and only commands that would start a turn (custom commands, `/plan <message>`) ask you to use `/queue` instead.

### Jobs

`new-harness jobs [--session <id>] [--json]` folds `job/start` / `job/end` from the session record and lists historical jobs (id, kind, status, exit code, start/end times); a job with a start but no end is `unknown` — incomplete history, never inferred as completed or failed. `jobs output <id>` and `jobs kill <id>` need the **live host process**: a standalone CLI process has no job registry, so those commands state that explicitly and point to the chat REPL's `/job` commands or the Web tasks page.
`new-harness tasks [<id>] [--session <id>] [--json]` reads `<home>/tasks/tasks.jsonl` directly and prints the durable task list (id, status, kind, attempts, updated, title), one task's full history when given an id (instruction, error, result, per-attempt job/times), or JSON. It is read-only: a standalone process has no live job registry, so `task_start` / `task_retry` / `task_cancel` stay on the model tools and `POST /api/tasks`.

### Fork

`new-harness fork <id> --seq <seq>` copies the source session up to and including that seq, so it may cut inside an open turn; the child header carries the `{ forkedFrom, inheritedEventCount }` inheritance marker. Omitting `--seq` copies through the last `turn/end`. Forking only writes the child file; it neither opens nor activates the child.

### Plugins

`new-harness plugins <list|install|add|remove|enable|disable|reload> [target] [--json]` manages plugin packages under `<home>/plugins/` (`plugin.json` manifests, dependencies, permissions and a content/lock transaction). The command only mounts rows and never opens a session: `install` runs the transaction against a local directory; `add <npm-spec>` runs `npm pack <spec> --ignore-scripts`, extracts the tarball, recursively installs missing plugin dependencies and runs the same transaction (npm resolves registry/tag/range/auth/proxy; lifecycle scripts never run); `remove` deletes the installed package (dependents become blocked afterwards); `enable`/`disable` update `plugins.json.disabled`; `reload` rebuilds every plugin in dependency order. Manifest/dependency/permission errors show up in the list as `failed`/`blocked` plus an error string, while the command itself just prints status; `--json` emits a machine-readable shape.

## Options

| Option | Meaning |
|---|---|
| `--max-total-tokens <n>` | session token budget (input+output) across the whole session; crossing it fails the turn with `budget exceeded: …`. Persisted in the session header, so resume keeps it |
| `--max-input-tokens <n>` / `--max-output-tokens <n>` | optional per-side session limits; both require `--max-total-tokens` |
| `--resume [id]` | resume the latest session, or the given one |
| `--session <id>` | open or create that session |
| `--provider <name>` | model provider, default `deepseek` |
| `--model <name>` | model name, default `deepseek-chat` |
| `--mode <id>` | Agent mode id for new sessions: built-in `chat` / `react` / `plan-execute`, or a file at `<home>/modes/<id>.md`. Without it the `modes use` default applies, then the built-in `react` |
| `--cwd <dir>` | working directory for file tools |
| `--home <dir>` | base harness home, default `.harness` |
| `--title <text>` | display title for the new or resumed session |
| `--profile <name>` | capability profile from `<home>/profiles/<name>/profile.json`, default `default`; a non-default profile keeps its sessions, settings, commands and plugin data in `<home>/profiles/<name>` |
| `--dump-profile` | print the resolved profile `{ name, entry, dir, bundles, compose, rows, warnings }` as JSON and exit 0 (manifest only, no bundle loading) |
| `--dump-config` | load the profile's bundles, print the composed row config `{ name, dir, bundles, rows, sessionRows, profileWarnings, composeWarnings }` as JSON and exit 0; `rows` keep mount order after `disabled`/`insert` |
| `--dump-config-schema` | load the bundles, print the draft 2020-12 JSON Schema for `profile.json` (entry from `PROFILE_ENTRIES`; one `id`-pinned branch per capability row with its field-level config schema and one per loaded bundle row with that row's `configSchema`; unknown row/compose ids match no branch, so a typo is rejected instead of accepting any object) and exit 0 |
| `--read-only-tools` | block tools that modify files or run commands |
| `--sandbox windows-low` | run shell/job commands with a low-integrity token; MCP/LSP/plugins are not confined |
| `--telemetry` | append local telemetry to `<home>/telemetry.jsonl` |
| `--yes` | set the ask fallback to allow |
| `--allow <regex>` | auto-allow matching shell commands (repeatable) |
| `--deny <regex>` | deny matching shell commands (repeatable, wins over allow) |

`new-harness sessions [--home <dir>]` lists saved sessions with their first user message and the Agent mode id read from the session header (`[react]`); a session header without a mode shows none.

`new-harness sessions search <query> [--json] [--limit <n>] [--regex]` searches titles and user/assistant/tool text across saved sessions and returns bounded `matches` (`seq`/`type`/`snippet`) per session; malformed lines are reported as `skippedLines`, unreadable files appear as `error` results. `new-harness search <query> [--home <dir>] [--regex] [--limit <n>]` is the same search in text form.

### Modes

`new-harness modes [list] [--json]` lists the built-in modes plus `<home>/modes/*.md`, one line per mode (`id (builtin)  organization  description`); `--json` prints `{ modes: [{ id, description?, builtin }] }`. `modes show <id> [--json]` prints the mode file text (the normalized text for a builtin mode with no file); `--json` prints `{ mode, builtin, content }` where `mode` is `{ id, description?, prompt?, capabilities, organization, policies? }` — a mode never carries a model, tool name or topology. `modes validate <id> [--file <path>|-] [--json]` validates the stored mode, or a candidate file (`-` reads stdin) without writing anything; a bad mode prints `invalid: <reason>` and exits 1. `modes use <id>` validates the mode and records it as the default for **new sessions** of this profile (a one-line `<home>/mode` file read by `chat` / `run` / `tui` and the web entry); `--mode` on an entrance wins for that run, and an already-open session keeps its mode because the core has no runtime `setMode`.

`new-harness usage [<id>|--session <id>] [--json]` reports the token usage recorded in a saved session: call count, input/output totals, and — when the profile's `<home>/pricing.json` prices those models — per-model cost and a total in the table's currency. Without a price the command still exits 0 and reports tokens plus `unknownCalls` instead of inventing money. It also reads the estimate fields on `request/header` to report the latest step's context pressure: `window`/`ratio`/`remaining` when the model declares a context window, and a `partial` marker when images were not estimated. Sessions without an estimate print `context  unknown`. Output:

```text
usage  session-mx7497ut-di727a  calls=2  input=3000000  output=500000
context  total=12000  window=200000  ratio=0.0600  remaining=188000
budget  total=5000000  used-input=3000000  used-output=500000  used-total=3500000  remaining=1500000
  stub-1  calls=2  input=3000000  output=500000  cost=4
cost  4 USD
```

`--json` prints `{ session, calls, inputTokens, outputTokens, usage, budget?, remaining?, context?, currency, models, total, unknownModels, unknownCalls }`; `context` has the same shape as token-meter's `ContextPressure`. The text output always adds a `budget` line: `budget  none` without one, or `budget  total=1000 … used-input=… used-output=… used-total=… remaining=…`. Sessions whose model calls carry no usage report `no usage recorded in this session`.

`new-harness trace [<id>|--session <id>] [--json]` prints the turn → step → model/tool span tree of a saved session with each span's duration and status (`ok`, `error`, `cancelled`, `running`); without an id it reads the most recently updated session, and `--json` prints the same tree as structured `TurnTrace[]`.

`new-harness replay [<id>|--session <id>] [--json]` rebuilds every step's model request from the saved log and verifies it, printing the per-turn/per-step request summary plus the checks (`seq/monotonic`, `request/rebuild`, `tool/results`, `turn/closed`, `events/readable`) and any degraded notes; a failing check names the event `seq` and type behind it and the command exits 1. `--json` prints the whole `ReplayReport`. A log without request evidence fails `request/rebuild` (and exits 1); `degraded` only notes an empty log.

`new-harness eval run <dir> [--json]` replays each case directory under `<dir>` (a directory of its own counts as one case) against a minimal core-only harness: `<case>/session.jsonl` is the recording, `<case>/case.json` is optional `{ name, mode, expect: { turns, tools, replies }, fault: { call, kind } }` where `mode` is an Agent mode id. The runner first verifies the recording, then feeds the recorded inputs with a scripted provider and replayed tool results — no real tool runs, no network, no user session is opened. It prints `PASS`/`FAIL` per case with turn/tool/call counts and, for failures, the assertion with expected vs actual; a failing case exits 1. `--json` prints `{ dir, ok, cases }` where each case carries `failures` and the produced turns/replies/tools/outcomes/errors. A `fault` case passes only when the injected model call actually surfaces as `agent/error` and its turn ends failed (`throw`) or cancelled (`abort`); an injection that never fires fails the case.

`new-harness rpc [--home <dir>] [--cwd <dir>] [--profile <name>] [--session <id>] [--resume] [--yes]` starts a JSON-RPC 2.0 server on stdin/stdout instead of a REPL: one JSON message per line, protocol JSON only on stdout and diagnostics on stderr. It writes one `ready` notification first, then answers `run` (with `event` notifications for deltas, tool calls, tool results and errors), `cancel`, and `shutdown`; `shutdown` and stdin EOF both release the harness. The session defaults to a new one (`--session`/`--resume` change that), and shell approval is denied unless `--yes` is passed. The protocol table, error codes and limits are documented in [`@new-harness/sdk-rpc`](../../packages/sdk/rpc/README.md).

`new-harness browser open <url> [--json]` opens an http(s) URL with the machine's headless Edge/Chrome and prints the page title, the final URL, and the visible text (cut at 8000 chars with a `[truncated]` marker); `--json` prints the `BrowserPage` record instead. `new-harness browser shot <url> [--out <file>] [--json]` saves a PNG and prints `screenshot saved to <path> (1280x800)`, defaulting to a file in the system temp directory; `--json` prints `{ path, width, height }`. The command mounts `ctx.browser` with `@new-harness/browser-local` only — no session, profile, or harness assembly. `BROWSER_PATH` selects the browser executable. When no Edge/Chrome is installed — or `BROWSER_PATH` points at a file that does not exist — the command writes `new-harness browser: <reason>` to stderr and exits 1 instead of waiting.

Every runtime-data command (`chat`, `run`, `sessions`, `modes`, `search`, `export`, `turns`, `usage`, `trace`, `replay`, `fork`, `settings`, `providers`) also accepts `--profile <name>`. `--home` is the *base* home (the `profiles/` container); `default` keeps using it directly, while any other profile reads and writes under `<home>/profiles/<name>` — its sessions, `settings.json`, commands, `llm.json` and plugin data all sit next to that profile's `profile.json`.

`new-harness providers [--home <dir>] [--profile <name>] [--json] [--refresh]` prints the mounted providers for that profile: for each provider its id, `configured` state, base URL source (the settings key and the descriptor default), its cached model catalog, and its active failure policy when `llm.json` sets one (text `policy: retry=2 fallback=openai/gpt-4o limits=2/60`; the provider's `policy` field in `--json`), followed by the profile's `llm.json` diagnostics (`Harness.llmWarnings`). The first line names the profile and its data root; `--json` prints `{ profile, providers, warnings }`. Without `--refresh` the catalog is whatever the last successful discovery cached — normally empty, which is not an error. It assembles the harness with the profile's rows and calls no model; a rejected override or an unknown provider still exits 0.

`--refresh` asks every provider endpoint which models it serves, prints the refreshed catalog as `models: <ids>`, and exits 0 even when some providers fail: a failure is recorded as `catalog error: <message>` (also `catalogError` in `--json`) while the remaining providers are still refreshed; a provider without a probe is skipped. Discovery needs credentials and network access — a missing key shows up as a catalog error. With `--json`, each provider entry carries `models`, optionally `catalogError`, and `policy` when `llm.json` configures one.

`new-harness profile install <spec> | remove <name> | sync | list [--home <dir>] [--profile <name>] [--pm npm|pnpm]` manages the bundle packages installed inside `<home>/profiles/<name>/`, default profile `default`. `install` writes the profile's `package.json` when missing, runs `npm install --no-audit --no-fund --ignore-scripts <spec>` there, prints the installed name/version/`engines.newHarness`, and appends the package to the profile's `bundles`; a bundle whose declared `engines.newHarness` does not accept the host version fails the install, is uninstalled again, and exits 1 with the reason on stderr. `sync` reinstalls the profile's declared dependencies (no spec) and prints the bundles it can resolve from the profile directory; unresolvable names go to stderr as `profile:` warnings and do not fail the command (use it after `node_modules` is lost or the profile moved machines). `remove` uninstalls the package, drops the name from `bundles` (`bundle "x" is not in profile "y"` when it was not listed), deletes the empty `node_modules/@scope` directory and prunes the package's leftover `package-lock.json` records, so a local `file:` dependency does not leave an `extraneous` entry pointing at its source. `list` prints one bundle name per line. `--pm pnpm` (or the `--pnpm` shorthand) is passed through but untested here; npm is the default and the supported path.

Configuration precedence, including the row-mount exception, is defined once in the root README's 配置优先级 section. The whole resolved profile is passed to `createHarness`, so its `bundles` select the bundle packages and its `compose` patches their rows; `compose` entries that cannot be applied (unknown row id, missing insert anchor) are printed to stderr as `profile: compose: ...` without stopping the session, and `--dump-profile` prints `bundles`/`compose` alongside the resolved rows. The three dump flags are independent read-only exits: `--dump-profile` reads only the manifest, while `--dump-config` and `--dump-config-schema` load the bundles first (a bundle that fails to load exits 1) so what they print is the rows that would really mount. `run` accepts the same flags without a prompt.

## Known Limitations

- Streaming is text-only; tool calls and results appear after the step completes.
- Shell commands ask `y/N` unless a rule matches; `--sandbox windows-low` adds OS-level write confinement.
- `fetch_url` is available; set `TAVILY_API_KEY` to enable `web_search`.
- `git_status` / `git_diff` / `git_log` are read-only git tools.
- The system prompt includes the current time, time zone, working directory, and platform each turn.
- `ask_user` asks you a question in the terminal.
- `todo_write` / `todo_read` keep an in-memory list of developer work records for the session; items are records, not the user's current request, and the tools do not schedule or execute them.
- `skill_list` / `skill_load` read skills from `<home>/skills/*/SKILL.md`.
- MCP servers listed in `<home>/mcp.json` expose `<server>__<tool>` tools.
- `profile install` / `profile sync` run npm only; installed bundles resolve from the profile directory because `createHarness` passes the profile's own directory as the bundle `baseDir`.
- Profile entry `acp` is declarable but not implemented; it exits 1 instead of falling back to chat. `web`/`sdk`/`headless` are imported dynamically, so a broken install of one of those packages only fails when that entry is actually selected.
- The `sdk` entry REPL needs a TTY; with piped stdin it exits immediately (scripts should use a `headless` profile).
- `rpc` has no interactive approval or `ask_user`: shell commands are denied unless `--yes` is passed, there is no protocol channel to answer an approval prompt, and a changed `profile.json` is not hot-reloaded (restart the server).
- `browser open` / `browser shot` need Edge or Chrome installed (`BROWSER_PATH` overrides the path), are read-only (no click/type), and wait on `--virtual-time-budget` rather than real network quiescence, so a page that loads late can be captured early.
- One session per process; no session picker.
- Planning needs interactive review: the one-shot `run` entrance and non-TTY `rpc` have no review channel, so `exit_plan` fails closed there (planning stays). The `chat` review uses a terminal prompt.
- `/plan` and `/plan off` accept no attachments (the CLI has no attachment input); `/plan <message>` sends text only.
- Jobs are controllable only inside the chat process: `/jobs`, `/job` and `/job kill` exist only in the chat REPL; `new-harness jobs` reads history, while `jobs output|kill` report honestly that a standalone process has no registry. Jobs still running when the process exits are cancelled, but the teardown `job/end` may miss the disk (history stays `unknown`).
- `plugins` really assembles and executes enabled plugins (just like the Web plugin page), so broken plugins and plugin side effects happen inside the command; `reload` rebuilds every plugin instead of a single hot swap; `install` only copies a local directory and downloads nothing.
