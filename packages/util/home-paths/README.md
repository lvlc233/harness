---
description: "Path helpers and home identity for the harness home: HARNESS_HOME resolution, the sessions directory, one session's JSONL file, and the home.json identity file."
kind: "package-reference"
---

# @new-harness/home-paths

English | [中文](README.zh.md)

## Summary

`@new-harness/home-paths` resolves the harness home and the paths under it, and owns the home's identity file. The default home is `.harness` in the current working directory; `HARNESS_HOME` overrides it, and a relative override is resolved against the current directory. Path helpers only compute paths and never create directories or touch files. `ensureHomeIdentity(home)` creates the home directory and writes `<home>/home.json` once; `readHomeIdentity(home)` reads it back.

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
import { ensureHomeIdentity, harnessPaths, readHomeIdentity, resolveHarnessHome, sessionFile } from '@new-harness/home-paths'

const home = resolveHarnessHome()            // <cwd>/.harness or $HARNESS_HOME
const { sessions } = harnessPaths(home)      // <home>/sessions
const file = sessionFile(home, 'session-1')  // <home>/sessions/session-1.jsonl
const identity = await ensureHomeIdentity(home)  // creates <home>/home.json when missing
const same = await readHomeIdentity(home)    // undefined when the file is absent
```

`home.json` holds the home's identity:

```json
{"format":"harness.home/1","homeId":"<uuid>","createdAt":1700000000000}
```

The file is written with a trailing newline and mode `0o644`. `format` must be `harness.home/1`; `homeId` must be a non-empty string; `createdAt` must be a finite number. A file with invalid JSON, an unknown `format`, a missing or empty `homeId`, or a missing or non-finite `createdAt` makes both functions throw an error that names the file path. There is no repair and no fallback value.

## Understand the implementation

`resolveHarnessHome(env, cwd)` reads `HARNESS_HOME`, trims it, and treats an empty value as unset. `harnessPaths(home)` returns a frozen `{ home, sessions }`. `sessionFile(home, id)` appends `${id}.jsonl` under `sessions`. All paths are absolute when the input home is absolute.

`ensureHomeIdentity(home)` runs `mkdir -p`, then writes the identity with `flag: 'wx'` so creation is exclusive. When the file already exists (`EEXIST`) it reads the file back, validates it, and returns the stored identity without rewriting `createdAt`. Two concurrent calls therefore get the same `homeId`. The returned objects are frozen. `readHomeIdentity(home)` returns `undefined` only when the file does not exist; any existing but malformed file throws.

## Further Exploration

- [`@new-harness/session-persistence-jsonl`](../../session/persistence-jsonl/README.md) — the writer/reader that uses these paths.
- [`@new-harness/base`](../../bundle/base/README.md) — `createHarness()` is the only writer of `home.json`.

## Model Experience

### What the model sees

Nothing.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations

- **Missing `home.json` is created.** `ensureHomeIdentity()` writes it on first use, so a home that never went through `createHarness()` has no identity until then.
- **A corrupt `home.json` fails startup.** `createHarness()` validates the file and throws with its path; there is no repair, rename, or fallback identity.
- **Path helpers create nothing.** Only `ensureHomeIdentity()` creates the home directory; `sessions/` is still created by its callers.
- **No id sanitization.** A session id containing path separators is the caller's responsibility.
- **Project-local by default.** There is no global user home; set `HARNESS_HOME` for a shared location.

## Dev Note

The package exists so the CLI, persistence, supervisor, and future tools agree on one layout and one home identity without importing each other.
