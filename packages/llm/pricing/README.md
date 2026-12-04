---
description: "Token cost math over recorded usage: reads `<home>/pricing.json`, prices a usage record, aggregates cost per model, and counts models with no price instead of guessing one."
kind: "package-reference"
---

# @new-harness/llm-pricing

English | [中文](README.zh.md)

## Summary

`@new-harness/llm-pricing` turns recorded token usage into money, without shipping a single vendor price and without touching the network. `loadPricing(home)` reads `<home>/pricing.json`; `costOf(usage, price)` prices one usage record as an input/output/cache-read/cache-write breakdown with six-decimal totals; `summarizeCost(samples, pricing)` groups those samples per model and counts every model the table has no price for. `samplesFromEvents(events)` walks a record's committed events and attributes each `assistant/message` or `assistant/attempt` that carries `usage` to the model named by the latest preceding `request/header`, so a caller can go from a session log to a bill in two calls. A missing or broken price table is an empty table: every model is unknown, `costOf` returns `undefined`, and the summary reports `unknownCalls` rather than inventing a number.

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
import { costOf, loadPricing, samplesFromEvents, summarizeCost } from '@new-harness/llm-pricing'

const pricing = loadPricing(home)                       // <home>/pricing.json
const summary = summarizeCost(samplesFromEvents(record.events()), pricing)

summary.currency                                        // 'USD' unless the file says otherwise
summary.total                                           // sum of the priced models
for (const model of summary.models) {
  model.model                                           // model id
  model.input + model.output + model.cacheRead + model.cacheWrite === model.total
}
summary.unknownModels                                   // [{ model, calls }, ...]
summary.unknownCalls                                    // how many calls could not be priced
```

One usage record on its own:

```text
const price = pricing.models['some-model']              // ModelPrice | undefined
const cost = costOf({ inputTokens: 1200, outputTokens: 300 }, price)
// undefined when the model is not in the table
// else { input, output, cacheRead, cacheWrite, total }
```

The file it reads is plain JSON. Prices are per million tokens, and the numbers below are placeholders, not vendor quotes:

```json
{
  "currency": "USD",
  "models": {
    "some-model": {
      "inputPerMTok": 0.5,
      "outputPerMTok": 2,
      "cacheReadPerMTok": 0.05,
      "cacheWritePerMTok": 0.6
    }
  }
}
```

`currency` and the cache prices are optional. `inputPerMTok` and `outputPerMTok` are required.

## Understand the implementation

`loadPricing(home)` reads `<home>/pricing.json` with `node:fs`, once per call. Any read failure (missing file, permissions), any JSON parse failure, and any top-level value that is not a plain object all collapse to `{ currency: 'USD', models: {} }`. A top-level `currency` is kept when it is a non-empty string, otherwise it defaults to `USD`. Every entry under `models` is validated on its own: `inputPerMTok` and `outputPerMTok` must be finite numbers `>= 0`; `cacheReadPerMTok` and `cacheWritePerMTok` may be absent, but when present they must pass the same test. One bad required or optional price drops that whole entry and keeps the rest; unknown extra keys are ignored. The result is frozen.

`costOf(usage, price)` is pure arithmetic. Token counts are first clamped to non-negative finite numbers. Cache fields are interpreted as **subsets of `inputTokens`** (the assumption is stated again under Known Limitations): cache-read and cache-write tokens are taken out of `inputTokens` — `inputTokens - cacheReadTokens - cacheWriteTokens` is priced at `inputPerMTok`, the cached parts at their cache rates, with a missing cache rate falling back to the input rate. Cache counts larger than the input total are clamped into it, in read-then-write order. Output is priced straight at `outputPerMTok`. Each of the four components is rounded to six decimals, and `total` is those rounded components summed and rounded again, so the printed parts always add up to the printed total. No price means no number: `costOf` returns `undefined` and never substitutes a default.

`samplesFromEvents(events)` walks events in `seq` order and keeps the model id from each `request/header`. Every later `assistant/message` or `assistant/attempt` with a `usage` field becomes a `{ model, usage }` sample: a failed or cancelled stream can still have consumed tokens, so it is priced like any other call. A usage-bearing event with no preceding header is skipped: without a model id there is nothing to look up. An attempt without `usage` produces no sample rather than a zero-token call, so it never lands in `unknownCalls`. Ranges hidden by `surface: 'replace'` are still counted, because those tokens were already billed.

`summarizeCost(samples, pricing)` groups samples by model id, sums token counts (using the same clamp as `costOf`) and the four per-call components, then sorts models and unknown models by id for stable output. Models with a price land in `models`; models without one go to `unknownModels` with a call count, and `total` covers only the priced models. `currency` is copied from the table; the math never converts currencies.

## Further Exploration

- [`@new-harness/record`](../../core/record/README.md) — the event log whose `assistant/message.usage`, `assistant/attempt.usage` and `request/header.model` feed `samplesFromEvents()`.
- [`@new-harness/loop`](../../agent/loop/README.md) — the loop that writes those events, one `assistant/message` or `assistant/attempt` per model stream.
- [`@new-harness/home-paths`](../../util/home-paths/README.md) — resolves the `<home>` passed to `loadPricing()`.
- [`@new-harness/llm`](../../core/llm/README.md) — `LlmUsage`, the shape usage takes before it reaches the record.

## Model Experience

### What the model sees

Nothing. The package is arithmetic over the log after the fact; it never builds a request or writes an event.

### Token effect

None. It only prices tokens someone else already spent.

### KV Cache effect

None on requests. Cache fields only change how already-recorded input tokens are billed.

## Known Limitations and Deferred Work

- **Cache fields are a subset of `inputTokens`.** Nothing in the repository writes cache token fields today — record's `TokenUsage` and provider `LlmUsage` both expose only `inputTokens`/`outputTokens` — so the cache branch is dormant for current logs. An adapter that starts surfacing provider cache details must report them as subsets of `inputTokens`; the Anthropic protocol, where `input_tokens` excludes cache reads and writes, needs the excluded tokens added into `inputTokens` before they are reported here.
- **Currency is a label.** All amounts are in the table's `currency`; there is no FX conversion and no per-currency table.
- **No prices ship with the package.** An empty or missing file makes every model unknown; cost is reported as `undefined`/`unknownCalls`, never estimated.
- **The model id is the only key.** Two providers serving the same model id share one price entry; there is no provider-scoped override.
- **Six decimals per component.** Totals are sums of already-rounded components, so they can differ from rounding a full-precision sum by up to one unit in the sixth decimal per component.
- **Usage with no header is dropped.** If an `assistant/message` or `assistant/attempt` carries usage but no `request/header` precedes it, `samplesFromEvents()` cannot attribute it and skips it.
- **No caching or watching.** `loadPricing()` rereads the file on every call; the caller decides when to reload.
- **A bad optional cache price drops the entry.** The package does not keep the base prices and silently ignore the broken cache rate.

## Dev Note

Cost is arithmetic over data that already exists, so it lives in a library package rather than a service or a provider: no `ctx` registration, no I/O beyond reading one JSON file, and tests pin the parse rules, the six-decimal math, the per-model aggregation, and the unknown-model accounting. The CLI `usage` command is wired on top of these three functions by the caller.
