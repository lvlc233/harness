---
description: "Independent supervisor that owns the world pointer: worlds are release artifacts built from a source commit, keep lands that commit in the live repo, the live home is single and identified by home.json, and world candidates run on an empty scratch home."
kind: "application-reference"
---

# @new-harness/supervisor

English | [中文](README.zh.md)

## Summary

`@new-harness/supervisor` is the independent process that owns a harness home's world pointer. A world is a release artifact built from one source commit; the home is one directory and does not switch with the world. Keeping a candidate runs a gate, lands that commit into the live repo, then switches the pointer, so the source and the running artifact stay the same project. The supervisor boots `hostd` from the current artifact, keeps the previous artifact for rollback, prepares candidates, and records every switch in `<home>/supervisor/state.json`.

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

Run the CLI through the workspace:

```text
npx tsx apps/supervisor/src/bin.ts up [--home <home>] [--release-root <dir>] [--repo <dir>]
npx tsx apps/supervisor/src/bin.ts serve --home <home> --release-root <dir> [--repo <live-repo>]
npx tsx apps/supervisor/src/bin.ts bootstrap --home <home> --from <artifact-dir> [--release-root <dir>]
npx tsx apps/supervisor/src/bin.ts bootstrap --home <home> --from-repo [--repo <dir>] [--release-root <dir>]
npx tsx apps/supervisor/src/bin.ts candidate --from <artifact-dir> --commit <sha> | --from-worktree <id>
npx tsx apps/supervisor/src/bin.ts candidate-shell --from <artifact-dir> --commit <sha> | --from-worktree <id>
npx tsx apps/supervisor/src/bin.ts build --from-worktree <id> [--kind shell|world|full]
npx tsx apps/supervisor/src/bin.ts rollout --from-repo [--repo <dir>] [--home <dir>]
npx tsx apps/supervisor/src/bin.ts keep
npx tsx apps/supervisor/src/bin.ts cancel
npx tsx apps/supervisor/src/bin.ts rollback
npx tsx apps/supervisor/src/bin.ts status | current | previous | candidate
npx tsx apps/supervisor/src/bin.ts stop
```

`up` is the explicit start path: `--home` defaults to `resolveHarnessHome(HARNESS_HOME, cwd)`, `--release-root` to `<home>/releases`, and `--repo` to the current directory. It writes the `<home>/home.json` identity through `ensureHomeIdentity()` and then starts the resident supervisor on the state's current release. Ports default to the same values as `serve`. With no `state.json`, or a state that has no `current`, `up` fails with `state-missing`/`no-current` and tells you to run `bootstrap --home <home> --from-repo --release-root <release-root>`; `up` boots the current artifact and never builds a release itself.

`serve` stays explicit: it requires `--home` and `--release-root`, takes the single-instance lock, boots the current release, falls back to `previous` when that boot fails, and serves a loopback control plane. The ports default to:

| port | default | flag |
| --- | --- | --- |
| current hostd | 4175 | `--port` |
| candidate hostd | current + 1 | `--candidate-port` |
| candidate preview (preview-shell) | candidate + 1 | `--preview-port` |
| control plane | 4178 | `--control-port` |

`bootstrap` writes the first pointer; it does not spawn `hostd` and it requires an artifact that already exists under `--release-root`. `candidate --from <artifact-dir>` needs `--commit`: keep lands that commit, so an artifact without a source commit cannot be kept. `candidate --from-worktree <id>` commits the worktree itself and uses that commit. `candidate`, `candidate-shell`, `build`, `rollout`, `keep`, `cancel`, `rollback`, `status`, `current`, `previous`, `candidate` and `stop` send requests to the control plane at `--control-port` (4178 by default) and never edit the pointer themselves. `worktree create|list|remove` manages candidate source checkouts under `<home>/worktrees`.

`rollout --from-repo` publishes the live repo's working tree as current in one call. It requires a running supervisor and never starts one: `--home` defaults to `resolveHarnessHome(HARNESS_HOME, cwd)` and `--repo` to the current directory, and both must name that supervisor's live home and repo. The control plane creates a candidate worktree from the repo HEAD, copies the uncommitted working-tree changes into it (modified, deleted, renamed and untracked files; ignored build output stays out), commits them as one commit, and classifies what that commit changed: world files (`apps/hostd`, `packages`) and shell files (`apps/studio`) build one artifact from that commit, so a change touching both switches hostd and shell together; a commit touching only docs, tests or scripts has no artifact to publish and is landed into the live branch directly. The command prints one line of JSON with `kind` (`world`, `full`, `shell` or `source`), `commit`, `checks`, `releases`, the resulting `current` and the worktree it used.

The state file is `<home>/supervisor/state.json`; the lock is `<home>/supervisor/supervisor.lock`. World candidates use `<candidateRoot>/<id>/home` (default candidate root: `<home parent>/<home name>.candidates`).

<a id="understand-the-implementation"></a>
## Understand the implementation

- **World = artifact built from a commit.** `current` and `previous` in state are release references: `releaseId`, `name`, `directory`, `schema`, `hostdEntry` and `sourceCommit` (the commit the artifact was built from; absent only for an artifact installed from outside, whose source is unknown). Neither carries a home or a home id. The supervisor spawns `node <hostdEntry> --home <home> --port <port> --yes` from the artifact directory.
- **Source landing.** `gitrepo.ts` does three things and nothing else: `commitWorktree` commits the candidate worktree on its own branch, `landCommit` moves the live repo's current branch onto that commit (fast-forward when the working tree equals the commit's parent, adopt when it already equals the commit, explicit failure when it matches neither), and `revertCommit` undoes a commit with one revert commit instead of `reset --hard`.",
- **One live home.** Data always lives in `<home>`. Its identity is `<home>/home.json` (`format: "harness.home/1"`, `homeId`, `createdAt`), written by `createHarness()`. The supervisor reads it at startup and exposes `homeId` in `status`; a missing or malformed identity fails startup with `home-missing`. The supervisor never creates the live home identity.
- **World candidate.** A world candidate gets a scratch home at `<candidateRoot>/<id>/home`: an empty directory with its own `home.json` created via `ensureHomeIdentity()`. The live home is neither copied nor frozen. The candidate `hostd` boots on the candidate port with that scratch home, and preview-shell serves the candidate shell in read-write mode against the candidate `hostd`. The candidate schema must equal the current schema; otherwise creation fails with `schema-mismatch`.
- **Shell candidate.** A shell candidate only changes `shell/` content. preview-shell serves it read-only and proxies reads to the current `hostd`; writes get `403 preview-read-only`. Its keep lands the candidate commit into the live branch, then swaps the pointer and leaves the running `hostd` untouched.
- **keep = gate → land → pointer.** Keep refuses a candidate with no source commit (`no-source`). Otherwise it runs the keep gate (`gate.ts`), lands the candidate commit into the live repo, records `sourceCommit` on the new current, then switches the pointer: world keep stops the candidate and the old current, writes the pointer with `previous = old release`, and starts the new current with the live home; shell keep leaves the running `hostd` untouched. A pointer write or boot failure reverts the landed commit (nothing is reverted when the source was already at that commit) and restores the old pointer. Cancel stops the candidate `hostd` and deletes the whole `<candidateRoot>/<id>` directory; the source is untouched.
- **Rollback reverts the source too.** Rollback requires `current.sourceCommit` to be the repo HEAD, reverts that commit, points `current` at `previous` with `sourceCommit` set to the revert commit, and restarts with the live home. It never rolls data back. If the commit cannot be reverted (conflict, or HEAD moved), both the source and the pointer stay as they were.
- **Keep gate.** `keepGate` is a replaceable `KeepGate` function; the default (`defaultKeepGate`) checks the candidate artifact, not the live system: `artifact` (content identity unchanged, schema equals current), `boot` (candidate hostd answers `/api/status` and reports its own scratch home), `records` (`/api/sessions` returns a session list), `shell` (candidate `/shell-health` answers when the shell content changed), `proxy` (shell candidate reaches hostd through preview-shell) and `types` (`tsc --noEmit` on the artifact's own `packages/**/src` and `apps/hostd`, excluding tests and `client-ui`, so nothing from the live repo enters the program). Any failing check is `gate-failed` with the check name and every result; the pointer and the source stay untouched and the candidate remains staged.
- **State v4.** `state.json` has `current`, `previous`, an optional `candidate` and an append-only `journal`, and `format: "harness.supervisor/4"`. A candidate carries the `commit` it was built from. The journal records `bootstrap`, `boot`, `fallback`, `candidate`, `keep`, `cancel`, `rollback`, `hostd-exit`, `build`, `self-modify`, `source`, `candidate-resume` and `candidate-recovery-failed`. All mutations run through one serial chain, so candidate/keep/rollback cannot interleave.
- **Startup recovery.** Current boots first; a failure falls back to `previous`, and a second failure is reported instead of silently serving nothing. A persisted candidate is resumed: its artifact must still exist and `describeRelease` must return the same `releaseId`; a missing scratch home is recreated empty (with identity) before the candidate `hostd` boots. If the artifact is gone or changed, the candidate is cleared, `candidate-recovery-failed` is journaled, and the scratch directory is deleted.
- **Status.** `status` returns `supervisor` (`pid`, `home`, `homeId`, `releaseRoot`, `candidateRoot`, ports), `state` (`current`, `previous`, `candidate`, `journal`), the live `hostd` and `candidateHostd` runtimes, and the releases found under the release root.

### Failure paths

- **Old state formats.** `state.json` with `format: "harness.supervisor/2"` (a home copy per world) or `/3` (no source commit) is rejected with `state-invalid`; nothing is migrated.
- **Missing `home.json`.** Starting on a home without an identity fails with `home-missing`; there is no fabricated `homeId`.
- **Schema mismatch.** A world candidate whose `release.schema` differs from `current.schema` fails with `schema-mismatch` at creation and again at keep if the artifact changed.
- **Candidate failure.** Boot failure/timeout, an unhealthy preview, or a scratch home that cannot be created (`candidate-home-failed`) stops the candidate `hostd`, deletes `<candidateRoot>/<id>`, and leaves `current` unchanged.
- **Rollout failure.** A failed worktree, sync, build, candidate or keep step reports `rollout-failed` with the step name and the steps already completed; the failing step never switches `current`, and the world keep that already happened stays current. `--repo`/`--home` that do not match the running supervisor fail with `invalid-request` before any work.
- **Keep gate refusal.** `gate-failed` names the failing check and returns every check result; the candidate stays staged, the pointer does not move and the commit is never landed.
- **Source conflicts.** `source-dirty` when the live repo has uncommitted changes, `source-moved` when HEAD is not the commit the candidate was built on, `source-changed` when the working tree matches neither the commit nor its parent, `source-detached` on a detached HEAD; each one keeps the pointer and the source as they were. `revert-conflict` aborts the revert and changes nothing.
- **Keep boot failure.** The landed commit is reverted and the pointer is restored to the old release, which is restarted with the live home; if the restart also fails the error is `boot-failed` and reports that the source could not be restored and that the supervisor is not serving a world.
- **Piece failures.** `candidate-identity-changed` when the staged artifact changed, `candidate-exists` when another candidate is preparing, `candidate-unhealthy` when a keep probe fails, `no-current`/`no-previous`/`no-candidate`, `supervisor-locked` for a second instance, and `state-missing` before bootstrap.

<a id="further-exploration"></a>
## Further Exploration

- [`@new-harness/home-paths`](../../packages/util/home-paths/README.md) — the home layout and the `home.json` identity the supervisor reads.
- [`@new-harness/hostd`](../hostd/README.md) — the process the supervisor boots from a release artifact.
- [`@new-harness/web`](../web/README.md) — serves the current artifact's shell and follows keep/rollback.
- [`@new-harness/release`](../../packages/release/README.md) — `release.json`, release identity and content hashes used as `releaseId`.

<a id="model-experience"></a>
## Model Experience

### What the model sees

Nothing. The supervisor is not part of the conversation context; it only spawns and switches the `hostd` that serves the session.

### Token effect

None.

### KV Cache effect

None.

<a id="known-limitations"></a>
## Known Limitations

- **The first world needs a shell build.** `bootstrap --from-repo` builds the first artifact from the repo: hostd and `packages/**` are copied as source, the shell comes from `apps/studio/dist` (so `npm run build:studio` must have run), the schema is written by the product, and the dependency layer links the repo's `node_modules`. With no current artifact there is nothing to inherit those three from. A dirty working tree is accepted, but the world then records no `sourceCommit` (no commit describes that content), so `rollback` has no commit to revert and `self-modify` does not require the source to match.
- **No schema migration.** A world candidate's schema content must equal the current schema; a different schema fails with `schema-mismatch` instead of being migrated.
- **No write boundary or ACL.** The agent runs in the hostd process with the same permissions as live data; the supervisor can switch pointers but cannot prevent the agent from writing the live home or state files.
- **The gate does not run the test suite.** `tsc` and the record probes run on the candidate artifact; `npm run check` and the repo's tests run against the workspace, which resolves to the live packages, so they would report on live code rather than on the candidate. The default gate therefore covers build output, boot, records and types, not tests.
- **Types check needs a TypeScript repo.** `types` extends the live repo's `tsconfig.json` and runs `tsc` from the stable `node_modules`; a repo without either fails that check, so keep is refused rather than silently skipping it.

<a id="dev-note"></a>
## Dev Note

The supervisor is a stable-root process, not part of a release: it does not import artifact code. Keeping it outside the artifact is what makes rollback and recovery executable while the rest of the system changes; enforcing that separation at the OS level is not implemented (see Known Limitations).
