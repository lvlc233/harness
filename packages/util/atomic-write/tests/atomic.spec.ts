/**
 * 原子写的契约测试：完整替换、字节数组、目标符号链接不写穿、
 * 替换失败清理临时文件与目录不可作为目标。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { writeFileAtomic } from '../src/index.ts'

/**
 * 建一个临时目录。
 * @returns 目录路径。
 */
async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'harness-atomic-'))
}

test('1) 替换后读取方只看到完整的新内容', async () => {
  const dir = await tempDir()
  const file = join(dir, 'data.txt')
  await writeFile(file, 'old\n', 'utf8')
  await writeFileAtomic(file, 'new-content-'.repeat(1000), { permissions: 0o600 })
  const text = await readFile(file, 'utf8')
  assert.equal(text, 'new-content-'.repeat(1000))
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('.tmp-')), [])
})

test('2) 接受 Uint8Array 并按 permissions 创建新 inode', async () => {
  const dir = await tempDir()
  const file = join(dir, 'bytes.bin')
  await writeFileAtomic(file, new Uint8Array([1, 2, 3, 4]), { permissions: 0o640 })
  assert.deepEqual([...await readFile(file)], [1, 2, 3, 4])
  if (process.platform !== 'win32') {
    const permissions = (await stat(file)).mode & 0o777
    assert.equal(permissions, 0o640)
  }
})

test('3) 目标符号链接被替换，链接指向的文件不被写穿', async (t) => {
  const dir = await tempDir()
  const victim = join(dir, 'victim.txt')
  const target = join(dir, 'target.txt')
  await writeFile(victim, 'victim', 'utf8')
  try {
    await symlink(victim, target)
  } catch (error) {
    // Windows 上创建符号链接可能需要额外权限：跳过而不是把平台差异算成失败。
    t.skip(`cannot create symlink: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  await writeFileAtomic(target, 'replaced', { permissions: 0o600 })
  assert.equal(await readFile(victim, 'utf8'), 'victim')
  assert.equal(await readFile(target, 'utf8'), 'replaced')
  assert.equal((await stat(target)).isSymbolicLink(), false)
})

test('4) 目标不可替换时失败且清理临时文件', async () => {
  const dir = await tempDir()
  const target = join(dir, 'directory-target')
  await (await import('node:fs/promises')).mkdir(target)
  await assert.rejects(() => writeFileAtomic(target, 'x', { permissions: 0o600 }))
  assert.deepEqual(
    (await readdir(dir)).filter((name) => name.startsWith(`.${basename(target)}.tmp-`)),
    [],
  )
  assert.equal((await stat(target)).isDirectory(), true)
})

test('5) 父目录按需创建；非法 permissions 在写之前拒绝', async () => {
  const dir = await tempDir()
  const nested = join(dir, 'a', 'b', 'c.txt')
  await writeFileAtomic(nested, 'ok', { permissions: 0o600 })
  assert.equal(await readFile(nested, 'utf8'), 'ok')
  await assert.rejects(() => writeFileAtomic(nested, 'x', { permissions: 0o1000 }), /permissions must be an integer/)
})
