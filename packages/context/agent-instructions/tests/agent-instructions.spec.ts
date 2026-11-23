/**
 * agent-instructions 的契约测试：祖先顺序、格式、缺失与大小限制。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatInstructions, loadInstructions } from '../src/index.ts'

/**
 * 建 root/child 两层目录。
 * @returns 两个目录。
 */
async function tree() {
  const root = await mkdtemp(join(tmpdir(), 'harness-instr-'))
  const child = join(root, 'sub')
  await mkdir(child)
  return { root, child }
}

test('1) 从远到近读取祖先与工作目录的 AGENTS.md', async () => {
  const { root, child } = await tree()
  await writeFile(join(root, 'AGENTS.md'), 'root rules\n', 'utf8')
  await writeFile(join(child, 'AGENTS.md'), 'child rules\n', 'utf8')
  const files = await loadInstructions(child)
  assert.deepEqual(files.map((file) => file.content), ['root rules', 'child rules'])
  const text = formatInstructions(files)
  assert.match(text, /# Instructions from .*AGENTS\.md/)
  assert.match(text, /root rules/)
  assert.match(text, /child rules/)
})

test('2) 没有 AGENTS.md 时返回空数组', async () => {
  const { child } = await tree()
  assert.deepEqual(await loadInstructions(child), [])
})

test('3) 超过单文件上限的文件被跳过', async () => {
  const { child } = await tree()
  await writeFile(join(child, 'AGENTS.md'), 'x'.repeat(100), 'utf8')
  assert.deepEqual(await loadInstructions(child, { maxFileBytes: 50 }), [])
})

test('4) maxDepth 限制向上层数', async () => {
  const { root, child } = await tree()
  await writeFile(join(root, 'AGENTS.md'), 'root\n', 'utf8')
  const files = await loadInstructions(child, { maxDepth: 0 })
  assert.deepEqual(files, [])
})
