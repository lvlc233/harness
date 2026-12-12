---
description: "原子文件替换与跨进程写锁：同目录临时文件 + rename、符号链接安全、Windows 瞬时错误有界重试、死 PID 锁接管。"
kind: "package-library"
---

# @new-harness/atomic-write

[English](README.md) | 中文

## Summary

`@new-harness/atomic-write` 提供两个文件系统原语：`writeFileAtomic()` 用同目录随机临时文件 + rename 替换完整内容（读方只会看到旧内容或完整新内容，临时路径上预埋的符号链接不会被跟随），以及 `withFileLock()` 跨进程写锁（`<path>.lock` 记录 PID，竞争者指数退避，超时明确报错，只接管已退出 PID 的锁）。它不 `fsync`：保证替换的原子可见性，不保证崩溃持久性。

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
import { withFileLock, writeFileAtomic } from '@new-harness/atomic-write'

await writeFileAtomic('/home/u/.harness/sessions/s.meta.json', text, { permissions: 0o644 })

await withFileLock('/home/u/.harness/plugins.json', { waitMs: 2_000 }, async () => {
  const previous = await readCurrent()
  await writeFileAtomic('/home/u/.harness/plugins.json', render(previous), { permissions: 0o644 })
})
```

- `writeFileAtomic(path, data, { permissions })`：`data` 接受字符串或 `Uint8Array`（含 Buffer）；`permissions` 必填（0–0o777），让权限决策在每个调用点可见；父目录不存在时按需创建。
- `withFileLock(path, { waitMs? }, fn)`：锁文件是 `<path>.lock`（内容 `<pid>\n`）；`waitMs` 默认 2000；父目录必须已存在，否则在运行 `fn` 前报错；`fn` 抛错也会释放自己持有的锁。

## Understand the implementation

### 写入路径

`writeFileAtomic` 先以 `open(temp, 'wx', permissions)` 独占创建随机后缀的同目录临时文件：`wx` 让预先埋在可猜路径上的符号链接无法被跟随，同目录保证 rename 不跨文件系统。写入完成后 `rename(temp, path)`；POSIX 上替换目标位置的符号链接本身而不写穿它。Windows 的 `EACCES`/`EBUSY`/`EPERM` 按 10ms 起步、单次上限 100ms、最多 12 次指数退避重试同一份完整临时文件（总等待约 1 秒）；最终失败时在 `finally` 清理临时文件，目标保持原样。

### 锁路径

`withFileLock` 用 `open(lockPath, 'wx', 0o600)` 原子创建锁并写入当前 PID。竞争（`EEXIST`；Windows 上确认锁文件存在的 `EPERM`）按指数退避（上限 250ms）等待，到 `waitMs` 抛 `file lock timeout ... (held by pid N)`。

只有一种接管：读到形状正确、且 `process.kill(pid, 0)` 返回 `ESRCH` 的 PID 时，重新读一次锁确认记录未变、再探测一次仍是死进程，才 `unlink` 锁并立即重试。记录为空/损坏、PID 是自己、PID 存活或 `EPERM`（存在但不可探测）都只等待，不删除。释放时再读一次内容，只有仍是自己的 PID 才删除，避免误删后继者的锁。释放与接管的 `unlink` 失败都会抛（接管路径抛 `stale file lock removal failed`，指出持有者 PID 已不在）：锁留在盘上而持有者又活着时，之后任何进程都会当成活锁等到超时，把它吞掉等于把这个目录永久锁死。`fn` 抛错且释放也失败时抛 `AggregateError`，两个原因都在。

## Further Exploration

- [`@new-harness/session-persistence-jsonl`](../../session/persistence-jsonl/README.md)——会话头 `updateMeta` 的原子替换与锁。
- [`@new-harness/plugin`](../../plugin/plugin/README.md)——`plugins.json` 禁用列表的读-改-写。

## Model Experience

### What the model sees

无：这是宿主文件系统原语，不注册工具、不进入请求。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations

- **不保证崩溃持久性。** 不对文件或父目录 `fsync`；崩溃后可能看到 rename 被回退。原子性只覆盖可见内容，不覆盖掉电后的持久性。
- **调用方提供完整内容。** 不支持流式写入；内存要放得下整份数据。
- **锁只协调写方。** 读取方不取锁；若某个写方绕过 `withFileLock`，本包无法阻止覆盖。
- **锁记录损坏需要人工处理。** 空/坏记录或 PID 被存活进程复用时不会被接管，后续写方超时失败；确认没有持有者后由操作者删除锁文件。
- **单机单 PID 命名空间。** 多主机通过网络文件系统共享同一文件时，`process.kill(pid, 0)` 探测不可靠，可能误判为已退出。
- **接管存在竞态窗口。** 两个竞争者可能同时判定持有者已退出；两者都删除并重新 `wx` 时只有一个成功，另一个继续等待，因此不会同时进入临界区，但会多一次退避。
- **不拒绝目标路径本身是符号链接。** rename 会替换该链接而不是写穿它；需要“目标不得是链接”的调用方应在调用前自行 `lstat`。

## Dev Note

原子替换负责“交换”，写锁负责“跨进程排序”。接缝选在会话头更新与 `plugins.json` 禁用列表上，因为它们是典型的读-合并-写循环；只接原子写而不接锁，两个进程仍会用陈旧快照互相覆盖。Windows 的重试只包 rename，不重新写临时文件，避免半写状态。
