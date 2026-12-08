---
description: "内容寻址的 release 存储与壳候选监督器：shell/schema/bundle 身份、候选复制、真实健康检查、原子 current 指针、schema 变更门控的数据快照与带校验的回滚。"
kind: "package-reference"
---

# @new-harness/release

[English](README.md) | 中文

## Summary

`@new-harness/release` 拥有世界的身份，以及改变它的那一个动作。

一个 release 是一个单位：整份壳目录、数据 schema 目录、捆绑的第一方能力目录。它的 id 是这些字节的哈希——不是版本号、不是 commit、更不是用户设置。`settings.json` 不在任何哈希里，所以改一个设置不会变成另一个 release，回滚 release 也不把设置退回去。

`ReleaseStore` 把候选目录复制进内容寻址的候选区，对确切的内容哈希记录一份健康报告，把内容装到 `releases/<releaseId>/`，再用一次原子文件替换切换 current 指针。会改变数据 schema 的切换必须先把被换下的世界做成数据快照；`rollback()` 逐文件校验哈希后重放这份快照，并给被丢弃的数据留一份快照。

`ReleaseSupervisor` 在存储之上跑壳候选状态机：给 `web` 或 `tui` 壳开候选、让候选客户端上报、保留（切世界，然后交回介质必须关掉的客户端 id）或丢弃（世界不动）。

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

// 第一个 release：由人或离线 bootstrap 安装，早于任何 agent 启动。
await store.bootstrap({ from: '/opt/harness/release-v1', actor: 'host' })

// 一个候选：复制 + 健康检查 + 由用户切换。
const staged = await store.stage({ from: '/home/u/.harness/candidates/try-1', actor: 'agent' })
const report = await store.health(staged.stageId, probe)       // 结构检查 + 真实运行时探针
await store.promote({ stageId: staged.stageId, actor: 'user' }) // 报告不是 passed 就拒绝

// 壳候选：候选客户端、上一壳保留、保留或丢弃。
const supervisor = await openReleaseSupervisor({ store, probe })
const candidate = await supervisor.openCandidate({ medium: 'web', from, actor: 'agent' })
await supervisor.candidateReady({ candidateId: candidate.id, clientId: 'tab-2' })
const kept = await supervisor.keep({ candidateId: candidate.id, actor: 'user' })
closeOnMedium(kept.closeClients)                               // 介质关掉上一壳

// 回到上一世界；schema 变了就连数据一起回去。
await supervisor.rollback({ actor: 'user', reason: '对话框坏了' })
```

候选目录在 `release.json` 里声明自己的布局：

```json
{
  "name": "studio-shell",
  "shell": "shell",
  "schema": "schema",
  "bundle": ["capabilities/notes"],
  "entry": "index.mjs"
}
```

- `shell`、`schema`、`bundle[]` 是用 `/` 分隔的相对目录；`entry` 相对 `shell/`。
- 没声明的东西——尤其是根上的 `settings.json`——跟着候选一起复制，但从不参与哈希。
- `probe` 是宿主提供的 `HealthProbe`：`(target) => Promise<HealthCheck[]>`，`target` 带内容 id、目录、三部分哈希与声明。探针抛错算失败，不算通过。

存储接口：`bootstrap`、`stage`、`health`、`promote`、`rollback`、`current`、`releases`、`stages`、`history`。
监督器接口：`attach`、`detach`、`shells`、`openCandidate`、`candidateReady`、`keep`、`discard`、`fail`、`rollback`、`list`。

## Understand the implementation

### 身份

`readReleaseIdentity(directory)` 读 `release.json`，用 `@new-harness/plugin` 的 `computeContentHash` 哈希每个声明的目录（路径长度 + 路径 + 字节长度 + 字节，路径排序，拒绝符号链接），再按声明的名字哈希捆绑目录列表。`releaseId = sha256("release:1\n" + stableJson({ shell, schema, bundle }))`，不带前缀，所以可以直接当目录名。

`settings.json` 没有被声明，因此从不参与哈希。两个只有 settings 不同的候选目录得到同一个 `releaseId`；`shell/`、`schema/` 或某个捆绑目录改一个字节，得到不同的 id。

### 磁盘布局

```text
<root>/state.json                  指针 + 已安装 release + 候选 + 历史（一次原子替换）
<root>/releases/<releaseId>/       已安装内容，只写一次，内容寻址
<root>/candidates/<stageId>/       试过的那份副本，留作证据
<root>/shells.json                 壳候选记录（监督器）
```

`state.json` 把指针、它的审计记录和已安装集合放在同一个文件里，所以一次替换要么连同记录一起发布新世界，要么两者都不发布。加载时，指针指向一个不在 `releases` 里的 release 判 `store-corrupt`；解析不了或版本不对的文件在 `openReleaseStore` 就失败，不会当成“空世界”。

### 健康

`health(stageId, probe)` 跑两层，并把报告钉在 `releaseId` 上：

1. **结构检查**（存储自己做）：`release.json` 能解析、壳入口文件存在、三部分内容哈希重算后仍是暂存时的 id。暂存之后字节被改过的候选在这一层失败。
2. **运行时检查**（注入的探针）：宿主真的启动候选壳或候选客户端，报告它测到了什么。探针抛错记为 `failed`，消息写进 `runtime.reason`；没跑的探针是 `not-run`。

`promote()` 要求 `structural.ok && runtime.status === 'passed'`；`not-run` 的报告——`bootstrap()` 如实记录的就是这种，因为那时还没有东西在跑——永远不能放行切换。切换前会再算一次候选内容哈希，所以报告不能比它描述的那份字节活得更久。

### 切换顺序

`promote()` 先校验（actor、世界已 bootstrap、健康报告、内容身份）→ 把内容装到 `releases/<releaseId>/` 并复核 → schema 变了就快照被换下的数据 → 一次替换 `state.json`（指针 + `releases` + 历史记录）。校验失败什么都不写：拒绝不改变世界，也不留记录。校验之后的失败（安装、快照）写一条 `outcome: 'failed'` 的历史记录，带错误分类。

### 数据快照

schema 哈希是 release 身份的一部分，所以 `schema/` 不同的候选就是 schema 变更。切换它需要 `DataPlane`：

```text
plane.snapshot({ releaseId, schemaHash }) -> { id, files[{ path, hash, bytes }], … }
plane.restore(id)                          -> DataSnapshot   // 先逐文件校验
```

`createFileDataPlane` 把声明的 `include` 路径复制到 `<snapshotRoot>/<id>/files/…` 并写清单，`id` 由 release id、schema 哈希、范围列表和逐文件哈希派生。`restore` 先校验全部文件再动任何东西，然后整体替换声明的路径。settings 在构造时就被拒绝（`settings-in-snapshot`）——用户设置不是发布内容，不随回滚。声明的路径不存在是 `data-source-missing`，不是空快照。

### 回滚

`rollback({ actor, to? })` 默认回到世界被切过来之前的那个 release（`to` 可覆盖）。它先校验目标内容仍哈希到记录里的 id（否则 `release-content-corrupt`，指针不动）；schema 不同时，要求找到“把当前 release 切进来”那条记录上的快照。恢复发生在指针移动之前：先给要丢弃的数据做快照，再 `restore`，最后原子替换指针。`restore` 失败时指针不动，失败记录里点名持有被丢弃数据的快照——恢复态是明确的，不是静默的。

schema 相同时不动数据：新数据旧 release 也读得懂，退回去只会白丢已写的东西。

### 壳候选

`openCandidate({ medium, from, actor })` 暂存内容、跑健康检查、记下 `status: 'opening'` 与 `preservedReleaseId`。候选打开期间世界指针不动，所以用户正在用的壳继续跑当前 release。`candidateReady()` 挂上候选客户端（`'live'`）。`keep()` 切世界并返回 `closeClients`：除候选客户端之外所有接入的客户端。关掉它们是介质的事——关浏览器页、退候选进程、复位终端。`discard()` 与 `fail()` 结算候选，世界不动。

候选记录跨重启保留；接入的客户端不保留（浏览器页可能已经不在了）。`openReleaseSupervisor` 打开时，任何 `opening`/`live` 的候选按 `host-restart` 结算为 `discarded`，世界不动。

### host 与壳候选的边界

存储拥有候选“是什么”和切换“意味着什么”：内容身份、候选副本、健康结论、指针、数据快照、回滚、历史。壳拥有候选“怎么跑”：启动它、它自己的客户端上下文、哪些客户端 id 还在屏幕上、切换后要不要重载。`keep()` 以一份客户端 id 结束而不是替介质关掉它们；`rollback()` 只动指针，不重载任何东西。想让用户离开旧客户端的壳必须自己按这份名单动手。

介质联合是 `'web' | 'tui'`。`'app'` 被拒绝（`medium-unsupported`），因为这个仓库里没有 app 壳的实现物：它的进程模型、权限模型、关闭/重载方式都是未知，编一个出来只会让记录变成猜测。

## Further Exploration

- [`@new-harness/plugin`](../../plugin/plugin/README.md) — `computeContentHash`，本包复用它的目录哈希做内容身份。
- [`@new-harness/atomic-write`](../../util/atomic-write/README.md) — 指针/状态的替换与它的 Windows 重试语义。

## Model Experience

### What the model sees

什么也看不到。本包不注册工具，也不往提示里写东西；它是 release 与壳候选的宿主侧所有者。agent 只能通过替它调用 `stage()` 的宿主代码碰到它。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations

- **一个 root 一个写者。** 写操作在一个 `ReleaseStore` 内串行；没有跨进程锁，两个宿主共用一个 root 会交错。世界的唯一写者是宿主。
- **不 `fsync`。** 指针替换保证原子可见性，不保证崩溃持久性；崩溃可能回退这次 rename。
- **存储自己不启动壳。** 健康是结构检查加上注入探针测到的东西；探针只回报成功时，结论的可信度就等于探针本身。
- **候选试用共用数据根。** 内容隔离在 `candidates/<stageId>/`；数据隔离靠切换时用到的快照机制，不是每个候选一份数据副本。
- **只有目录快照。** `createFileDataPlane` 复制声明路径下的常规文件，拒绝符号链接，没有 git 历史、去重、压缩或保留策略；删掉快照目录会让跨 schema 回滚明确失败。
- **schema 相等是唯一的兼容判据。** 只差一个注释的两个 schema 哈希也算变更，需要快照与恢复；没有“增量兼容变更”的概念。
- **回滚是覆盖式恢复。** 声明在 `include` 里的路径整体替换；范围之外的文件既不碰也不记录。
- **被删掉的 release 目录不修。** 回滚与安装只校验内容并明确失败，不拿别的东西顶替。
- **`shells.json` 与 `state.json` 是两个文件。** 候选结算与指针切换之间崩溃会留下较早的那一份；存储的切换本身只动一个文件。

## Dev Note

指针和它的审计记录放在同一个文件里，因为两个文件没法一起替换：中间的崩溃会发布一个切换没有记录的世界，之后每个读方都得猜哪一边是真的。一次原子替换让“我在哪个世界”和“我怎么到这里的”成为同一个事实。

健康分两层，因为它们失败的原因不同，而只有一层能被伪造：哈希校验是存储自己的 I/O，运行时探针是唯一能知道壳起得来、画得出来的手段。报告钉在内容哈希上，避免旧报告给不同的字节背书。

介质联合只到 `web`/`tui`，因为候选的关闭/重载步骤属于介质，而这里没有 app 介质可供观察。
