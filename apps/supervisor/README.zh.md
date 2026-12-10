---
description: "独立的 world 指针监护进程：world 只有 release artifact，live home 唯一并由 home.json 标识，世界候选跑在空的 scratch home 上。"
kind: "application-reference"
---

# @new-harness/supervisor

[English](README.md) | 中文

## Summary

`@new-harness/supervisor` 是拥有 harness home world 指针的独立进程。一个 world 只是 release artifact（只有代码）；home 是一个目录，不随 world 切换。supervisor 从 current artifact 启动 `hostd`、保留 previous artifact 供回滚、准备候选，并把每次切换记进 `<home>/supervisor/state.json`。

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

通过 workspace 跑 CLI：

```text
npx tsx apps/supervisor/src/bin.ts up [--home <home>] [--release-root <dir>] [--repo <dir>]
npx tsx apps/supervisor/src/bin.ts serve --home <home> --release-root <dir> [--repo <live-repo>]
npx tsx apps/supervisor/src/bin.ts bootstrap --home <home> --from <artifact-dir> [--release-root <dir>]
npx tsx apps/supervisor/src/bin.ts candidate --from <artifact-dir> | --from-worktree <id>
npx tsx apps/supervisor/src/bin.ts candidate-shell --from <artifact-dir> | --from-worktree <id>
npx tsx apps/supervisor/src/bin.ts build --from-worktree <id> [--kind shell|world]
npx tsx apps/supervisor/src/bin.ts rollout --from-repo [--repo <dir>] [--home <dir>]
npx tsx apps/supervisor/src/bin.ts keep
npx tsx apps/supervisor/src/bin.ts cancel
npx tsx apps/supervisor/src/bin.ts rollback
npx tsx apps/supervisor/src/bin.ts status | current | previous | candidate
npx tsx apps/supervisor/src/bin.ts stop
```

`up` 是显式启动入口：`--home` 缺省取 `resolveHarnessHome(HARNESS_HOME, cwd)`，`--release-root` 缺省 `<home>/releases`，`--repo` 缺省当前目录。它先用 `ensureHomeIdentity()` 落盘 `<home>/home.json` 身份，再从 state 的 current release 启动常驻 supervisor；端口缺省值与 `serve` 相同。没有 `state.json`、或 state 里没有 `current` 时，`up` 以 `state-missing`/`no-current` 失败，并提示先跑 `bootstrap --home <home> --from <artifact-dir> --release-root <release-root>`；`up` 不负责从源码构建首个 artifact。

`serve` 仍要求显式 `--home` 与 `--release-root`：取单实例锁、boot current，boot 失败回 previous，并在 loopback 上提供控制面。端口缺省值：

| 端口 | 缺省 | flag |
| --- | --- | --- |
| current hostd | 4175 | `--port` |
| 候选 hostd | current + 1 | `--candidate-port` |
| 候选预览（preview-shell） | 候选 + 1 | `--preview-port` |
| 控制面 | 4178 | `--control-port` |

`bootstrap` 写第一个指针；它不启动 `hostd`，并且要求 `--release-root` 下已经有一个 artifact。`candidate`、`candidate-shell`、`build`、`rollout`、`keep`、`cancel`、`rollback`、`status`、`current`、`previous`、`candidate`、`stop` 都向 `--control-port`（缺省 4178）的控制面发请求，不自己改指针。`worktree create|list|remove` 管理 `<home>/worktrees` 下的候选源码工作树。

`rollout --from-repo` 用一条命令把 live repo 的当前工作区发布成 current。它要求在跑的 supervisor，自己从不启动：`--home` 缺省取 `resolveHarnessHome(HARNESS_HOME, cwd)`，`--repo` 缺省当前目录，两者必须就是这个 supervisor 的 live home 与 repo。控制面从 repo HEAD 建候选 worktree，把未提交的工作区改动（修改、删除、重命名与未跟踪文件；被忽略的构建产物不搬）同步进去，再分别构建 world artifact 与 shell artifact，用构建产物的内容身份和 current 比较：hostd 内容与 current 相同的 world、壳内容与 current 相同的 shell 都丢弃，只有真实内容变化才成为 release。world 构建在前，沿用当前壳；shell 构建随后，沿用新 world。命令输出一行 JSON：`shellChanged`、`worldChanged`、`releases`（`kind`、`releaseId`、`artifactDir`）、结果的 `current`，以及本次用的 worktree。没有壳或 world 变更时成功返回空的 `releases`，`current` 不动。

state 文件是 `<home>/supervisor/state.json`；锁是 `<home>/supervisor/supervisor.lock`。世界候选使用 `<candidateRoot>/<id>/home`（候选根缺省为 `<home 父目录>/<home 名>.candidates`）。

<a id="understand-the-implementation"></a>
## Understand the implementation

- **world = artifact。** state 里的 `current` 与 `previous` 是 release 引用：`releaseId`、`name`、`directory`、`schema`、`hostdEntry`。两者都不带 home 或 home id。supervisor 在 artifact 目录里 spawn `node <hostdEntry> --home <home> --port <port> --yes`。
- **live home 唯一。** 数据始终在 `<home>`，身份是 `<home>/home.json`（`format: "harness.home/1"`、`homeId`、`createdAt`），由 `createHarness()` 写入。supervisor 启动时读它并在 `status` 里暴露 `homeId`；身份缺失或坏掉以 `home-missing` 启动失败。supervisor 不创建 live home 的身份。
- **世界候选。** 世界候选拿到 `<candidateRoot>/<id>/home` 的 scratch home：空目录，用 `ensureHomeIdentity()` 写自己的 `home.json`。live home 既不复制也不冻结。候选 `hostd` 用这个 scratch home 在候选端口启动；preview-shell 以读写模式把候选壳连到候选 `hostd`。候选 schema 必须等于 current，否则创建时以 `schema-mismatch` 失败。
- **壳候选。** 壳候选只改 `shell/` 内容。preview-shell 以只读方式伺服它，并把读请求代理到 current `hostd`；写请求得到 `403 preview-read-only`。它的 keep 只换指针，运行中的 `hostd` 不动。
- **keep / cancel / rollback。** 世界 keep 停候选与旧 current，把指针写到候选 release（`previous = 旧 release`），再用 live home 启动新 current；boot 失败则还原指针并用 live home 重启旧 release。cancel 停候选 `hostd` 并删除整个 `<candidateRoot>/<id>`。rollback 停 current、把 `current` 指向 `previous`、用 live home 重启；它不要求确认，也从不回滚数据。
- **state v3。** `state.json` 有 `current`、`previous`、可选的 `candidate` 与只追加的 `journal`，`format: "harness.supervisor/3"`。journal 记录 `bootstrap`、`boot`、`fallback`、`candidate`、`keep`、`cancel`、`rollback`、`hostd-exit`、`build`、`self-modify`、`candidate-resume`、`candidate-recovery-failed`。所有变更走同一条串行链，候选/keep/rollback 不会交错。
- **启动恢复。** 先 boot current；失败回 `previous`，两者都失败就明确报错，不静默空转。持久化的候选会被恢复：artifact 必须还在，且 `describeRelease` 返回同一个 `releaseId`；scratch home 缺失就重建空目录（带身份）再 boot 候选 `hostd`。artifact 丢失或内容变化时清掉候选、记 `candidate-recovery-failed`、删掉 scratch。
- **status。** `status` 返回 `supervisor`（`pid`、`home`、`homeId`、`releaseRoot`、`candidateRoot`、端口）、`state`（`current`、`previous`、`candidate`、`journal`）、live `hostd` 与候选 `candidateHostd` 运行时，以及 release 根下扫到的 release。

### Failure paths

- **v2 state。** `format: "harness.supervisor/2"` 的 `state.json` 以 `state-invalid` 拒绝；错误说明旧格式每个 world 带 home 副本、已不可读。
- **`home.json` 缺失。** 没有身份文件的 home 启动失败，错误是 `home-missing`；不编造 `homeId`。
- **schema 不匹配。** 世界候选的 `release.schema` 与 `current.schema` 不同时，创建候选以 `schema-mismatch` 失败；keep 时 artifact 变了再报一次。
- **候选失败。** boot 失败/超时、预览不健康、scratch home 建不出来（`candidate-home-failed`）都会停候选 `hostd`、删 `<candidateRoot>/<id>`，`current` 不变。
- **rollout 失败。** worktree、sync、build、candidate、keep 任一步失败都报 `rollout-failed`，带上步骤名与已经完成的步骤；失败的那一步不切 `current`，此前已经 keep 的 world 保持 current。`--repo`/`--home` 与在跑的 supervisor 不一致时在动手前就以 `invalid-request` 失败。
- **keep 的 boot 失败。** 指针还原到旧 release，并用 live home 重启它；重启也失败时报 `boot-failed`，并明确说明没有在服务任何 world。
- **其余失败。** 候选 artifact 变化报 `candidate-identity-changed`；已有候选报 `candidate-exists`；keep 探针失败报 `candidate-unhealthy`；还有 `no-current`/`no-previous`/`no-candidate`、第二个实例的 `supervisor-locked`、bootstrap 之前的 `state-missing`。

<a id="further-exploration"></a>
## Further Exploration

- [`@new-harness/home-paths`](../../packages/util/home-paths/README.md)——home 目录布局与 supervisor 读取的 `home.json` 身份。
- [`@new-harness/hostd`](../hostd/README.md)——supervisor 从 release artifact 启动的进程。
- [`@new-harness/web`](../web/README.md)——伺服 current artifact 的壳，并跟随 keep/rollback。
- [`@new-harness/release`](../../packages/release/README.md)——`release.json`、release 身份与作为 `releaseId` 的内容哈希。

<a id="model-experience"></a>
## Model Experience

### What the model sees

不看到任何东西。supervisor 不在对话上下文里，只负责启动和切换服务会话的 `hostd`。

### Token effect

无。

### KV Cache effect

无。

<a id="known-limitations"></a>
## Known Limitations

- **没有首装 bootstrap。** `bootstrap` 接收 release 根下已经存在的 artifact；没有从源码或安装包构建首个 artifact 的命令。
- **不迁移 schema。** 世界候选的 schema 内容必须等于 current；不同的 schema 以 `schema-mismatch` 失败，不做迁移。
- **没有写边界与 ACL。** agent 在 hostd 进程里、与 live 数据同权限；supervisor 能切指针，但不能阻止 agent 写 live home 或 state 文件。

<a id="dev-note"></a>
## Dev Note

supervisor 是稳定根进程，不属于任何 release：它不 import artifact 代码。把它放在 artifact 外，才让系统其余部分变化时回滚与恢复仍然可执行；这层隔离在 OS 上的强制尚未实现（见 Known Limitations）。
