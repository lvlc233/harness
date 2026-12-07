---
description: "Local heuristic token estimate and context pressure over a request or a replayed record log: text/file/tool/image subtotals, unknown images counted instead of guessed, and pressure against a context window the caller supplies or the log records."
kind: "package-reference"
---

# @new-harness/llm-token-meter

English | [中文](README.zh.md)

## Summary

`@new-harness/llm-token-meter` estimates how many input tokens a request already carries and how close that is to a context window, without a tokenizer, without the network, and without a single vendor number. `estimateTextTokens(text)` is the base character heuristic; `estimateContentTokens(content)` classifies a message body into text, the deterministic file placeholder and image count; `estimateToolSchemaTokens(tools)` prices the serialized tool declarations; `estimateRequestTokens(request, options?)` adds those three up and records images as `unknownImages` unless the caller passes the total estimated image tokens as `imageTokens`. `contextPressure(estimate, contextWindow?)` turns an estimate into a ratio and a remaining budget — and omits both when there is no credible window instead of inventing a denominator. `measureContext(events)` replays a record log: it reads the optional estimate fields a writer puts on `request/header` and returns the pressure of every step plus the latest and peak steps. Every number is a documented local heuristic; anything that cannot be estimated is reported as unknown, never as zero.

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
import {
  contextPressure,
  estimateContentTokens,
  estimateMessagesTokens,
  estimateRequestTokens,
  estimateTextTokens,
  estimateToolSchemaTokens,
  measureContext,
} from '@new-harness/llm-token-meter'

estimateTextTokens('abcd')            // 1
estimateTextTokens('abcde')           // 2
estimateTextTokens('中文')             // 2

estimateContentTokens('abcd')
// { tokens: 1, images: 0, files: 0, unknownImages: 0 }
estimateContentTokens([
  { type: 'text', text: 'abcd' },
  { type: 'file', attachment: fileRef },     // priced as `[file <name|id>]`
  { type: 'image', attachment: imageRef },   // counted, not priced
])
// { tokens: 1 + 4, images: 1, files: 1, unknownImages: 1 }

estimateToolSchemaTokens(request.tools)      // 0 when there are no tools
estimateMessagesTokens(request.messages)
// history messages only: bodies + assistant toolCalls names and arguments; no tool declarations
estimateRequestTokens(request)
// { text, files, tools, images: 0, total, unknownImages: <image count> }
estimateRequestTokens(request, { imageTokens: 85 })
// { text, files, tools, images: 85, total, unknownImages: 0 }
// 85 is the total for every image in the request, not a per-image number

const pressure = contextPressure(estimateRequestTokens(request), 128_000)
// { estimate: { total, breakdown }, contextWindow: 128000,
//   ratio: total / 128000, remaining: 128000 - total, partial: false }
contextPressure(estimateRequestTokens(request))
// { estimate: { total, breakdown }, partial }  — no ratio, no remaining
```

Replaying a session log instead of a live request:

```text
const session = measureContext(record.events())
// { steps: [{ step, pressure }, ...], latest, peak }
session.steps[0]?.step                       // the step recorded on request/header
session.latest?.estimate.total               // last readable step
session.peak?.estimate.total                 // largest total, earliest step on a tie
```

`estimate.breakdown` is the four-way `TokenEstimate` when it is known; a log that only recorded a total gives `{ total }` with `breakdown` absent.

## Understand the implementation

`estimateTextTokens(text)` walks the string by Unicode code point and splits it in two: code points below 128 are ASCII and cost one token per `TEXT_CHARS_PER_TOKEN` (4) characters, rounded up; every other code point costs one token. The two counts are added. An empty string is zero. Rounding happens once per call, so `abcd` is 1 and `abcde` is 2. The constant is exported so callers can quote the rule rather than the number.

`estimateContentTokens(content)` accepts a shared or resolved message body. A string is all text. In a block array, `text` blocks add text tokens, `file` blocks add the tokens of `filePlaceholderText(block)` — the same `[file <name|id>]` text the adapters send — and `image` blocks add nothing: they only raise the image count. `tokens` is text plus file placeholders; `files` is the file-block count; `images` and `unknownImages` are both the image-block count, because a content-level estimate carries no image rate. Nesting is not inspected: a file placeholder is priced as the text it becomes.

`estimateToolSchemaTokens(tools)` serializes each declaration as `JSON.stringify({ name, description, parameters })` — that field order, those three fields only — runs it through `estimateTextTokens`, and sums the results. `undefined` and `[]` are both zero, so "no tools" never needs a special case.

`estimateMessagesTokens(messages)` adds each message body's text and file-placeholder tokens; for an assistant message it also adds every `toolCalls` entry's `name` and `arguments` text to `text` — `callId` is not priced because it never reaches wire content. Images only raise `unknownImages`, and `tools`/`images` stay 0: a history has no tool declarations and no image rate.

`estimateRequestTokens(request, options)` runs `estimateMessagesTokens()` over `request.messages` and adds the tool total, so both paths report the same `text` for the same messages. In `TokenEstimate` all four named fields are token counts — `files` is the token cost of file placeholders, unlike `ContentEstimate.files`, which is a block count — and only `unknownImages` counts images. Images are counted across all messages, but the count is only a statistic: with a finite, non-negative `options.imageTokens`, `images` is that total as given, never multiplied by the count, and `unknownImages` is 0; otherwise `images` is 0, `unknownImages` is the count, and `total = text + files + tools + images` therefore excludes them. The option is the summed estimate for every image in the request, not a per-image rate. A negative, `NaN` or infinite `imageTokens` is treated as not given.

`contextPressure(estimate, contextWindow?)` wraps the estimate as `{ total, breakdown: estimate }` and, when `contextWindow` is a finite number greater than 0, adds `contextWindow`, `ratio = total / contextWindow` and `remaining = contextWindow - total`. `remaining` goes negative once the request is over the window; it is not clamped. Without a credible window those three fields are absent, and the caller sees `{ estimate, partial }` with no invented denominator. `partial` is `estimate.unknownImages > 0`: the recorded total is short by the images that were not priced.

`measureContext(events)` scans the events in order and looks only at `request/header`. From each header it reads three optional fields a writer may add — `estimate` (the six-number breakdown), `estimatedInputTokens` (a total without a breakdown) and `contextWindow` — validating each number as finite and `>= 0`. `step` must also be a finite non-negative number. A breakdown wins when it validates; otherwise a valid `estimatedInputTokens` is used as `{ total }`, with no zero-filled component split. A field that fails validation is dropped, not the whole header: a header with a valid total still produces a step even when its breakdown or window is unusable, and a header with no usable total produces no step at all. Nothing throws. `steps` follows event order, `latest` is the last produced step, and `peak` is the step with the largest `estimate.total`, keeping the earlier step on a tie. With no readable header the result is `{ steps: [] }` and neither `latest` nor `peak` is present.

The record event map declares only the routing fields of `request/header`; the estimate fields are read structurally as optional data, so a log without them simply yields no steps.

## Further Exploration

- [`@new-harness/llm`](../../core/llm/README.md) — `ResolvedChatRequest`, `LlmContent`, `ToolSchema` and `filePlaceholderText()`, which this package prices file blocks with.
- [`@new-harness/record`](../../core/record/README.md) — the event log `measureContext()` replays; its `request/header` carries the step number and the optional estimate fields.
- [`@new-harness/attachment`](../../attachment/attachment/README.md) — `estimateImageTokensFor()` produces a per-image number from an attachment reference's pixel size, which the caller sums into the total the `imageTokens` option expects.
- [`@new-harness/loop`](../../agent/loop/README.md) — the loop that writes one `request/header` per step and is the sender of the requests this package measures.

## Model Experience

### What the model sees

Nothing. The package is arithmetic over text, content blocks and the log; it never builds or alters a request.

### Token effect

None on what is sent. The estimates live next to the request, not inside it, and a caller that finds them too high must act on its own.

### KV Cache effect

None. The package counts input tokens; it has no view of which of them a provider served from cache.

## Known Limitations

- **No tokenizer.** ASCII is 4 characters per token and every non-ASCII code point is 1 token. CJK prose, code and JSON can be token-dense enough that this underestimates badly; the numbers are for local budgeting, not for billing.
- **Images are never priced.** Their token count depends on the provider and the pixels; when the caller passes no `imageTokens`, images are counted in `unknownImages` and left out of `total`. The attachment reference's `width`/`height` are not read here.
- **`imageTokens` is trusted as a request-wide total.** The package cannot tell whether the number covered every image in the request or was a per-image rate; a per-image number passed as the total silently undercounts.
- **Tool calls are priced as text.** `toolCalls` contribute only the `name` and `arguments` text; `callId`, the wire `type` field and JSON structure overhead are not counted.
- **Tool declarations are priced by three fields.** `name`, `description` and `parameters` are serialized in that order; anything else on the schema is ignored, and the JSON separators are part of the count.
- **No context window lookup.** The window is whatever the caller passes or the log records. There is no model catalog here, and without a window there is no ratio or remaining budget.
- **A total-only log record has no split.** `measureContext()` reports `{ total }` for a header that recorded only `estimatedInputTokens`; it does not spread the total over text/files/tools/images.
- **Bad numbers are dropped per field.** A negative, non-finite or non-numeric field is ignored; the header still produces a step if another field supplies a total. The package reports what the log can support and never throws on a dirty event.
- **A breakdown is all-or-nothing.** If any of the six numbers in a recorded `estimate` fails validation the whole breakdown is ignored, and the total falls back to `estimatedInputTokens` when that is valid.
- **The window must be positive.** `0`, negative, `NaN` and infinite windows are treated as "no window" rather than as a full or empty window.
- **No caching.** Every function recomputes from its input; there is no incremental state across calls.

## Dev Note

Token and pressure estimation is arithmetic over data that already exists, so it is a plain library package: no `ctx` registration, no file or network I/O, and no knowledge of providers. The tests pin the character heuristic, the block classification, the tool serialization, the request accumulation, the pressure math and the replay validation rules; UI and CLI surfaces compose these functions instead of re-deriving them.
