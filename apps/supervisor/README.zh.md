---
description: "独立的 world 指针监护进程：world 是由一个源码提交构建的 release artifact，keep 把该提交落回 live 仓库，live home 唯一并由 home.json 标识，世界候选跑在空的 scratch home 上。"
kind: "application-reference"
---

# @new-harness/supervisor

[English](README.md) | 中文

## Summary

`@new-harness/supervisor` 是拥有 harness home world 指针的独立进程。一个 world 是由一个源码提交构建的 release artifact；home 是一个目录，不随 world 切换。keep 一个候选时先过门槛、把那个提交落回 live 仓库、再切指针，所以源码与正在运行的 artifact 始终是同一个项目。supervisor 从 current artifact 启动 `hostd`、保留 previous artifact 供回滚、准备候选，并把每次切换记进 `<home>/supervisor/state.json`。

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

`up` 是显式启动入口：`--home` 缺省取 `resolveHarnessHome(HARNESS_HOME, cwd)`，`--release-root` 缺省 `<home>/releases`，`--repo` 缺省当前目录。它先用 `ensureHomeIdentity()` 落盘 `<home>/home.json` 身份，再从 state 的 current release 启动常驻 supervisor；端口缺省值与 `serve` 相同。没有 `state.json`、或 state 里没有 `current` 时，`up` 以 `state-missing`/`no-current` 失败，并提示先跑 `bootstrap --home <home> --from-repo --release-root <release-root>`；`up` 只启动 current 那份 artifact，自己不构建任何 release。

`serve` 仍要求显式 `--home` 与 `--release-root`：取单实例锁、boot current，boot 失败回 previous，并在 loopback 上提供控制面。端口缺省值：

| 端口 | 缺省 | flag |
| --- | --- | --- |
| current hostd | 4175 | `--port` |
| 候选 hostd | current + 1 | `--candidate-port` |
| 候选预览（preview-shell） | 候选 + 1 | `--preview-port` |
| 控制面 | 4178 | `--control-port` |

`bootstrap` 写第一个指针；它不启动 `hostd`，并且要求 `--release-root` 下已经有一个 artifact。`candidate --from <artifact-dir>` 必须带 `--commit`：keep 要落回那个提交，没有源码来源的 artifact 不能 keep。`candidate --from-worktree <id>` 自己提交 worktree 并用那条提交。`candidate`、`candidate-shell`、`build`、`rollout`、`keep`、`cancel`、`rollback`、`status`、`current`、`previous`、`candidate`、`stop` 都向 `--control-port`（缺省 4178）的控制面发请求，不自己改指针。`worktree create|list|remove` 管理 `<home>/worktrees` 下的候选源码工作树。

`rollout --from-repo` 用一条命令把 live repo 的当前工作区发布成 current。它要求在跑的 supervisor，自己从不启动：`--home` 缺省取 `resolveHarnessHome(HARNESS_HOME, cwd)`，`--repo` 缺省当前目录，两者必须就是这个 supervisor 的 live home 与 repo。控制面从 repo HEAD 建候选 worktree，把未提交的工作区改动（修改、删除、重命名与未跟踪文件；被忽略的构建产物不搬）同步进去并提交成一条提交，再按这条提交改到的路径分类：世界文件（`apps/hostd`、`packages`）与壳文件（`apps/studio`）都用同一个提交构建一份 artifact，所以同时改两者的改动一次切换就换掉 hostd 与壳；只改文档、测试或脚本的提交没有产物可发布，直接落回 live 分支。命令输出一行 JSON：`kind`（`world`、`full`、`shell` 或 `source`）、`commit`、`checks`、`releases`、结果的 `current`，以及本次用的 worktree。

state 文件是 `<home>/supervisor/state.json`；锁是 `<home>/supervisor/supervisor.lock`。世界候选使用 `<candidateRoot>/<id>/home`（候选根缺省为 `<home 父目录>/<home 名>.candidates`）。

<a id="understand-the-implementation"></a>
## Understand the implementation

- **world = 由一个提交构建的 artifact。** state 里的 `current` 与 `previous` 是 release 引用：`releaseId`、`name`、`directory`、`schema`、`hostdEntry` 与 `sourceCommit`（构建出这份 artifact 的提交；只有从外部装进来的 artifact 缺这个字段，它的来源未知）。两者都不带 home 或 home id。supervisor 在 artifact 目录里 spawn `node <hostdEntry> --home <home> --port <port> --yes`。
- **源码落回。** `gitrepo.ts` 只做三件事：`commitWorktree` 在候选 worktree 自己的分支上提交；`landCommit` 把 live 仓库的当前分支移到那条提交（工作区等于提交的父提交时快进，已经等于提交本身时采纳，两者都不等于时明确失败）；`revertCommit` 用一条 revert 提交退回内容，不用 `reset --hard`。
- **live home 唯一。** 数据始终在 `<home>`，身份是 `<home>/home.json`（`format: "harness.home/1"`、`homeId`、`createdAt`），由 `createHarness()` 写入。supervisor 启动时读它并在 `status` 里暴露 `homeId`；身份缺失或坏掉以 `home-missing` 启动失败。supervisor 不创建 live home 的身份。
- **世界候选。** 世界候选拿到 `<candidateRoot>/<id>/home` 的 scratch home：空目录，用 `ensureHomeIdentity()` 写自己的 `home.json`。live home 既不复制也不冻结。候选 `hostd` 用这个 scratch home 在候选端口启动；preview-shell 以读写模式把候选壳连到候选 `hostd`。候选 schema 必须等于 current，否则创建时以 `schema-mismatch` 失败。
- **壳候选。** 壳候选只改 `shell/` 内容。preview-shell 以只读方式伺服它，并把读请求代理到 current `hostd`；写请求得到 `403 preview-read-only`。它的 keep 先把候选提交落回 live 分支，再换指针，运行中的 `hostd` 不动。
- **keep = 门槛 → 落回 → 指针。** 没有源码提交的候选直接以 `no-source` 拒绝。之后 keep 跑门槛（`gate.ts`）、把候选提交落回 live 仓库、在新 current 上记下 `sourceCommit`，再切指针：世界 keep 停候选与旧 current、把指针写到候选 release（`previous = 旧 release`）、用 live home 启动新 current；壳 keep 不动运行中的 `hostd`。写指针或 boot 失败时把落回的提交退回去（源码本来就已经在那条提交上时什么都不退），并还原旧指针。cancel 停候选 `hostd`、删掉整个 `<candidateRoot>/<id>`；源码不动。
- **rollback 连源码一起退。** rollback 要求 `current.sourceCommit` 就是 repo HEAD，先用一条 revert 提交退掉它，再把 `current` 指向 `previous`（`sourceCommit` 记成那条 revert 提交），用 live home 重启。它从不回滚数据。revert 失败（冲突、或 HEAD 已前进）时源码与指针都不动。
- **keep 门槛。** `keepGate` 是可替换的 `KeepGate` 函数；默认实现（`defaultKeepGate`）只查候选 artifact，不查 live 系统：`artifact`（内容身份没变、schema 等于 current）、`boot`（候选 hostd 的 `/api/status` 应答且报告的是自己的 scratch home）、`records`（`/api/sessions` 返回会话列表）、`shell`（壳内容变化时候选 `/shell-health` 应答）、`proxy`（壳候选能通过 preview-shell 到达 hostd）、`types`（对 artifact 自己的 `packages/**/src` 与 `apps/hostd` 跑 `tsc --noEmit`，排除 tests 与 `client-ui`，不让 live 仓库的源码混进 program）。任一项不过就是 `gate-failed`，带上检查名与全部结果；指针与源码都不动，候选仍然留着。
- **state v4。** `state.json` 有 `current`、`previous`、可选的 `candidate` 与只追加的 `journal`，`format: "harness.supervisor/4"`。候选带着构建它的 `commit`。journal 记录 `bootstrap`、`boot`、`fallback`、`candidate`、`keep`、`cancel`、`rollback`、`hostd-exit`、`build`、`self-modify`、`source`、`candidate-resume`、`candidate-recovery-failed`。所有变更走同一条串行链，候选/keep/rollback 不会交错。
- **启动恢复。** 先 boot current；失败回 `previous`，两者都失败就明确报错，不静默空转。持久化的候选会被恢复：artifact 必须还在，且 `describeRelease` 返回同一个 `releaseId`；scratch home 缺失就重建空目录（带身份）再 boot 候选 `hostd`。artifact 丢失或内容变化时清掉候选、记 `candidate-recovery-failed`、删掉 scratch。
- **status。** `status` 返回 `supervisor`（`pid`、`home`、`homeId`、`releaseRoot`、`candidateRoot`、端口）、`state`（`current`、`previous`、`candidate`、`journal`）、live `hostd` 与候选 `candidateHostd` 运行时，以及 release 根下扫到的 release。

### Failure paths

- **旧 state 格式。** `format: "harness.supervisor/2"`（每个 world 带 home 副本）或 `/3`（没有源码提交）的 `state.json` 以 `state-invalid` 拒绝，不做迁移。
- **`home.json` 缺失。** 没有身份文件的 home 启动失败，错误是 `home-missing`；不编造 `homeId`。
- **schema 不匹配。** 世界候选的 `release.schema` 与 `current.schema` 不同时，创建候选以 `schema-mismatch` 失败；keep 时 artifact 变了再报一次。
- **候选失败。** boot 失败/超时、预览不健康、scratch home 建不出来（`candidate-home-failed`）都会停候选 `hostd`、删 `<candidateRoot>/<id>`，`current` 不变。
- **rollout 失败。** worktree、sync、build、candidate、keep 任一步失败都报 `rollout-failed`，带上步骤名与已经完成的步骤；失败的那一步不切 `current`，此前已经 keep 的 world 保持 current。`--repo`/`--home` 与在跑的 supervisor 不一致时在动手前就以 `invalid-request` 失败。
- **门槛拒绝。** `gate-failed` 点名没过的检查并交回全部结果；候选仍然留着，指针不动，提交从不落回。
- **源码冲突。** live 仓库有未提交改动报 `source-dirty`；HEAD 不是候选构建所用的提交报 `source-moved`；工作区既不等于提交也不等于它的父提交报 `source-changed`；detached HEAD 报 `source-detached`；这些情况下指针与源码都不动。revert 冲突时 `revert --abort` 后报 `revert-conflict`，什么也不改。
- **keep 的 boot 失败。** 落回的提交被退回去，指针还原到旧 release 并用 live home 重启它；重启也失败时报 `boot-failed`，并明确说明源码没能恢复、也没有在服务任何 world。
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

- **首个 world 需要一个壳产物。** `bootstrap --from-repo` 从仓库构建第一个 artifact：hostd 与 `packages/**` 按源码复制，壳取 `apps/studio/dist`（所以必须先 `npm run build:studio`），schema 由产品写出，依赖层链接仓库 `node_modules`。没有 current 时这三样没有可继承的来源。脏工作区也接受，但 world 不记 `sourceCommit`（没有提交能描述那份内容），`rollback` 因此没有可回退的提交，`self-modify` 也不要求源码与它对齐。
- **不迁移 schema。** 世界候选的 schema 内容必须等于 current；不同的 schema 以 `schema-mismatch` 失败，不做迁移。
- **没有写边界与 ACL。** agent 在 hostd 进程里、与 live 数据同权限；supervisor 能切指针，但不能阻止 agent 写 live home 或 state 文件。
- **门槛不跑测试套件。** `tsc` 与 record 探针都跑在候选 artifact 上；`npm run check` 与仓库测试跑的是 workspace，解析命中 live 包，报的是 live 代码而不是候选。所以默认门槛覆盖构建产物、boot、record 与类型，不覆盖测试。
- **类型检查要求仓库是 TypeScript 项目。** `types` 继承 live 仓库的 `tsconfig.json`、用稳定 `node_modules` 里的 `tsc`；仓库缺其中任何一个就这一项失败，keep 被拒绝而不是悄悄跳过。

<a id="dev-note"></a>
## Dev Note

supervisor 是稳定根进程，不属于任何 release：它不 import artifact 代码。把它放在 artifact 外，才让系统其余部分变化时回滚与恢复仍然可执行；这层隔离在 OS 上的强制尚未实现（见 Known Limitations）。
