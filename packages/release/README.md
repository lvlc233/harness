---
description: "Content-addressed release store and shell candidate supervisor: shell/schema/bundle identity, candidate copies, real health checks, atomic current pointer, schema-gated data snapshots and checksummed rollback."
kind: "package-reference"
---

# @new-harness/release

English | [中文](README.zh.md)

## Summary

`@new-harness/release` owns the identity of the world and the one operation that changes it.

A release is one unit: the whole shell directory, the data schema directory, and the bundled first-party capability directories. Its id is a hash of those bytes — never a version string, a commit, or user settings. `settings.json` sits outside every hash, so changing a setting does not create another release, and rolling a release back does not roll settings back.

`ReleaseStore` copies a candidate directory into a content-addressed staging area, records a health report against the exact content hash, installs content under `releases/<releaseId>/`, and switches the current pointer in a single atomic file replacement. A switch that changes the data schema requires a data snapshot of the outgoing world; `rollback()` replays that snapshot after verifying every file hash, and keeps a snapshot of the data it discards.

`ReleaseSupervisor` runs the shell-candidate state machine on top of the store: open a candidate for a `web` or `tui` shell, let its client report in, keep it (switch the world, then hand back the client ids the medium must close) or discard it (world untouched).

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
import { createFileDataPlane, openReleaseStore, openReleaseSupervisor } from '@new-harness/release'

const data = createFileDataPlane({
  dataRoot: '/home/u/.harness',
  snapshotRoot: '/home/u/.harness/release-snapshots',
  include: ['sessions', 'capability-state'],
})

const store = await openReleaseStore({ root: '/home/u/.harness/releases', data })

// First release: installed by a person or the offline bootstrap, before any agent runs.
await store.bootstrap({ from: '/opt/harness/release-v1', actor: 'host' })

// A candidate: copy + health check + switch by the user.
const staged = await store.stage({ from: '/home/u/.harness/candidates/try-1', actor: 'agent' })
const report = await store.health(staged.stageId, probe)       // structural + real runtime probe
await store.promote({ stageId: staged.stageId, actor: 'user' }) // refused unless the report passed

// Shell candidate: candidate client, preserved previous shell, keep or discard.
const supervisor = await openReleaseSupervisor({ store, probe })
const candidate = await supervisor.openCandidate({ medium: 'web', from, actor: 'agent' })
await supervisor.candidateReady({ candidateId: candidate.id, clientId: 'tab-2' })
const kept = await supervisor.keep({ candidateId: candidate.id, actor: 'user' })
closeOnMedium(kept.closeClients)                               // medium closes the previous shell

// Back to the previous world, with its data when the schema changed.
await supervisor.rollback({ actor: 'user', reason: 'dialog broke' })
```

A candidate directory declares its own layout in `release.json`:

```json
{
  "name": "studio-shell",
  "shell": "shell",
  "schema": "schema",
  "bundle": ["capabilities/notes"],
  "entry": "index.mjs"
}
```

- `shell`, `schema`, `bundle[]` are `/`-separated relative directories; `entry` is relative to `shell/`.
- Anything not declared — `settings.json` at the root in particular — is copied with the candidate but never hashed.
- `probe` is a `HealthProbe` supplied by the host: `(target) => Promise<HealthCheck[]>`, where `target` carries the content id, directory, content hashes and manifest. Throwing is a failure, not a pass.

Store surface: `bootstrap`, `stage`, `health`, `promote`, `rollback`, `current`, `releases`, `stages`, `history`.
Supervisor surface: `attach`, `detach`, `shells`, `openCandidate`, `candidateReady`, `keep`, `discard`, `fail`, `rollback`, `list`.

## Understand the implementation

### Identity

`readReleaseIdentity(directory)` reads `release.json`, hashes each declared directory with `computeContentHash` from `@new-harness/plugin` (path length + path + byte length + bytes, paths sorted, symlinks rejected), then hashes the bundle directory list by declared name. `releaseId = sha256("release:1\n" + stableJson({ shell, schema, bundle }))`, no prefix, so it is safe as a directory name.

`settings.json` is not declared, therefore never hashed. Two candidate directories that differ only in settings produce the same `releaseId`; one changed byte in `shell/`, `schema/` or a bundled directory produces a different one.

### Disk layout

```text
<root>/state.json                  pointer + installed releases + candidates + history (one atomic replace)
<root>/releases/<releaseId>/       installed content, write-once, content-addressed
<root>/candidates/<stageId>/       the copy that was tried, kept as evidence
<root>/shells.json                 shell candidate records (supervisor)
```

`state.json` carries the pointer, its audit entry and the installed set in the same file, so one replacement either publishes the new world with its record or publishes neither. On load, a pointer naming a release that is not in `releases` is `store-corrupt`, and an unparsable or wrong-version file fails at `openReleaseStore`, never as "empty world".

### Health

`health(stageId, probe)` runs two layers and persists the report against the `releaseId`:

1. **Structural** (the store does this itself): `release.json` parses, the shell entry file exists, and recomputing the three content hashes still yields the staged id. A candidate whose bytes changed after staging fails here.
2. **Runtime** (the injected probe): the host starts the candidate shell or client and reports what it measured. A probe that throws is recorded as `failed` with the message in `runtime.reason`; a probe that was not run is `not-run`.

`promote()` requires `structural.ok && runtime.status === 'passed'`; a `not-run` report — which is what `bootstrap()` honestly records, because nothing is running yet — never allows a switch. Before switching, the candidate content hash is recomputed once more, so a report cannot outlive the bytes it described.

### Switch order

`promote()` validates (actor, bootstrapped world, health report, content identity) → installs content under `releases/<releaseId>/` and re-verifies it → snapshots the outgoing data when the schema changes → replaces `state.json` once (pointer + `releases` + history entry). Validation failures write nothing at all: a rejection does not change the world and leaves no record. Failures after validation began (install, snapshot) write one `outcome: 'failed'` history entry with the error code.

### Data snapshots

The schema hash is part of the release identity, so a candidate with a different `schema/` directory is a schema change. Switching one needs a `DataPlane`:

```text
plane.snapshot({ releaseId, schemaHash }) -> { id, files[{ path, hash, bytes }], … }
plane.restore(id)                          -> DataSnapshot   // verifies every hash first
```

`createFileDataPlane` copies the declared `include` paths into `<snapshotRoot>/<id>/files/…` plus a manifest, with `id` derived from the release id, schema hash, include list and per-file hashes. `restore` verifies all files before touching anything, then replaces the declared paths wholesale. Settings are refused at construction (`settings-in-snapshot`) — the user's settings are not release content and do not roll back. A declared path that does not exist is `data-source-missing`, not an empty snapshot.

### Rollback

`rollback({ actor, to? })` targets the release the world was switched from (`to` overrides). It verifies the target content still hashes to the recorded id (`release-content-corrupt` otherwise, and the pointer stays), and when the schema differs it requires the snapshot recorded on the switch that brought the current release in. Restoring happens before the pointer moves: first a snapshot of the data being discarded, then `restore`, then the atomic pointer replacement. If `restore` fails, the pointer stays, and the failed history entry names the snapshot holding the discarded data — recovery is explicit, not silent.

When the schema is the same, data is not touched: the newer data is readable by the older release, and rolling it back would throw away work for nothing.

### Shell candidates

`openCandidate({ medium, from, actor })` stages the content, runs health, records `status: 'opening'` and `preservedReleaseId`. The world pointer does not move while a candidate is open, so the shell the user is in keeps running the current release. `candidateReady()` attaches the candidate client (`'live'`). `keep()` promotes and returns `closeClients`: every attached client except the candidate's. Closing them is the medium's job — closing a browser tab, exiting a candidate process, resetting a terminal. `discard()` and `fail()` settle the candidate and leave the world alone.

Candidate records survive a restart; attached clients do not (a browser tab may be gone). On `openReleaseSupervisor`, any `opening`/`live` candidate is settled as `discarded` with note `host-restart`, and the world is untouched.

### Host and shell candidate boundary

The store owns what a candidate *is* and what a switch *means*: content identity, the candidate copy, the health verdict, the pointer, the data snapshot, the rollback, the history. The shell owns how a candidate *runs*: launching it, its isolated client context, which client ids are still on screen, and the reload after a switch. `keep()` ends with a list of client ids rather than closing them; `rollback()` moves the pointer without reloading anything. A shell that wants the user off the old client has to act on the list.

The media union is `'web' | 'tui'`. `'app'` is rejected (`medium-unsupported`) because there is no app shell implementation in this repository: its process model, permission model and close/reload story are unknown, and inventing them would make the record a guess.

## Further Exploration

- [`@new-harness/plugin`](../../plugin/plugin/README.md) — `computeContentHash`, the directory hash this package reuses for content identity.
- [`@new-harness/atomic-write`](../../util/atomic-write/README.md) — the pointer/state replacement and its Windows retry semantics.

## Model Experience

### What the model sees

Nothing. This package registers no tools and writes nothing into a prompt; it is the host-side owner of releases and shell candidates. An agent can reach it only through host code that calls `stage()` on its behalf.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations

- **Single writer per root.** Writes are serialized inside one `ReleaseStore`; there is no cross-process lock, so two hosts sharing a root can interleave. The host is the world's only writer.
- **No `fsync`.** The pointer replacement is atomic in visibility, not crash-durable; a crash can roll back the rename.
- **The store never launches a shell.** Health is structural plus whatever the injected probe measured; with a probe that merely echoes success, the verdict is only as good as the probe.
- **Candidate trials share the data root.** Content is isolated in `candidates/<stageId>/`; data isolation is the snapshot mechanism used at switch time, not a per-candidate data copy.
- **Directory snapshots only.** `createFileDataPlane` copies regular files under the declared paths, refuses symlinks, and has no git history, dedupe, compression or retention policy; deleting a snapshot directory makes a cross-schema rollback fail explicitly.
- **Schema equality is the only compatibility test.** Two schema hashes that differ by a comment require a snapshot and a restore; there is no notion of additive/compatible schema change.
- **Rollback restores by overwrite.** Files under the declared `include` paths are replaced wholesale; files outside them are not touched and not recorded.
- **A deleted release directory is not repaired.** Rollback and install verify content and fail loudly instead of substituting something else.
- **`shells.json` and `state.json` are separate files.** A crash between a candidate settlement and a pointer switch leaves the older of the two; the store's switch itself is one file.

## Dev Note

The pointer and its audit entry live in one file because two files cannot be replaced together: a crash between them would publish a world whose switch was never recorded, and every later reader would have to guess which side was true. One atomic replacement makes "which world am I in" and "how did I get here" the same fact.

Health is two layers because they fail for different reasons and only one of them can be faked: hash verification is the store's own I/O, and the runtime probe is the only way to learn that a shell starts and renders. Storing the report against the content hash keeps a stale report from authorizing different bytes.

The media union stops at `web`/`tui` because a candidate's close/reload step is the medium's, and there is no app medium to observe.
