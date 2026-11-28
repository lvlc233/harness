---
description: "Base harness composition: mount LLM providers from descriptors plus `<home>/llm.json`, records, context, tools, agents, loop, JSONL persistence, and file tools, then create one conversational agent."
kind: "package-reference"
---

# @new-harness/base

English | [中文](README.zh.md)

## Summary

`@new-harness/base` is the composition every surface shares. `createHarness(options)` mounts `RecordStore`, `LlmRegistry`, `ContextRegistry`, `ToolRegistry`, `AgentRegistry`, and `AgentLoop`; mounts the DeepSeek, Anthropic, and OpenAI-compatible providers from their descriptors and applies `<home>/llm.json` on top (an injected factory replaces all three); opens or creates a JSONL session; registers a system-prompt section (a preset when given, and the nearest `AGENTS.md` chain); mounts `read_file`/`write_file`/`list_dir`, `find_files`/`search_text`, `git_status`/`git_diff`/`git_log`, `todo_write`/`todo_read`, `skill_list`/`skill_load`, MCP tools from `<home>/mcp.json`, `ask_user` when `ask` is provided, `run_command` with the approval hook, and `fetch_url` (plus `web_search` when a backend is supplied); and creates one agent bound to that record and model route. It returns the context, agent handle, record, session id, home, provider-configuration diagnostics as `llmWarnings`, and a `dispose()`.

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
console.log(harness.llmWarnings) // [] when <home>/llm.json is absent or fully valid

await harness.dispose()
```

Options:

- `cwd` — working directory for the file tools, default `process.cwd()`;
- `home` — harness home, default `HARNESS_HOME` or `<cwd>/.harness`; provider configuration is read from `<home>/llm.json`;
- `route` — `{ provider, model }`, default `deepseek/deepseek-chat`;
- `apiKey` — passed to DeepSeek, default `DEEPSEEK_API_KEY`;
- `openaiApiKey`, `openaiBaseUrl`, `anthropicApiKey` — explicit credentials and endpoint for the built-in providers; they win over environment variables and `llm.json`;
- `retries` — retries before the first stream event, default `0`;
- `sessionId` — open that session (restore if the file exists);
- `resume` — without `sessionId`, restore the latest session;
- `systemPrompt` — replace the default system section;
- `title` — optional display title written to session metadata;
- `instructions` — read `AGENTS.md` from cwd and ancestors, default `true`;
- `preset` — agent mode from `<home>/presets/<name>.md`; selects prompt, optional route, agent-scoped tool visibility, approval rules, read-only, and max steps;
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
- `llmFactory` — replace the provider factory entirely: only `route.provider` is registered, no built-in provider is mounted, and a matching `llm.json` entry still applies (tests, other backends).

### Configure providers with `llm.json`

Base mounts `deepseek`, `anthropic`, and a generic OpenAI-compatible provider from their descriptors, then applies `<home>/llm.json`. A missing file means no overrides. A broken or partly invalid file never makes `createHarness` fail: every diagnostic is returned on `harness.llmWarnings`, prefixed with the file name and carrying the field path.

```text
{
  "schemaVersion": 1,
  "providers": {
    "deepseek": {
      "models": [
        {
          "id": "deepseek-chat",
          "label": "DeepSeek Chat",
          "contextWindow": 65536,
          "maxOutputTokens": 8192
        }
      ]
    },
    "openai": {
      "baseURL": "http://127.0.0.1:11434/v1",
      "apiKeyEnv": "LOCAL_LLM_KEY",
      "models": [
        {
          "id": "llama3.2",
          "label": "Llama 3.2 (local)",
          "reasoningEfforts": [{ "id": "low" }, { "id": "high", "label": "High" }],
          "inputModalities": ["text", "image"],
          "systemPromptUpdate": "in-history"
        }
      ]
    }
  }
}
```

Model entries merge into the descriptor catalog by id: the same id replaces the entry, a new id appends. Diagnostics look like `llm.json: providers.openai.models[0].id must be a non-empty string` (invalid model entries are dropped), `llm.json: unknown provider "local-proxy"` (the id is not mounted), or `llm.json: invalid JSON: ...` (the whole file is ignored). An invalid `baseURL` or `apiKeyEnv` is dropped field-by-field; a provider whose configuration fails validation stays listed as `configured: false` while the rest keep working.

## Understand the implementation

The mount order follows the dependency order: record → llm → context → tools → agents → loop. Provider mounting has its own fixed order: mount the three descriptors, read `<home>/llm.json`, then `configure()` every provider the file names. Mounting only registers the static catalog; `configure()` is what makes baseURL, the API-key environment variable name, and model metadata overrides effective. Persistence is constructed after `records` and before the agent, so restoring history happens before `agents.create()`. The agent driver payload is `{ record, route }`, which is the loop's `LoopBinding`. `dispose()` unmounts tools, disposes the agent, flushes persistence, then disposes the context.

The config surface has no hard failure path by design. `loadProviderConfig()` returns `{ providers, warnings }`: a missing file is `({}, [])`, a syntax error or non-object top level is `({}, [one warning])`, and a structurally valid file with bad fields keeps the good parts and warns for each bad path. `registerProviders()` then applies each entry with `ctx.llm.configure()`; an unknown id becomes a warning, and a rejected configuration is recorded as a warning instead of an exception. At no point does a bad `llm.json` prevent the agent from being created.

## Further Exploration

- [`@new-harness/llm`](../../core/llm/README.md) — the provider registry, catalog merge, and `configure()` validation base relies on.
- [`@new-harness/llm-deepseek`](../../llm/deepseek/README.md) — DeepSeek descriptor and configuration builder.
- [`@new-harness/llm-openai`](../../llm/openai/README.md) — OpenAI-compatible descriptor and configuration builder.
- [`@new-harness/llm-anthropic`](../../llm/anthropic/README.md) — Anthropic descriptor and configuration builder.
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

A system section, the recovered history, three file tools, `find_files`/`search_text`, `run_command`, and `fetch_url`. Provider configuration never reaches the prompt: it selects an endpoint, a key variable, and catalog metadata, all outside the request. Everything else is composition.

### Token effect

The system section and conversation history are sent on every step; file tool results are appended as tool messages.

### KV Cache effect

A stable system section and prefix allow provider-side prefix reuse; new tool results append at the end.

## Known Limitations and Deferred Work

- **One agent per harness.** No subagents, teams, or multiple sessions in one context.
- **No compaction.** Long histories grow until the provider limit.
- **Sandbox is policy or write confinement.** `sandbox-local` is a command denylist; `windows-low` confines writes but does not restrict reads or network. File tools enforce the working-directory boundary; shell runs whatever the approval hook allows.
- **The built-in provider set is fixed.** DeepSeek, Anthropic, and one OpenAI-compatible provider; another vendor needs `llmFactory` or a new adapter. `llm.json` can only configure ids that are already mounted.
- **The catalog is not a whitelist.** `llm.json` and the descriptors provide metadata only; a model id that is absent from both is still sent to the provider unchanged, and nothing validates model names or context limits.
- **A bad provider configuration is provider-level.** The file is read once at `createHarness()` with no hot reload. A configuration that fails validation marks exactly that provider `configured: false` (calls fail with `LLM_PROVIDER_CONFIG`) until the next successful `configure()`; the harness itself still starts.
- **No retry policy.** `retries` only retries before the first stream event; there is no backoff tuning, fallback provider, or per-error classification.
- **No streaming to the caller.** The loop collects the full reply before returning.

## Dev Note

This is the only package that knows every core service at once. Keeping the composition here means the CLI stays a thin shell and a future Web host can reuse the same mount.

`tests/base.spec.ts` covers composition behavior. `tests/llm-config.spec.ts` covers config parsing, warning paths, and apply semantics against temp directories and fake descriptors, so it needs no key and no network. `npx tsx scripts/llm-providers.ts --json` prints the provider catalog, merged models, and warnings from a seeded temp home; pass `--home <dir>` to inspect a real one.
