---
description: "The single path that puts a state on screen: a model-authored <present> block, a catalog derived from state owners, validation, and session events."
kind: "package-reference"
---

# @new-harness/present

English | [中文](README.zh.md)

## Summary

`@new-harness/present` owns the one channel that makes a state appear on screen. The model writes a `<present>…</present>` block into its reply; the loop strips the block out of the visible text and hands it to `ctx.present`. The service validates it against a catalog — does the state exist, does it support the requested form — and records exactly one event per present: `present/action` on success, `present/failed` on rejection. Nothing about a state's content is cached: the catalog asks every state owner on every assembly.

It registers no tools, so it works in every organization, including `single` (chat) where no tool surface exists at all.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations](#known-limitations)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

```text
// mount in a host row, before the agent is created
const off = mountPresent(ctx, { cwd })

// or with your own state owners
mountPresent(ctx, { cwd, owners: [myOwner] })
```

The model-facing protocol is one line of JSON inside the markers:

```text
<present>{"form":"focused","by":"user","reason":"你要看本会话的文件","blocks":[{"state":"files","params":{}}]}</present>
```

- `form`: `inline` (grows in the conversation), `focused` (takes the screen; the conversation collapses to a recallable line), `ambient` (one line at the side).
- `by`: `user` when the user asked to see it, `agent` when the agent judged it worth showing.
- `reason`: one sentence shown next to the record line.
- `blocks`: one or more `{ state, params }`; no parameter means `{}`.

The service exports `PresentSplitter` and `parsePresentPayload`; the loop uses the splitter to strip blocks from the model's stream without losing a character of the surrounding text, and the service uses the parser for shape validation.

## Understand the implementation

**Catalog.** `PresentService.catalog(sessionId)` maps every owner through `inspect(context)` right now. Each entry carries the state id, title, supported forms, lifetime (`task` = close when the state ends, `session` = live as long as the session), and whether there is content at this moment. The built-in owners are `tasks` (durable tasks + background jobs), `files` (files read or written this session, from the filesystem observation policy), and `subagents` (running activations). A state with no content is still presentable — the panel opens on its empty state or its real read error.

**Prompt.** The `present` hook runs at `order: 60` and reads each owner once per assembly. The system prompt contains the state ids, titles, supported forms, parameter hints and protocol. The hook contributes each state's `hasContent` and optional `detail` to the current request's `[Harness context]` message. If an owner's `inspect()` throws, assembly fails.

**Execution.** `accept(record, payload)` checks three things: the state is registered, the form belongs to that state, and a block is present. On success it appends `present/action` with `{ by, reason, form, blocks }`; each block records the owner's lifetime, whether the state had content at that moment (`hadContent`), and, for `ambient`, the resolved one-line text. On failure it appends `present/failed` with a human-readable `error`. Both are ordinary record events: replay and resume read them, and they never project into model-visible history.

**Stripping.** `PresentSplitter.push()` returns only the text that can be shown; it holds back a trailing partial `<present>` marker and never emits block contents. `flush()` releases the remainder, and an unclosed block becomes a protocol failure rather than visible text.

## Further Exploration

- [`@new-harness/loop`](../../agent/loop/README.md) — strips blocks from the reply stream and calls `accept()` after `assistant/message`.
- [`@new-harness/context`](../../core/context/README.md) — the assembly hook the catalog rides on.
- [`@new-harness/record`](../../core/record/README.md) — where `present/action` and `present/failed` live.

## Model Experience

### What the model sees

In all modes, including chat, the `## 状态上屏（present）` section explains how to match “看下 X” against the catalog, request a state with JSON and check its form. Empty states are still presentable. Each request also carries a live line per state, such as `present files: 有内容（2 个文件）`.

### Token effect

Each owner adds one declaration and one live line. The live lines belong to the current request and do not accumulate in conversation history.

### KV Cache effect

Changes in call counts, task counts or other inspection results leave the system prompt intact. Registering or removing a state changes the catalog and its prompt prefix.

## Known Limitations

- **Three built-in owners.** Plugins add states with `ctx.present.registerOwner(owner)`. For example, the [Context and usage plugin](../../plugin/context-audit/README.md) registers `plugin:context-audit` (上下文与用量). The next assembly includes the state. Calling the disposer removes it.
- **`ambient` is declared by having the renderer.** `forms` lists only `inline` and `focused`; a state is ambient-capable exactly when it implements `ambient()`, and `formsOf` derives the third form from it. Declaring `ambient` in `forms` while implementing nothing is not expressive but impossible, so the catalog and the rejection message cannot disagree with what the shell can actually draw.
- **No pinning here.** Pinning is a shell action on an already-presented block.
- **No quota.** A present may carry any number of blocks; the shell lays them out.
- **Only the loop strips blocks.** A different driver that writes `assistant/message` directly would have to use `PresentSplitter` itself.

## Dev Note

The block is parsed in the loop, not in the host HTTP layer, because the recorded `assistant/message` and the streamed `loop/delta` must both be free of the protocol; parsing after the record is written cannot undo that. The service validates rather than decides: it never picks states, never retries, and never asks the model again on failure.
