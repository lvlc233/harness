---
description: "Path helpers for the harness home and session logs: HARNESS_HOME resolution, sessions directory, and one session's JSONL file."
kind: "package-reference"
---

# @new-harness/home-paths

English | [中文](README.zh.md)

## Summary

`@new-harness/home-paths` resolves the harness home and the paths under it. The default home is `.harness` in the current working directory; `HARNESS_HOME` overrides it, and a relative override is resolved against the current directory. The package only computes paths: it never creates directories or touches files.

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
import { harnessPaths, resolveHarnessHome, sessionFile } from '@new-harness/home-paths'

const home = resolveHarnessHome()            // <cwd>/.harness or $HARNESS_HOME
const { sessions } = harnessPaths(home)      // <home>/sessions
const file = sessionFile(home, 'session-1')  // <home>/sessions/session-1.jsonl
```

## Understand the implementation

`resolveHarnessHome(env, cwd)` reads `HARNESS_HOME`, trims it, and treats an empty value as unset. `harnessPaths(home)` returns a frozen `{ home, sessions }`. `sessionFile(home, id)` appends `${id}.jsonl` under `sessions`. All paths are absolute when the input home is absolute.

## Further Exploration

- [`@new-harness/session-persistence-jsonl`](../../session/persistence-jsonl/README.md) — the writer/reader that uses these paths.

## Model Experience

### What the model sees

Nothing.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **No directory creation.** Callers create `sessions/` themselves.
- **No id sanitization.** A session id containing path separators is the caller's responsibility.
- **Project-local by default.** There is no global user home; set `HARNESS_HOME` for a shared location.

## Dev Note

The package exists so the CLI, persistence, and future tools agree on one layout without importing each other.
