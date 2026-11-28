---
description: "One-shot non-interactive harness run: prompt in, final assistant text and session id out; always disposes the harness."
kind: "package-reference"
---

# @new-harness/headless

English | [中文](README.zh.md)

## Summary

`@new-harness/headless` exports `runOnce(prompt, options)`. It mounts the harness, sends one prompt, waits for idle, returns the final assistant text and session id, then disposes. It never reads a terminal, prompts, or loops — it is for scripts and CI.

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
import { runOnce } from '@new-harness/headless'

const { text, sessionId } = await runOnce('summarize this repo', {
  cwd: process.cwd(),
})
```

CLI:

```sh
npm run chat -- run "explain the build" --json
```

## Understand the implementation

`runOnce` validates the prompt, calls `createHarness(options)`, records the starting `record.seq`, sends the prompt, awaits `whenIdle()`, scans events from that seq for the last `assistant/message`, and returns it. The harness is disposed in a `finally`, so a failed turn still persists what was written and releases processes.

## Further Exploration

- [`@new-harness/base`](../../bundle/base/README.md) — the composition.
- [`@new-harness/sdk`](../../sdk/sdk/README.md) — the stateful client for multiple turns.

## Model Experience

### What the model sees

The same system prompt, tools, and session as any other host; no interactive prompts are available.

### Token effect

One turn, then the harness exits.

### KV Cache effect

The session persists for later `--resume` runs.

## Known Limitations and Deferred Work

- **No interaction.** `ask_user` is absent; shell approval defaults to deny.
- **One turn only.** Additional turns need the SDK or another `--resume` run.
- **No streaming output.** The process prints the final text; use `--json` for structure.
- **No timeout.** A hung provider holds the process.
- **No progress display.** CI sees stdout only at the end.

## Dev Note

Headless is the smallest host: it exists to prove the harness can run without a terminal and to give scripts a stable JSON result.
