---
description: "Workspace snapshots: content-addressed file snapshots under <home>/workspace-snapshots with list/diff tools and approval-gated restore (new files kept unless deleteExtra)."
kind: "package-reference"
---

# @new-harness/workspace-snapshot

English | [中文](README.zh.md)

## Summary

`@new-harness/workspace-snapshot` snapshots the regular files of a workspace into `<home>/workspace-snapshots/<id>/`: a `manifest.json` (relative path, sha256, size, permissions) plus content-addressed `blobs/`. It registers `ctx.workspaceSnapshots` and mounts four tools — `workspace_snapshot_create`, `workspace_snapshot_list`, `workspace_snapshot_diff`, `workspace_snapshot_restore`. Everything lives on disk, so a snapshot created by one process stays readable after a restart. Restore is destructive and always goes through `ctx.approval`: with no approval channel, or with a denial, nothing is written. Snapshots never follow symlinks, never store git history, and never replay tool side effects — restoring is an explicit call.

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
import { mountWorkspaceSnapshotTools } from '@new-harness/workspace-snapshot'

const dispose = mountWorkspaceSnapshotTools(ctx, { home, cwd })   // ctx.tools must be mounted
dispose()
```

Options:

| option | meaning |
|---|---|
| `home` | harness home; snapshots live in `<home>/workspace-snapshots/<id>/` |
| `cwd` | workspace root; snapshots, diff and restore are bounded by it |
| `excludes` | extra directory names skipped at any depth; defaults already include `.git`, `node_modules`, `.harness` |
| `maxFileBytes` | per-file limit in bytes (default 4 MiB); larger files are skipped and recorded as `too-large` |
| `maxTotalBytes` | total snapshot limit in bytes (default 256 MiB); exceeding it aborts `create` and removes the half-written snapshot |
| `approval` | optional explicit approval service; when omitted, restore reads `ctx.approval` at call time and fails closed if it is missing |

Tools (paths in results are POSIX paths relative to the workspace root):

| tool | parameters | result |
|---|---|---|
| `workspace_snapshot_create` | optional `label` | one line: `snapshot <id>  <ISO time>  files=N bytes=M skipped=K  label="…"` |
| `workspace_snapshot_list` | none | one line per snapshot, newest first; `(no snapshots)` when empty |
| `workspace_snapshot_diff` | `id` | header `snapshot <id>  added=N modified=M deleted=D`, then `+ path` (added), `~ path` (modified), `- path` (deleted); `(no changes)` when clean |
| `workspace_snapshot_restore` | `id`, optional `deleteExtra` | header `restore <id>  changed=N restored=N unchanged=N kept=N deleted=N`, then `changed:`, `restored:`, `kept:`, `deleted:` and `warning:` lines |

Service `ctx.workspaceSnapshots` exposes the same operations as typed methods: `create(label?)`, `list()`, `read(id)`, `diff(id)`, `restore(id, { deleteExtra? })`, plus `storeDir` and `root` getters.

Storage layout:

```text
<home>/workspace-snapshots/<id>/
  manifest.json      # schemaVersion, id, label?, createdAt, root, excludes, limits, files[], skipped[], stats
  blobs/<sha256>     # file content, content-addressed
```

## Understand the implementation

**Create.** `create()` walks the workspace in sorted order, skipping by directory name at any depth (the configured excludes), the snapshot store directory itself when it is inside the workspace, symlinks (never followed), and non-regular entries. Files above `maxFileBytes` are skipped and recorded in `skipped` with `too-large`; symlinks are recorded with `symlink`. Each remaining file is read once, hashed with sha256, and written to `blobs/<sha256>` (identical content inside one snapshot shares one blob). The running total is checked against `maxTotalBytes`; overflow aborts the create and removes the whole snapshot directory, so an incomplete snapshot is never listed. The manifest is written last via a temp file + rename: a directory without a valid `manifest.json` is not a snapshot.

**List.** `list()` reads every subdirectory's manifest and returns summaries newest first. Directories without a valid manifest (half-written creates) are skipped; reading such an id through `read`/`diff`/`restore` reports the concrete file error.

**Diff.** `diff()` re-reads and re-hashes the current workspace with the same walk rules and compares by sha256, so it does not trust mtimes. `added` = present now, absent in the snapshot; `modified` = same path, different content; `deleted` = in the snapshot, gone now. Files skipped by the walk (symlinks, too large) are reported in `skipped` and are not counted as added.

**Restore.** The order is fixed: read manifest → verify the snapshot's recorded `root` matches the current workspace (Windows paths compare case-insensitively) → ask approval → diff → conflict scan → write files → handle extra files. Approval is requested as a command-like `ApprovalRequest` (`kind: 'command'`, `command: 'workspace-snapshot restore <id>'` or `… --delete-extra`, `cwd` is the workspace root, `tool: 'workspace_snapshot_restore'`) because the approval seam currently has only the `command` kind; without an approval provider the restore fails closed, and a denial aborts before the first write.

Restore overwrites **every** file recorded in the manifest through a temp file + rename (content and permissions are guaranteed; unchanged files are rewritten too, so mtimes move). A manifest path that is currently a directory is a conflict: the whole restore aborts before writing anything. After the file writes, `deleteExtra: true` removes the files that were added after the snapshot; a failed unlink becomes a `warning` and is left out of `deleted`. With `deleteExtra: false` (default) those files are listed in `kept` and left untouched. Directories are never removed. The result lists `changed` (overwritten, content differed), `restored` (missing in the workspace, recreated), `unchanged` (count), `kept`, `deleted` and non-fatal `warnings` (for example a platform that refuses `chmod`).

**Root identity and ids.** The manifest stores the absolute workspace root; `diff`/`restore` refuse a snapshot created for another root instead of writing files into the wrong tree. Snapshot ids supplied by the model are validated (`[A-Za-z0-9][A-Za-z0-9._-]*`, no `..`) before touching the store, so `../` cannot escape it.

**Why `node:fs` instead of `ctx.fs`.** The snapshot layer needs `lstat` permission bits, atomic `rename`, `unlink`, recursive directory walking, and chmod — more than the fs seam's read/write/list/stat. v1 therefore operates on the real local filesystem; provider-backed (remote or in-memory) workspaces are out of scope.

## Further Exploration

- [`@new-harness/approval`](../../approval/approval/README.md) — the approval seam restore goes through.
- [`@new-harness/tools`](../../core/tools/README.md) — `ctx.tools.declare`, the registry these tools mount into.
- [`@new-harness/fs`](../../fs/fs/README.md) — the file-system seam this v1 deliberately does not use (see Understand).

## Model Experience

### What the model sees

Four tools. Create returns the new snapshot id and counts; list returns one line per snapshot; diff returns counts plus `+`/`~`/`-` paths; restore returns counts and the exact paths it changed, restored, kept or deleted. Snapshot content never enters the model output — only paths and hashes stay on disk. A denied or unavailable approval surfaces as a tool error naming the reason, so the model can stop instead of assuming a rollback happened.

### Token effect

List/diff/restore outputs are one line per snapshot or per path, bounded by the change set; file contents are not echoed.

### KV Cache effect

None; nothing is sent to a model provider.

## Known Limitations and Deferred Work

- **No git history.** Snapshots are plain file copies; branches, commits, reflogs and ignored-file semantics do not exist here.
- **Only regular files are recorded.** Symlinks are skipped in both directions (never followed, never restored) and listed in `skipped`; empty directories are not recorded or recreated; `deleteExtra` deletes files only, so extra directories remain.
- **No metadata beyond path/size/permissions.** Hardlinks, ownership, timestamps, extended attributes and ACLs are not stored; restore rewrites every recorded file and bumps mtimes.
- **Per-snapshot blobs, no dedup across snapshots and no GC.** Identical content is deduped only inside one snapshot; every snapshot keeps its own blobs, and removing snapshots is a manual `rm -rf` of their directories.
- **Full re-read on create/diff.** Every covered file is read and hashed on each create and diff; there is no incremental index or mtime shortcut, so very large workspaces are slow.
- **Size limits are policy, not partial snapshots.** A file over `maxFileBytes` is omitted (recorded); a run over `maxTotalBytes` fails and removes the partial snapshot rather than storing a subset.
- **Growth past the per-file limit falls out of coverage.** A file that was under `maxFileBytes` at create time but has since grown past it is skipped by the current walk, so diff reports it as deleted (restore still rewrites it from the snapshot); a new file above the limit added after the snapshot is not reported as added. The limit is the snapshot's coverage boundary, not a change detector.
- **Restore only touches files.** It does not stop running tools or watch the workspace; anything that writes after the restore is not rolled back. No record/job event is emitted in v1.
- **Approval is modeled as a command.** The approval seam has only `kind: 'command'`, so restore sends a command-like request with the action in `command` and `tool: 'workspace_snapshot_restore'`; a dedicated workspace-action kind would be a seam change.
- **Windows permissions are approximate.** `chmod` only maps the write bit there; the recorded `permissions` are restored best-effort and failures become warnings instead of aborting a partially applied restore.
- **One mount per context.** Mounting twice would register the service twice.
- **A custom home inside the workspace is workspace content.** Only the snapshot store directory itself is skipped; other files under a non-default home are snapshotted unless their directory name is in `excludes`.

## Dev Note

`tests/snapshot.spec.ts` drives real temporary directories and real files (no mocked filesystem): create → modify → diff → restore with new files kept, `deleteExtra` deletion, default and extra excludes, a directory symlink/junction, per-file and total size limits, denied approval, no approval channel, invalid ids, a missing snapshot, a snapshot from another root, the tool text shapes, and a child node process that reads a snapshot only from `home`/`cwd`. The approval stub records each request so the tests can assert the restore goes through the seam before any write. The fixture `tests/fixtures/list-snapshots.ts` exists to prove cross-process readability; it needs no server and no network.
