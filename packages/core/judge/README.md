---
description: "Deciding which agent mode takes a message: one forced tool call whose arguments are the verdict, four failure codes, and no repair path."
kind: "package-reference"
---

# @new-harness/judge

English | [中文](README.zh.md)

## Summary

`@new-harness/judge` answers one question: given a user message and the list of agent modes that exist, which mode should take it, and why. It owns no state, writes no record, and changes no session. A judge is one `decide(input, signal?)` call: a `ModeJudge` takes the message, the recent lines, and the full mode list — each mode as its own `id` and its own written description — sends exactly one model request, and returns a `JudgeVerdict` containing the chosen mode id, a one-line human reason, the encoding it came back in, the provider / model that call actually hit, how long it took, and the token usage the provider reported. The encoding is a forced tool call: the model may only answer by calling `decide_mode`, whose `mode` property is narrowed to the ids in the list, so a choice outside the list is rejected by the schema rather than parsed out of prose. There is no JSON extraction, no retry, no second format. Failures are one of four codes — `unavailable`, `timeout`, `unknown-mode`, `bad-shape` — carried by `JudgeError` with a message that is already fit to show a person. What the caller does with a failed verdict is the caller's decision; this package never picks a mode on its own.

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

### Build a judge and ask it once

`sessionModelJudge()` is the built-in judge: it uses whatever model the session currently points at, re-read at each call, so switching models moves the judge with it.

```text
import { sessionModelJudge, JudgeError } from '@new-harness/judge'

const judge = sessionModelJudge({
  llm: harness.ctx.llm,
  route: () => ({ provider: selection.provider, model: selection.model }),
})

try {
  const verdict = await judge.decide({
    message,
    recent: ['上一条消息', '再上一条'],
    modes: modes.map((mode) => ({ id: mode.id, description: mode.description ?? '' })),
  })
  // verdict.mode 一定在 modes 里；verdict.encoding 恒为 'tool'
} catch (error) {
  if (error instanceof JudgeError) {
    // error.code: 'unavailable' | 'timeout' | 'unknown-mode' | 'bad-shape'
    // error.message 已经是可以说给人听的一句真原因
  }
}
```

The caller gives the mode list. A judge never fetches modes itself, so it cannot see a mode the caller did not offer, and it cannot widen its own choice set.

### What the caller owes the verdict

A verdict is advice. `decide()` does not change the session mode, does not switch the harness, does not touch the record. The caller compares `verdict.mode` with the mode currently in force and decides whether to switch. A failed verdict is not a reason to refuse the message: `JudgeError.code` tells the caller what happened so it can keep working in the current mode and say why in one line.

## Understand the implementation

`sessionModelJudge()` fills three fields — id `session-model`, label, and `canJudge: true` — and closes over the LLM registry, the route source, a timeout (8 seconds by default) and an output budget (512 tokens by default).

One `decide()` call does five things:

1. Refuses an empty mode list with `unknown-mode`. A judge with nothing to choose between is not a judge.
2. Composes the request: a system prompt with the task sentence, the mode list rendered as `- <id>：<description>`, one instruction to answer only through the tool, and one sentence asking for a human reason; then a user message with the recent lines and the new message. `toolChoice` names `decide_mode`; the tool is the only tool in the request.
3. Calls the model behind `AbortSignal.timeout(timeoutMs)` combined with the caller's signal — 8 seconds or the caller's cancellation, whichever comes first. When the model declares reasoning efforts, the shallowest declared one is used, because this is a classification, not a deliberation.
4. Reads `toolCalls` and requires a call named `decide_mode`. No such call is `bad-shape` with the finish reason and output tokens in the message. Arguments that are not JSON are `bad-shape`. A `mode` outside the list is `unknown-mode`.
5. Returns `{ mode, reason, encoding: 'tool', ms }`. A missing or blank `reason` becomes one fixed sentence rather than an empty string.

The prompt contains no example answer. An example answer is the “which situation goes to which mode” table written a second time — the mode list already carries that knowledge, in each mode's own words.

## Further Exploration

- [`src/index.ts`](src/index.ts) — the whole package: the mode candidate, the input, the verdict, the four codes, the `ModeJudge` shape, and the built-in judge with its prompt and tool declaration.
- [`../../llm/openai/src/index.ts`](../../llm/openai/src/index.ts) — the adapter that turns `toolChoice` into the wire field. With a single tool it sends `tool_choice: 'required'`, because the named form is rejected outright by some OpenAI-compatible gateways.
- [`../../bundle/base/src/index.ts`](../../bundle/base/src/index.ts) — where the session's model selection is assembled; the judge reads it through `route`, so it always follows the session.
- [`../../../apps/hostd/src/hostd.ts`](../../../apps/hostd/src/hostd.ts) — the only caller today: it builds the list from `loadModes(home)`, skips judging when the user has pinned a mode, and turns a verdict into a switch attempt inside the chat request.

-----

<a id="model-experience"></a>
## Model Experience

The judge sits on the path of every user message, and it is the only place in the product where a model is asked for a structured answer.

### What the model sees

A system message: one sentence of task, the mode list verbatim (`- <id>：<description>`), one sentence saying the tool is the only way to answer, one sentence about writing the reason in plain words. A user message: the recent lines as a bullet list, then `新消息：<message>`. One tool, `decide_mode`, with two required properties — `mode`, a string narrowed to the mode ids; `reason`, a string. No example answer, no rule list, no “if the message is X, choose Y”.

### Token impact

Small and bounded: the mode list grows with the number of modes, not with the conversation. The output budget defaults to 512 because the answer is two short fields, and reasoning models spend part of it thinking. The verdict carries the judge's own `provider` / `model` and the reported usage, so a caller that switches the judge to another model can record which model judged; nothing in this package aggregates or prices it.

### KV Cache impact

None of its own. Each call is independent and shares no prefix state. The system prompt is byte-stable as long as the mode list is, which is what a provider-side prefix cache wants, but this package neither relies on it nor reports it.

<a id="known-limitations"></a>
## Known Limitations

These are properties of the current contract, not a backlog.

- **One encoding only.** The verdict comes from a forced tool call. A model that cannot be forced into a tool call cannot act as a judge; there is no JSON-schema or plain-JSON path, and adding one would mean a second parser for the same answer.
- **A model that ignores the forced tool is `bad-shape`, not retried.** The message names the finish reason and the output token count, which is usually enough to tell “spent the budget thinking” from “refused the shape”.
- **The judge sees text only.** The message and the recent lines. No files, no workspace, no record, no attachments.
- **The recent lines are supplied whole by the caller.** This package does not fetch, trim, or summarise them.
- **One mode list per call.** No filtering by what the current harness can mount; the caller passes what it wants considered.
- **The verdict is not persisted here.** This package returns an object. Where a record event goes, and what it says, is the caller's contract.
- **Time is the only measurement.** `ms` is wall-clock around the model call; no tokens, no cost.
- **The timeout is the whole call.** 8 seconds covers the model request, not queueing inside the caller.
- **Cancellation is not translated.** An abort from the caller's signal surfaces as a provider failure, not as `timeout`; only the package's own timeout produces `timeout`.
- **`reason` is not validated for content.** It is checked for being a non-empty string. Whether it is a useful sentence is not something this package can decide.
- **No fallback judge.** When the configured model cannot judge, the verdict fails; picking another judge is the caller's decision. `route` is a function, so the caller can point it at a dedicated model (hostd reads `llm.json`'s `judge` for this) and change it between calls.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check` — TypeScript plus the export-JSDoc gate; every exported type, function and field in this package carries JSDoc, and public functions document each parameter and the return value.
- `npm test` — this package ships no spec file of its own. The behaviour it owns is exercised through the two callers that matter: the chat endpoint (a verdict, a switch, or a failure line) and the model-picker flow in Studio. Adding a spec would mean scripting a `Pick<LlmRegistry, 'call' | 'resolveModel'>`, which is cheap to do when a regression actually shows up — not before.
- `package.json` exports only `.` → `src/index.ts`; `@new-harness/llm` is the sole peer dependency, and the package imports nothing else.
- This package is deliberately not a service and holds no registry. With exactly one judge there is nothing to register; the extension point is the `ModeJudge` interface, and a second judge is passed in where the first one is passed today.
- The four codes exist so the caller can write a true reason without parsing messages: `unavailable` (the model or the network said no), `timeout` (8 seconds passed), `unknown-mode` (an id outside the list), `bad-shape` (no tool call, or arguments that are not JSON).
- `canJudge` is carried but nothing currently reads it: the built-in judge always sets it true, and there is no list of judges to filter. It stays because the field is part of what a judge is, not because a panel exists.
- The single-tool `tool_choice: 'required'` choice lives in the OpenAI-compatible adapter, not here: the judge asks for “this tool, only this tool”, and the adapter picks the wire form that the widest set of gateways accepts for that meaning.

The trade here is depth for breadth: one forced tool call, four failure codes, and a verdict that is three fields plus a duration, instead of a formatting layer that has to guess what each model meant.

</details>
