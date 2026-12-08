# @new-harness/tui

English | [中文](README.zh.md)

## Summary

`new-harness tui` is the full-screen terminal entry: alternate screen, raw-mode
keys, streaming assistant text, one card per tool call, an inline `y/N`
approval line, and live step progress in the status line. Composition is still
`createHarness` from `@new-harness/base`; this app owns only the screen. It is
split four ways so the behaviour can be tested without a terminal:

| file | owns | depends on |
|---|---|---|
| `src/app.ts` | `initialState()` and the pure `reduce(state, action)` state machine; `/cap` text parsing; side effects are returned as `TuiEffect` | nothing (pure) |
| `src/render.ts` | `renderFrame(state, { cols, rows })`, a pure frame of exactly `rows` lines | the state types |
| `src/terminal.ts` | `Terminal` interface, `RealTerminal` (raw mode, alternate screen, key parsing), `FakeTerminal` for tests | `node:process` |
| `src/capability.ts` | opens the in-process capability host, attaches this shell, turns `preview`/`keep`/`cancel`/`settled` into host calls and host facts into text | `@new-harness/capability-runtime` |
| `src/main.ts` | option parsing, profile/settings precedence, harness assembly, event binding, approval gate, capability command execution, exit path | everything above |

The CLI (`@new-harness/cli`) remains the piped/REPL entry; the TUI refuses to run
without a real terminal instead of hanging on input that will never arrive.

## Usage

```sh
npm run tui
npm run tui -- --resume
npm run tui -- --session my-session
npm run tui -- --cwd ./project --home ./.harness
npm run tui -- --profile coder --yes
```

Set `DEEPSEEK_API_KEY` before the first real turn. The session is written to
`<home>/sessions/<id>.jsonl`, exactly like `npm run chat`. `--home` is the *base*
home: the `default` profile uses it directly, any other profile keeps its
sessions, settings and plugin data in `<home>/profiles/<name>`.

If stdin or stdout is not a TTY (CI, pipes, redirected output) the process prints
`new-harness-tui: requires an interactive terminal …` and exits with code 2 —
it never waits for a key that cannot arrive. Use `npm run chat` or an `rpc`
profile for scripted input.

## Keys

| Key | Action |
|---|---|
| `Enter` | send the input line |
| `Backspace` | delete one character |
| `Esc` | clear the input line |
| `PgUp` / `PgDn` | scroll the transcript by 10 lines; scrolling pauses auto-follow, scrolling back to the bottom resumes it |
| `↑` / `↓` | scroll one line |
| `Ctrl-C` | cancel the running turn; when idle (or on a second press) quit |
| `q` | quit when the input line is empty and no turn is running |
| `y` / `n` / `Enter` | answer the pending approval (`Enter` = deny) |

Approvals appear as `approve? <command>  [y/N]` above the input line while the
turn is blocked on the decision. Parallel tool calls that each need approval are
queued and shown one at a time; answering the visible one reveals the next.
`--yes` answers every approval with allow and never shows the line. `Ctrl-C`
denies the pending approvals and cancels the turn, so no tool keeps waiting after
the user asked to stop. `--yes` is only an answer to shell approvals: it never
turns a capability preview into an active capability.

## Capability commands

The TUI is a second consumer of the same capability host facts the Web shell
uses. The host is created in this process and the shell attaches to it with a
`tui:<pid>` holder; `preview` leases, expiry, settlement and history stay host
state, the screen only shows what the host answers. A persistent line under the
header shows `active N · preview N (expires HH:MM) · settled N`; the status is
read again on startup and after every command, never counted down locally.

Type a `/cap` line in the input row (it is a shell command, not a chat message
for the model):

| Command | Host call |
|---|---|
| `/cap` or `/cap list` | catalog + active + live previews + settlement counts + attached shells |
| `/cap preview <capabilityId>` | `preview` on `conversation:<sessionId>` for this shell |
| `/cap keep [activationId]` | `keep` with `actor: user, origin: explicit`; without an id it uses the single live preview of this conversation |
| `/cap cancel [activationId]` | `cancel` with `actor: user` |
| `/cap settled` | settlements, newest first: `expired`, `cancelled`, `detached`, `kept` |
| `/cap help` | the command list |

Errors keep their host code (`keep-not-preview: …`, `unknown-capability: …`) and
are printed as `[cap]` lines; they never turn into a success or leave the screen.
On startup the host settles previews left behind by the previous process
(`host-restart`) and the result is printed as a `startup:` line before the first
message; on exit the shell detaches (its own previews settle as `holder-detached`)
and then shuts the host down.

## Options

| Option | Meaning |
|---|---|
| `--home <dir>` | base harness home, default `.harness`; a non-default profile keeps its data in `<home>/profiles/<name>` |
| `--cwd <dir>` | working directory for tools |
| `--profile <name>` | capability profile from `<home>/profiles/<name>/profile.json`, default `default` |
| `--session <id>` | open or create that session |
| `--mode <id>` | Agent mode id for a new session: built-in `chat` / `react` / `plan-execute` or `<home>/modes/<id>.md`; without it the `modes use` default applies, then the built-in `react` |
| `--resume` | resume the most recently updated session |
| `--yes` | auto-allow shell approvals (no prompt) |
| `--help`, `-h` | print usage and exit 0 |

Precedence matches the CLI chat entry: explicit flag (`--cwd`) > `<home>/settings.json`
> profile rows > `createHarness` defaults.

## Understand

Every input — a key, a streamed delta, a record event, a resize — becomes a
`TuiAction`. `reduce()` returns the next state plus an optional effect (`send`,
`cancel`, `exit`, `approval`, `capability`), which `main.ts` performs. A
`/cap …` Enter is parsed by `parseCapabilityInput()` instead of being sent to the
model; its effect is a capability command, and `capability.ts` answers it with a
host call plus a fresh fact snapshot. `record/append` events
are translated: `step/start` becomes `{ type: 'step-start', index }`,
`assistant/message` becomes a `message`, `tool/result` updates its card.
`renderFrame()` then turns the state into a frame: header (session /
provider+model / mode id), the optional capability line, separator, transcript,
approval line, input line, footer. Each line is padded to `cols` and the frame
has exactly `rows` lines, so a full redraw overwrites the previous frame;
alternate screen and cursor positioning stay in `RealTerminal`.

The header carries the session's Agent mode id (`mode react`), read from the harness; the footer's status line carries the step progress: `step N`, built from the
latest `step/start` and its 1-based `index`. It updates as soon as the event
arrives and the last value stays after the turn ends, so an idle screen still
shows where the turn stopped. Sending a new message clears the previous turn's
progress; the step number is the per-turn index the loop declares, so it
restarts at 1 on the next turn.

Transcript entries keep their chronological order in one `entries` array:
`user`, `assistant` (streaming until the recorded message arrives), `tool` (one
card per `callId`, updated by `tool/result`, results truncated to 6 lines plus
`… (+N lines)`), `error`, `notice` (assembly diagnostics) and `capability`
(the `[cap]` output of capability commands).

## Known Limitations

- Windows: raw mode needs a real console (Windows Terminal, or conhost with VT
  processing enabled). When `stdin.setRawMode` is missing or either stream is not
  a TTY, `RealTerminal.enter()` throws a clear error and the entry exits 1 instead
  of drawing a broken screen. Legacy consoles without ANSI support may show the
  escape sequences literally.
- No `ask_user`: the entry passes no `ask` handler, so the tool is not mounted
  and the model cannot ask a structured question.
- No capability timer: the TUI redraws on state changes, not on a clock, so an
  expiring preview keeps its absolute `expires HH:MM` (never a countdown) and its
  `expired` settlement becomes visible on the next capability command or the next
  start, not while the screen sits idle.
- The TUI and the Web shell use the same profile data root, so a kept activation
  is the same record in both. Each process owns its own host instance: a live
  preview made in one process is settled as `host-restart` by the other process
  starting, and a running Web host does not re-read records another process wrote
  (the activation store is single-writer by contract).
- No markdown rendering, syntax highlighting, images or mouse support; ANSI is
  limited to bold/dim/foreground colour applied per segment: labels and
  prefixes dim, tool names and the brand bold, and a small status palette
  (green ready/ok, yellow working/running/approve, red error, cyan input and
  mode). No background blocks.
- Width is counted in code points, not display cells, so CJK double-width
  characters make lines wrap earlier than the terminal edge. On a narrow
  terminal the footer keeps the progress segment before the key hints, so the
  hints are the first thing truncated; the frame itself keeps exactly
  `cols × rows`.
- Progress needs `step/start`: the step `N` is the per-turn index from that
  event (it restarts at 1 on the next turn, not a session-wide total).
- The whole frame is redrawn on every change; there is no diffing or throttling.
- No history scrollback: quitting leaves the terminal restored to the shell and
  the transcript is gone (the session JSONL keeps the content).
- `q` quits only at an empty prompt; to send a message that starts with `q`,
  start it with a space (the send path trims it).
- No web search backend is wired (`TAVILY_API_KEY` / `SEARXNG_URL` are not read),
  and there is no `--read-only-tools` / `--sandbox` / `--telemetry` flag yet.

## Dev Note

`tests/render.spec.ts` covers layout, wrapping, tool-card truncation, the
approval line and the footer progress segment (including a narrow frame); `tests/app.spec.ts` covers input editing, send, scrolling,
approval answers, `step/start` progress and errors; `tests/terminal.spec.ts`
covers key parsing, the non-TTY `enter()` error and the CRLF/CSI handling in
`write()`; `tests/main.spec.ts` covers option parsing, the non-TTY message and
the settings/profile route precedence; `tests/tui.spec.ts` drives the real
assembly with a scripted LLM provider and `FakeTerminal`, asserting streamed
text, a tool card, the approval round trip (including queued parallel requests),
a `plan-execute` run whose step progress updates per real `step/start` and
stays on screen after the turn, and a header carrying the mode id with no
node/phase vocabulary anywhere in the frame, exactly one dispose and one terminal restore. No
test needs a TTY or the network.
