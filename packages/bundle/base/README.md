---
description: "Base harness composition: mount records, LLM, context, tools, agents, loop, JSONL persistence, and file tools, then create one conversational agent."
kind: "package-reference"
---

# @new-harness/base

English | [中文](README.zh.md)

## Summary

`@new-harness/base` is the composition every surface shares. `createHarness(options)` mounts `RecordStore`, `LlmRegistry`, `ContextRegistry`, `ToolRegistry`, `AgentRegistry`, and `AgentLoop`; registers the DeepSeek provider (or an injected factory); opens or creates a JSONL session; registers a system-prompt section (a preset when given, and the nearest `AGENTS.md` chain); mounts `read_file`/`write_file`/`list_dir`, `find_files`/`search_text`, `git_status`/`git_diff`/`git_log`, `todo_write`/`todo_read`, `skill_list`/`skill_load`, MCP tools from `<home>/mcp.json`, `ask_user` when `ask` is provided, `run_command` with the approval hook, and `fetch_url` (plus `web_search` when a backend is supplied); and creates one agent bound to that record and model route. It returns the context, agent handle, record, session id, home, and a `dispose()`.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

```text
import { createHarness } from '@new-harness/base'

const harness = await createHarness({ resume: true })
harness.agent.send({ content: 'hello' })
await harness.agent.whenIdle()
console.log(harness.record.deriveMessages().at(-1))

await harness.dispose()
```

Options:

- `cwd` — working directory for the file tools, default `process.cwd()`;
- `home` — harness home, default `HARNESS_HOME` or `<cwd>/.harness`;
- `route` — `{ provider, model }`, default `deepseek/deepseek-chat`;
- `apiKey` — passed to DeepSeek, default `DEEPSEEK_API_KEY`;
- `sessionId` — open that session (restore if the file exists);
- `resume` — without `sessionId`, restore the latest session;
- `systemPrompt` — replace the default system section;
- `title` — optional display title written to session metadata;
- `instructions` — read `AGENTS.md` from cwd and ancestors, default `true`;
- `preset` — agent mode from `<home>/presets/<name>.md`; selects prompt, optional route, tool policy (including schema visibility), approval rules, read-only, and max steps;
- `sandbox` — `true` for the local policy gate, `'windows-low'` for Windows low-integrity shell/job commands, `false` to disable; MCP/LSP/plugins are not confined;
- `environment` — inject time/timezone/cwd/platform, default `true`;
- `skills` — load `<home>/skills`, default `true`;
- `mcp` — start `<home>/mcp.json` servers, default `true`;
- `guard` — a `ToolGuard` installed on the registry (read-only mode, allow/deny);
- `maxHistoryChars` — compaction budget for history, default `24_000`;
- `compaction` — `basic` (default) or `summary` (one model call to summarize the old prefix);
- `telemetry` — append local telemetry to `<home>/telemetry.jsonl`, default `false`;
- `search` — optional web search backend; without it `web_search` is not registered;
- `ask` — optional human-question implementation; without it `ask_user` is not registered;
- `approve` — approval callback; base registers it as a `ctx.approval` provider consumed by shell and jobs;
- `llmFactory` — replace the provider factory (tests, other backends).

## Understand the implementation

The mount order follows the dependency order: record → llm → context → tools → agents → loop. Persistence is constructed after `records` and before the agent, so restoring history happens before `agents.create()`. The agent driver payload is `{ record, route }`, which is the loop's `LoopBinding`. `dispose()` unmounts tools, disposes the agent, flushes persistence, then disposes the context.

## Further Exploration

- [`@new-harness/loop`](../../agent/loop/README.md) — the driver that runs turns.
- [`@new-harness/session-persistence-jsonl`](../../session/persistence-jsonl/README.md) — session files.
- [`@new-harness/tool-fs`](../../fs/tool-fs/README.md) — the mounted file tools.
- [`@new-harness/tool-shell`](../../shell/tool-shell/README.md) — the mounted shell tool.
- [`@new-harness/tool-web`](../../web/tool-web/README.md) — fetch and optional search tools.
- [`@new-harness/tool-search`](../../fs/tool-search/README.md) — file discovery and text search.
- [`@new-harness/tool-git`](../../git/tool-git/README.md) — read-only git tools.
- [`@new-harness/tool-ask-user`](../../interaction/tool-ask-user/README.md) — human questions.
- [`@new-harness/agent-instructions`](../../context/agent-instructions/README.md) — AGENTS.md loading.
- [`@new-harness/tool-todo`](../../todo/tool-todo/README.md) — the in-memory todo list.
- [`@new-harness/skill`](../../skill/skill/README.md) — skill discovery and loading.
- [`@new-harness/preset`](../../preset/preset/README.md) — system prompt presets.
- [`@new-harness/mcp`](../../mcp/mcp/README.md) — MCP stdio client.
- [`@new-harness/tool-policy`](../../policy/tools/README.md) — tool guards and read-only preset.
- [`@new-harness/compaction-summary`](../../compaction/summary/README.md) — model-based history compaction.
- [`@new-harness/telemetry`](../../telemetry/telemetry/README.md) — opt-in local event log.

## Model Experience

### What the model sees

A system section, the recovered history, three file tools, `find_files`/`search_text`, `run_command`, and `fetch_url`. Everything else is composition.

### Token effect

The system section and conversation history are sent on every step; file tool results are appended as tool messages.

### KV Cache effect

A stable system section and prefix allow provider-side prefix reuse; new tool results append at the end.

## Known Limitations and Deferred Work

- **One agent per harness.** No subagents, teams, or multiple sessions in one context.
- **No compaction.** Long histories grow until the provider limit.
- **Sandbox is policy or write confinement.** `sandbox-local` is a command denylist; `windows-low` confines writes but does not restrict reads or network. File tools enforce the working-directory boundary; shell runs whatever the approval hook allows.
- **Only DeepSeek by default.** Other providers need `llmFactory`.
- **No streaming to the caller.** The loop collects the full reply before returning.

## Dev Note

This is the only package that knows every core service at once. Keeping the composition here means the CLI stays a thin shell and a future Web host can reuse the same mount.
