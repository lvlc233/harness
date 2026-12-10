/**
 * `removeLinkedTree()`：删除目录树时不跟随 junction。
 *
 * 候选 worktree 与 release artifact 的 `node_modules` 都是指向 live
 * `node_modules` 的 junction；递归删除如果跟随链接，删掉的是 live 依赖。
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { mkdtemp as mkdtempAsync } from 'node:fs/promises'
import { removeLinkedTree } from '../src/links.ts'

test('removeLinkedTree deletes the tree but leaves junction targets intact', async () => {
  const base = await mkdtemp(join(tmpdir(), 'links-'))
  try {
    const target = join(base, 'live-modules')
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'keep.txt'), 'keep\n', 'utf8')
    const tree = join(base, 'candidate')
    await mkdir(join(tree, 'src'), { recursive: true })
    await writeFile(join(tree, 'src', 'index.ts'), 'export {}\n', 'utf8')
    await symlink(target, join(tree, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
    await removeLinkedTree(tree)
    assert.equal(existsSync(tree), false)
    assert.equal(await readFile(join(target, 'keep.txt'), 'utf8'), 'keep\n')
  } finally {
    await removeLinkedTree(base)
  }
})

test('removeLinkedTree is idempotent for a missing path', async () => {
  const base = await mkdtempAsync(join(tmpdir(), 'links-missing-'))
  try {
    await removeLinkedTree(join(base, 'nope'))
  } finally {
    await removeLinkedTree(base)
  }
})
