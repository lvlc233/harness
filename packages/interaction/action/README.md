---
description: "The in-turn channel for capability actions the model may start: a model-authored <action> block, a catalog derived from the capability manifest, validation, execution and session events."
kind: "package-reference"
---

# @new-harness/action

English | [中文](README.zh.md)

## Summary

`@new-harness/action` owns the channel that lets the model start a capability action inside a turn. The model writes `<action>{"action":"<id>","args":{…}}</action>` into its reply; the loop strips the block out of the visible text and hands it to `ctx.action`. The service checks four things — the action exists, its `authority` includes `model`, it does not need user confirmation, its args match the input schema — and then runs it through the host's capability runtime. An `action/started` is committed **before** execution (an external side effect cannot be rolled back, so the event that triggers it has to exist first), and success and failure each become one record event (`action/result` / `action/failed`), so the conversation always shows what happened; on recovery, an `action/started` with no result means the outcome of that execution is unknown.

It registers no tools, so it works in every organization, including `single` (chat) where no tool surface exists at all. It never confirms on the model's behalf: a confirmation-gated action is refused with a visible failure message.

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
// mount on the harness context, with the host's capability facts
const off = mountAction(ctx, { host })

// the model-facing protocol is one line of JSON inside the markers
<action>{"action":"harness.notes.search","args":{"query":"设计稿"}}</action>
```

- `action`: the action id from the catalog.
- `args`: an object; no parameter means `{}`. It must satisfy the action's input schema.

The service exports `ActionSplitter` and `parseActionPayload`; the loop uses the splitter to strip blocks from the model stream without losing a character of the surrounding text, and the service uses the parser for shape validation.

## Understand the implementation

**Catalog.** `ActionService.catalog()` filters `host.actions()` down to entries whose `authority` includes `model`. The host derives that list from the capability manifest (id, title, description, input schema, examples); the service does not load or cache capabilities.

**Prompt.** A context hook named `action` (`order: 61`) appends the catalog and the protocol rules to the system prompt on every assembly, so chat and tool loops see the same directory. The text tells the model that results only appear in the host's execution record and that its own prose must not restate or guess them.

**Execution.** `accept(record, payload)` writes `action/failed` when the protocol is invalid, the action is unknown, the action may not be started by the model, the action needs user confirmation, the args do not match the schema, or the host's execution throws. Otherwise it commits `action/started` first, then awaits `host.execute(recordId, actionId, args)` and writes `action/result` with `{ action, title, args, receipt?, result? }`. When committing `action/started` fails the action does not run and the error propagates — it must not be recorded as an execution failure in `action/failed`. Both are ordinary record events: replay and resume read them, and they never project into model-visible history.

**Stripping.** `ActionSplitter.push()` returns only the text that can be shown; it holds back a trailing partial `<action>` marker and never emits block contents. `flush()` releases the remainder, and an unclosed block becomes a protocol failure rather than visible text.

**Confirmation boundary.** The service never calls `confirm` and never fabricates a gesture. An action whose `confirmation` is not `none` is refused before execution; the failure text tells the user to confirm it in the extension.

## Further Exploration

- [`@new-harness/capability-runtime`](../../capability/runtime/src/index.ts) — the manifest, the invoke path and arg validation the host wires in (see also [docs/能力系统设计.md](../../../docs/能力系统设计.md)).
- [`@new-harness/loop`](../../agent/loop/README.md) — strips blocks from the reply stream and settles them after `assistant/message`.
- [`@new-harness/record`](../../core/record/README.md) — where `action/result` and `action/failed` live.
- [`@new-harness/host-api`](../../host/api/README.md) — maps the two record events to the `action` / `action-failed` SSE events.

## Model Experience

### What the model sees

A `## 能力动作（action）` section listing every model-startable action with its description, input schema and examples, plus the JSON protocol, the fact that it is not a tool call, and the four boundaries: results live in the execution record, failures do not retry or change actions, confirmation-gated actions are not executed by the agent, and ids outside the catalog fail. With no model-startable actions the section says so and tells the model not to write a block.

### Token effect

About 200–400 characters per request, growing with the number of model-startable actions.

### KV Cache effect

The catalog is stable while the capability set is stable, so the system tail does not churn between turns of the same harness.

## Known Limitations

- **No results back into model history.** `action/result` does not project into the next request; the model sees the visible record only after the turn. Its prose may therefore not know the outcome, which is why the prompt tells it not to restate results.
- **One entry point per driver.** Only the loop strips and settles blocks; a different driver would have to use `ActionSplitter` itself.
- **Host-owned execution.** The service knows nothing about capabilities; without a host-injected `ActionHost` there is no catalog and no execution.
- **No undo UI.** The result carries the receipt and result JSON; undo stays a capability action the user can start.

## Dev Note

Validation lives here rather than only in `invoke()` because the failure must be visible in the conversation and must happen before a pending confirmation is ever created. The arg check itself is not duplicated: the host passes the same `validateActionArgs` function the runtime uses. The loop settles actions after `assistant/message` and before `step/end`, so replay sees the same order the stream had.
