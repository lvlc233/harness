/**
 * 安全删除一棵可能含 junction/symlink 的目录树。
 *
 * Windows 的 junction 在 `rm(path, { recursive: true })` 下会被跟随，删掉的是
 * 链接目标而不是链接本身——候选 worktree 的 `node_modules` 与 release artifact
 * 的依赖层都是指向 live `node_modules` 的 junction，直接用递归删除会把 live
 * 依赖一起删掉。这里逐项 `lstat`：链接只 `unlink` 链接本身，目录递归后再 `rmdir`。
 *
 * 路径不存在视为已删除（幂等）；其它 I/O 错误原样抛出。
 *
 * @module @new-harness/supervisor/links
 */

import { lstat, readdir, rmdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * 删除 `path`，不跟随 junction/symlink。
 * @param path - 要删除的路径。
 * @returns 完成时 resolve。
 */
export async function removeLinkedTree(path: string): Promise<void> {
  const info = await lstat(path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (info === undefined) return
  // junction 在 Windows 上也是 symbolink：只删链接，目标原样留着。
  if (info.isSymbolicLink()) {
    await unlink(path)
    return
  }
  if (info.isDirectory()) {
    const entries = await readdir(path).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    })
    for (const entry of entries) await removeLinkedTree(join(path, entry))
    await rmdir(path)
    return
  }
  await unlink(path)
}
