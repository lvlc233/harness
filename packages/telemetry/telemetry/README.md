---
description: "Opt-in local telemetry: append agent phase/error and record events to <home>/telemetry.jsonl with in-memory counts."
kind: "package-reference"
---

# @new-harness/telemetry

English | [中文](README.zh.md)

## Summary

`@new-harness/telemetry` attaches to a context and appends JSONL records for `agent/phase`, `agent/error`, and `record/append` to `<home>/telemetry.jsonl`. Nothing is uploaded. Counts are kept in memory, writes are serialized, and `flush()` waits for the queue.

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
import { attachTelemetry } from '@new-harness/telemetry'

const telemetry = attachTelemetry(ctx, { home })
// ... run turns
await telemetry.flush()
console.log(telemetry.counts)
await telemetry.close()
```

CLI: `npm run chat -- --telemetry`.

## Understand the implementation

`attachTelemetry` subscribes to three context events. Phase records store the next phase; error records store the message; record records store record id, event type, and seq. Writes go through a promise chain so order matches event order; `flush()` awaits it. `close()` removes listeners and waits for pending writes, after which new events are ignored.

## Further Exploration

- [`@new-harness/base`](../../bundle/base/README.md) — the `telemetry` option.
- [`@new-harness/cli`](../../../apps/cli/README.md) — the `--telemetry` flag.

## Model Experience

### What the model sees

Nothing; telemetry is not in the prompt and exposes no tools.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Append-only JSONL.** No rotation, retention, or size cap.
- **Local only.** No exporter, OTLP, or dashboard.
- **Counts reset with the process.** They are not persisted.
- **No PII filtering.** Error messages may contain data.
- **Record events only.** Deltas and token usage are not included.

## Dev Note

Telemetry is opt-in and local because a coding agent writes enough to disk already. The package is an observer, not a service other packages depend on.
