---
description: "Background shell jobs: job_start/job_list/job_output/job_kill with approval and bounded output."
kind: "package-reference"
---

# @new-harness/jobs

English | [中文](README.zh.md)

## Summary

`@new-harness/jobs` mounts four tools: `job_start`, `job_list`, `job_output`, and `job_kill`. Jobs run shell commands through ctx.subprocess in the working directory, accumulate stdout/stderr in memory up to 256 KiB, and expose status, exit code, and timestamps. Starting a job goes through an approval hook (ctx.approval by default); the default is deny. After approval the command must also pass the sandbox (`agent.scopedSandbox` → `ctx.sandbox` → the `sandbox` option): the same root and deny-substring rules as `run_command` apply, and a missing sandbox rejects the job instead of running it unsandboxed.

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
import { mountJobTools } from '@new-harness/jobs'

mountJobTools(ctx, { cwd: process.cwd(), approve: async () => true })
```

Tools:

- `job_start { command }` → job info JSON;
- `job_list {}` → all jobs and status;
- `job_output { id, tail? }` → status line plus output;
- `job_kill { id }` → kill and wait for exit.

## Understand the implementation

Each job is a child process with `shell: true`, `cwd`, and merged stdout/stderr. A 10-minute timer kills it; output is capped with a truncation marker. `job_output` returns `running`, `exited`, `failed`, or `killed`, an optional exit code, and the accumulated text. `job_kill` signals the process and awaits its `close`. Disposing the tools kills all jobs.

## Further Exploration

- [`@new-harness/tool-shell`](../../shell/tool-shell/README.md) — foreground commands with approval.
- [`@new-harness/base`](../../bundle/base/README.md) — mounts these tools and shares the approver.

## Model Experience

### What the model sees

Four tools. A started job returns JSON with its id; output reads are explicit, so the model must poll or ask again.

### Token effect

Output is capped at 256 KiB per job; reads can be tail-limited.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Polling.** No push notification when a job exits.
- **In-memory jobs.** A restart loses all jobs and output.
- **No process-tree kill guarantee.** Child processes may survive on some platforms.
- **No stdin.** Jobs are one-way.
- **No persistence or scheduling.** Not a job queue.

## Dev Note

Jobs exist because some commands are long-running and the agent should not block the turn. They share the shell approval seam so policy stays in one place.
