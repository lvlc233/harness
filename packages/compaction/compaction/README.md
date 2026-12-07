---
description: "Generative history compaction for the record log: token-budget trigger, tool-result pruning, checkpoint summaries, and an idle-only manual entry."
kind: "package-reference"
---

# @new-harness/compaction

English | [中文](README.zh.md)

## Summary

`@new-harness/compaction` provides the `ctx.compaction` service. It watches history pressure against a configured token budget or the model's declared context window, prunes oversized tool results, replaces the old span with one checkpoint message produced by a summary model, and records every step as `compaction/prune`, `compaction/checkpoint`, or `compaction/failed` events. Model-visible history is folded from the record log, so request assembly and replay read the same replacement spans. The manual entry (`compactNow`) runs only while the record has no open turn.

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

Mount the service with the deployment config and two rendering dependencies supplied by the assembly layer:

```ts
import { Compaction } from '@new-harness/compaction'
import { deriveMessageEntries } from '@new-harness/record'
import { toLlmMessage } from '@new-harness/loop'

const compaction = new Compaction(ctx, {
  historyBudgetTokens: 32_000,
  thresholdRatio: 0.8,
  headroomTokens: 8_192,
  retainRatio: 0.16,
  pruneTokens: 2_048,
  summary: { maxTokens: 2_048 },
}, {
  deriveEntries: deriveMessageEntries,
  renderMessage: toLlmMessage,
})
```

`deriveEntries` is the record fold (`deriveMessageEntries`); `renderMessage` is loop's record-message-to-`LlmMessage` renderer. The package never keeps a second fold or projection.

Automatic calls come from the loop side:

```ts
const outcome = await ctx.compaction.compact(record, {
  trigger: 'pressure',            // 'pressure' | 'overflow'
  route: currentRoute,
  controls: stepControls,
  signal,
})
```

Manual compaction is idle-only:

```ts
const outcome = await ctx.compaction.compactNow(record, { route: currentRoute, signal })
// { outcome: 'busy', reason: 'turn-open' | 'compacting' | 'changed' }
// { outcome: 'nothing', reason, pruned? }
// { outcome: 'applied', checkpointSeq, pruned, historyBeforeTokens, historyAfterTokens }
```

The pressure threshold only gates automatic `pressure` calls. Manual compaction compacts whenever a compactable span exists; with no such span it returns `nothing` with `reason: 'nothing-to-compact'`. A span whose price is below the checkpoint frame cannot produce a smaller message and fails `SUMMARY_NOT_SMALLER`.

### Configuration

| Key | Meaning | Default |
|---|---|---|
| `contextWindow` | Deployment-declared model window; adapter declaration wins | — |
| `historyBudgetTokens` | Policy budget, not a model window | profile row gives `32000` |
| `thresholdRatio` | Trigger at `window × ratio` | `0.8` |
| `headroomTokens` | Output and safety reserve | `8192` |
| `retainTokens` / `retainRatio` | Original text kept after compaction; mutually exclusive | `0.16` |
| `pruneTokens` / `pruneHeadRatio` | Tool-result prune threshold (`0` disables) and head share | `2048`, `0.75` |
| `summary.provider` / `summary.model` | Summary route; both or neither | current route |
| `summary.maxTokens` / `summary.contextWindow` | Summary output cap and route window declaration | `2048` |
| `auto` | `false` disables pressure and overflow triggers, keeps the manual entry | `true` |
| `modelPolicies` | Exact `{provider, model}` overrides | `[]` |

Mount-time validation rejects unknown keys, wrong types, `retainTokens` together with `retainRatio`, ratios out of range, `pruneTokens` in `(0, markerPrice+1]`, duplicate `modelPolicies`, and a half-configured summary route. Numeric self-consistency that needs the output limit is checked on the first resolution: `W − O − H > 0`, `0 < retain < threshold`. `COMPACTION_CONFIG_SCHEMA` is the same validation as a JSON Schema for the host row and the profile catalog; `DEFAULT_HISTORY_BUDGET_TOKENS` is the `32000` default the profile row uses.

### Error paths

`CompactionError.code` is stable:

- `CAPACITY_TOO_SMALL` — window, output reserve, and headroom cannot produce a positive threshold above the stable overhead; a configuration error.
- `NO_CAPACITY` — neither a window nor a budget exists, and the summary route has no send window either. Automatic triggers record `compaction/failed` and continue; the manual entry throws.
- `SUMMARY_INPUT_OVER_BUDGET` — the span cannot fit the summary send budget even at the earliest safe boundary.
- `SUMMARY_TOOLS_UNKNOWN` — the span contains tool calls but no `request/snapshot` declares tools.
- `SUMMARY_EMPTY`, `SUMMARY_NOT_SMALLER`, `SUMMARY_FAILED`, `CANCELLED` — the summary call or its result was unusable.
- `PRUNE_WRITE_FAILED` — appending a prune replacement failed; the compression aborts and keeps already-written prunes.
- `FLUSH_FAILED` — the checkpoint was appended but `ctx.sessionPersistence.flush()` threw. The caller must not treat the compaction as persisted.

## Understand the implementation

1. **Capacity** — `resolveCapacity()` resolves `W` (adapter window, config only fills the gap) and `B` (budget). The earlier source binds the threshold; `retainBase` follows the binding source. `retain = min(retainTokens ?? floor(retainBase × retainRatio), threshold − stableOverhead − 1)`. `stableOverhead` is system plus tool schemas from the latest content snapshot, so transient injections never turn into a configuration error.
2. **Runtime gate** — per step, `currentOverhead` (header estimate minus the history before that header, including injected text and images) at or above the threshold skips active compaction for that step without writing events.
3. **Prune** — after a trigger, every visible tool result priced above `pruneTokens` becomes head + marker + tail. The replacement is verified to be at most `pruneTokens` and strictly shorter; otherwise it is not written. Pruning covers the retained tail and the current turn.
4. **Selection** — a forward open-set scan marks safe boundaries: every tool call in the span has a result and the next message is not a tool message. The keeper start is the largest index whose tail still costs at least `retain`. The span always starts at `0`, so a new checkpoint absorbs the previous one.
5. **Summary** — the span plus the fixed eight-section instruction goes to `ctx.llm.call()`. Images in the span become `[image <id>]` text placeholders; the summary never sees image bytes. The send budget is the summary window minus output cap, instruction price, and tool schema price. When the summary route has no declared window and is not the current route, `historyBudgetTokens` is used as a policy input budget, not as a window.
6. **Shrink check** — the written checkpoint message (frame + summary) must price strictly below the span; otherwise `SUMMARY_NOT_SMALLER`.
7. **Write** — one `compaction/checkpoint` event with `replace.startSeq = 0`. The event records the actual provider/model of the last summary attempt (fallback included) and its usage. Manual compaction re-reads the log after the summary call and only appends when no turn opened, no new message invalidated the tail, the previous checkpoint is unchanged, and `endSeq` is still safe; there is no `await` between that check and `append`. After a summary failure in a turn, pressure triggers are skipped for the rest of that turn (`nothing` with `reason: 'suppressed'`); the next turn retries normally.

`inject()` text never enters the record, so compaction cannot hide it. `steer` becomes a normal `user/message` and is compactable history. Images in the hidden span keep their attachment references in the log and in derived history; only the summary request replaces them with placeholders.

## Further Exploration

- [`@new-harness/record`](../../core/record/README.md) — `deriveMessageEntries`, replacement spans, and the replacement event whitelist.
- [`@new-harness/loop`](../../agent/loop/README.md) — `toLlmMessage`, step events, and the request snapshot that carries system and tools.
- [`@new-harness/llm-token-meter`](../../llm/token-meter/README.md) — `estimateMessagesTokens`, `estimateTextTokens`, and tool schema pricing.
- [`@new-harness/session-persistence`](../../session/persistence/README.md) — the `flush()` durability barrier used by the manual entry.

## Model Experience

### What the model sees

After compaction the early span is one `user` message framed `[上下文检查点] … <checkpoint>…</checkpoint>`. The instruction requires eight fixed Markdown sections (goal and constraints, confirmed decisions, code and files, errors and fixes, still-valid tool facts, unfinished work, current position, next step), preserves exact paths, commands, error strings, and identifiers, and merges an earlier `<checkpoint>` block instead of copying it. It also requires the last user request, when unfinished, to appear under unfinished work and next step with its key constraints quoted verbatim under goal and constraints. The recent tail stays verbatim, including the current turn's later messages.

### Token effect

The release is reported as text tokens: `historyBeforeTokens` for the span and `historyAfterTokens` for the checkpoint message. Images count as zero history tokens; their references remain in history but their bytes are not in the summary. The pressure estimate is the local character-level heuristic, not provider billing.

### KV Cache effect

A checkpoint rewrites the prefix at the span start, so the cached prefix is invalidated from that point. Pruning a tool result invalidates the cache from that message onward. Keeping the tail verbatim limits the damage to the rewritten prefix.

## Known Limitations

- **Summary usage is not priced.** `compaction/checkpoint.usage` records what the provider returned, but the usage page only counts `assistant/attempt` calls; summary calls do not appear there.
- **Images are not readable to the summary.** Placeholders preserve identity, not content. A span with only images and almost no text may fail `SUMMARY_NOT_SMALLER` because the checkpoint message cannot undercut a near-zero text price.
- **A very short manual span cannot shrink.** Manual compaction does not use the pressure threshold, but the checkpoint message still has to be cheaper than the span; a span below the frame price fails `SUMMARY_NOT_SMALLER` instead of writing a larger checkpoint.
- **Image tokens are outside history prices.** Image-heavy sessions estimate pressure lower; `headroomTokens` absorbs the gap.
- **Old headers are not re-estimated.** Headers written before `estimateMessagesTokens` counted `toolCalls.arguments` stay on the old scale, so pressure starts low until the first new header. Upgrading means a new session; there is no migration.
- **No capacity is a stable failure.** A deployment that configures neither a window, nor a budget, nor a summary window gets `NO_CAPACITY` on manual/overflow compaction instead of a silent fallback.
- **Small windows need an explicit `contextWindow`.** With only the default 32000 budget, a window below roughly 40k can trigger too late; such deployments must declare `contextWindow` or accept stable failure instead of recovery.
- **Flush failure leaves an in-memory checkpoint.** The append already happened, so the same process sees the checkpoint in `deriveMessages()`; it is not durable and is not reported as applied.
- **A single oversized non-tool tail message is not compacted.** If the last message alone exceeds the window and no boundary exists after it, compression cannot reduce pressure; overflow recovery then ends with the stable context-window text from the loop.
- **Session format gate lives outside this package.** Reading old session files fails in `@new-harness/session-persistence-jsonl`'s version check; this package does not migrate or ignore them.

## Dev Note

The algorithm lives in pure functions (`config`, `capacity`, `selection`, `prune`, `summary`) so every rule is testable without a model. The service only orchestrates order, events, and durability. The two injected dependencies exist because request assembly and replay must share one fold and one renderer: keeping a second copy here would let the request view and the event view drift. `compaction/prune` and `compaction/checkpoint` are the only replacement event types; `compaction/failed` carries no `replace`, and the record layer enforces that whitelist.
