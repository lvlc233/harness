---
description: "工作区快照：把普通文件按内容寻址存到 <home>/workspace-snapshots，提供 list/diff 工具与审批门控的 restore（默认保留新增文件，deleteExtra 才删）。"
kind: "package-reference"
---

# @new-harness/workspace-snapshot

[English](README.md) | 中文

## Summary

`@new-harness/workspace-snapshot` 把工作区里的普通文件快照到 `<home>/workspace-snapshots/<id>/`：一个 `manifest.json`（相对路径、sha256、size、permissions）加按内容寻址的 `blobs/`。它注册 `ctx.workspaceSnapshots`，并挂载四个工具：`workspace_snapshot_create`、`workspace_snapshot_list`、`workspace_snapshot_diff`、`workspace_snapshot_restore`。全部状态都在磁盘上，所以一个进程创建的快照重开进程后仍可读。restore 是破坏性动作，必须经 `ctx.approval`：没有审批通道或审批拒绝时一个字节都不写。快照不跟随符号链接、不存 git 历史、也绝不自动重放工具副作用——恢复是一次显式调用。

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

const dispose = mountWorkspaceSnapshotTools(ctx, { home, cwd })   // 需要已挂 ctx.tools
dispose()
```

选项：

| 选项 | 含义 |
|---|---|
| `home` | harness home；快照写在 `<home>/workspace-snapshots/<id>/` |
| `cwd` | 工作区根目录；快照、diff 与 restore 都以它为界 |
| `excludes` | 额外排除的目录名（任意深度）；默认已包含 `.git`、`node_modules`、`.harness` |
| `maxFileBytes` | 单文件上限（字节，默认 4 MiB）；超过的文件跳过并记为 `too-large` |
| `maxTotalBytes` | 快照总字节上限（字节，默认 256 MiB）；超过时 create 失败并删掉半成品 |
| `approval` | 可选的显式审批服务；省略时 restore 在调用时读 `ctx.approval`，没有就失败关闭 |

工具（结果里的路径都是相对工作区根的 POSIX 路径）：

| 工具 | 参数 | 结果 |
|---|---|---|
| `workspace_snapshot_create` | 可选 `label` | 一行：`snapshot <id>  <ISO 时间>  files=N bytes=M skipped=K  label="…"` |
| `workspace_snapshot_list` | 无 | 每个快照一行，最新在前；空时 `(no snapshots)` |
| `workspace_snapshot_diff` | `id` | 首行 `snapshot <id>  added=N modified=M deleted=D`，之后 `+ path`（新增）、`~ path`（修改）、`- path`（删除）；无差异时 `(no changes)` |
| `workspace_snapshot_restore` | `id`、可选 `deleteExtra` | 首行 `restore <id>  changed=N restored=N unchanged=N kept=N deleted=N`，之后 `changed:`、`restored:`、`kept:`、`deleted:` 与 `warning:` 行 |

服务 `ctx.workspaceSnapshots` 提供同名的强类型方法：`create(label?)`、`list()`、`read(id)`、`diff(id)`、`restore(id, { deleteExtra? })`，以及 `storeDir`、`root` getter。

存储布局：

```text
<home>/workspace-snapshots/<id>/
  manifest.json      # schemaVersion、id、label?、createdAt、root、excludes、limits、files[]、skipped[]、stats
  blobs/<sha256>     # 文件内容，按内容寻址
```

## Understand the implementation

**创建。** `create()` 按排序遍历工作区：任意深度按目录名排除（配置的 excludes）、跳过位于工作区内的快照存储目录自身、跳过符号链接（从不跟随）与非普通条目。超过 `maxFileBytes` 的文件跳过并记进 `skipped`（`too-large`）；符号链接记为 `symlink`。其余文件各读一次、算 sha256、写进 `blobs/<sha256>`（同一快照内相同内容只存一份 blob）。累计总量对照 `maxTotalBytes`，超出就中止 create 并删掉整个快照目录，所以残缺快照永远进不了列表。manifest 最后用临时文件 + rename 写入：没有合法 `manifest.json` 的目录不算快照。

**列表。** `list()` 读每个子目录的 manifest，按创建时间倒序返回摘要。没有合法 manifest 的目录（写了一半的 create）被跳过；直接按该 id 调 `read`/`diff`/`restore` 会报具体文件错误。

**对比。** `diff()` 用同一套遍历规则重新读取并哈希当前工作区，按 sha256 比较，因此不信任 mtime。`added` = 现在有、快照里没有；`modified` = 路径相同、内容不同；`deleted` = 快照里有、现在没有。遍历跳过的条目（符号链接、超限）在 `skipped` 里报告，不算 added。

**恢复。** 顺序固定：读 manifest → 校验快照记录的 `root` 与当前工作区一致（Windows 下大小写不敏感）→ 问审批 → diff → 冲突扫描 → 写文件 → 处理新增文件。审批以 command 形状的 `ApprovalRequest` 发出（`kind: 'command'`，`command: 'workspace-snapshot restore <id>'` 或 `… --delete-extra`，`cwd` 是工作区根，`tool: 'workspace_snapshot_restore'`），因为审批 seam 目前只有 command 这一种 kind；没有审批 provider 时 restore 失败关闭，审批拒绝时在第一次写之前中止。

restore 会用临时文件 + rename 覆盖 manifest 里记录的**每一个**文件（内容与 permissions 都保证；内容本来一致的文件也会被重写，所以 mtime 会变）。manifest 里的路径当前是目录时视为冲突：整个 restore 在写任何东西之前中止。文件写完后，`deleteExtra: true` 删除快照之后新增的文件；unlink 失败变成 `warning`，不计入 `deleted`。`deleteExtra: false`（默认）时这些文件列进 `kept` 并保持原样。目录不会被删除。结果列出 `changed`（被覆盖且内容不同）、`restored`（工作区缺失、被重建）、`unchanged`（数量）、`kept`、`deleted` 与非致命 `warnings`（例如平台拒绝 `chmod`）。

**根身份与 id。** manifest 记录绝对工作区根；`diff`/`restore` 拒绝来自另一个根的快照，而不是把文件写进错误的树。模型给的快照 id 在碰存储之前校验（`[A-Za-z0-9][A-Za-z0-9._-]*`，不含 `..`），所以 `../` 逃不出存储目录。

**为什么用 `node:fs` 而不是 `ctx.fs`。** 快照层需要 `lstat` 的权限位、原子 `rename`、`unlink`、递归遍历与 chmod，超出 fs seam 的 read/write/list/stat。v1 因此直接操作真实本地文件系统；provider 化的（远程或内存）工作区不在范围内。

## Further Exploration

- [`@new-harness/approval`](../../approval/approval/README.md)——restore 经过的审批 seam。
- [`@new-harness/tools`](../../core/tools/README.md)——这些工具挂载进的注册表 `ctx.tools.declare`。
- [`@new-harness/fs`](../../fs/fs/README.md)——v1 刻意不用的文件系统 seam（见 Understand）。

## Model Experience

### What the model sees

四个工具。create 返回新快照 id 与计数；list 每个快照一行；diff 返回计数加 `+`/`~`/`-` 路径；restore 返回计数与被改/补/留/删的确切路径。快照内容从不进入模型输出——只有路径与哈希留在磁盘上。审批被拒或没有通道时表现为点名原因的工具错误，模型可以停下，而不是以为回滚已经发生。

### Token effect

list/diff/restore 的输出是每个快照或每条路径一行，规模由变更集决定；文件内容不回显。

### KV Cache effect

无；不向模型 provider 发送任何东西。

## Known Limitations and Deferred Work

- **没有 git 历史。** 快照是普通文件拷贝；分支、提交、reflog 与 ignore 语义都不存在。
- **只记录普通文件。** 符号链接两个方向都跳过（从不跟随、从不恢复），列在 `skipped`；空目录不记录也不重建；`deleteExtra` 只删文件，所以多余目录会留下。
- **除路径/大小/permissions 外没有元数据。** 硬链接、属主、时间戳、扩展属性与 ACL 都不存；restore 重写每个记录的文件并改变 mtime。
- **blob 按快照存，跨快照不去重、没有 GC。** 相同内容只在单个快照内去重；每个快照保留自己的 blobs，删除快照是手动 `rm -rf` 它的目录。
- **create/diff 全量重读。** 每次 create 与 diff 都读取并哈希所有覆盖文件；没有增量索引或 mtime 捷径，大工作区会慢。
- **大小上限是策略，不是部分快照。** 超过 `maxFileBytes` 的文件被省略（有记录）；整轮超过 `maxTotalBytes` 直接失败并删掉半成品，而不是存一个子集。
- **超过单文件上限后落出覆盖范围。** 创建时在上限内、之后长过 `maxFileBytes` 的文件会被当前遍历跳过，所以 diff 把它报成 deleted（restore 仍会按快照重写它）；快照之后新增且超限的文件不会报成 added。上限是快照的覆盖边界，不是变更探测器。
- **restore 只动文件。** 它不停止正在运行的工具、也不监听工作区；restore 之后写入的东西不会回滚。v1 不发 record/job 事件。
- **审批被建模成 command。** 审批 seam 只有 `kind: 'command'`，所以 restore 把动作写进 `command`、`tool` 设为 `workspace_snapshot_restore` 再发出去；专用的工作区动作 kind 属于 seam 改动。
- **Windows 的 permissions 只是近似。** 那里 `chmod` 只映射写位；记录的 `permissions` 是尽力恢复，失败变成 warning 而不是让恢复半途中止。
- **一个 context 只挂一次。** 挂两次会重复注册服务。
- **自定义 home 位于工作区内时算工作区内容。** 只跳过快照存储目录自身；非默认 home 下的其它文件会被快照，除非其目录名在 `excludes` 里。

## Dev Note

`tests/snapshot.spec.ts` 用真实临时目录与真实文件（不 mock 文件系统）覆盖：create → 修改 → diff → restore 且默认保留新增文件、`deleteExtra` 删除、默认与额外排除目录、目录符号链接/junction、单文件与总大小上限、审批拒绝、无审批通道、非法 id、缺失快照、来自另一个根的快照、四个工具的文本骨架，以及一个只凭 `home`/`cwd` 读快照的子 node 进程。审批 stub 记录每个请求，测试因此能断言 restore 在写任何文件之前先过了 seam。夹具 `tests/fixtures/list-snapshots.ts` 专门证明跨进程可读，不需要服务器或网络。
