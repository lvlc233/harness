/**
 * 命令的契约测试：加载、front matter、$ARGUMENTS 展开、无占位符追加与查找。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expandCommand, findCommand, loadCommands } from '../src/index.ts'

/**
 * 建一个命令目录。
 * @returns home 目录。
 */
async function home() {
  const dir = await mkdtemp(join(tmpdir(), 'harness-command-'))
  await mkdir(join(dir, 'commands'))
  await writeFile(join(dir, 'commands', 'review.md'), '---\ndescription: Review code\n---\nReview $ARGUMENTS carefully.\n', 'utf8')
  await writeFile(join(dir, 'commands', 'plan.md'), 'Make a plan.\n', 'utf8')
  await writeFile(join(dir, 'commands', 'empty.md'), '   \n', 'utf8')
  await writeFile(join(dir, 'commands', 'ignore.txt'), 'no\n', 'utf8')
  return dir
}

test('1) 加载命令与 front matter', async () => {
  const dir = await home()
  const commands = await loadCommands(dir)
  assert.deepEqual(commands.map((command) => command.name), ['plan', 'review'])
  const review = commands.find((command) => command.name === 'review')
  assert.equal(review?.description, 'Review code')
  assert.match(review?.template ?? '', /Review \$ARGUMENTS/)
})

test('2) $ARGUMENTS 展开与无占位符追加', async () => {
  const dir = await home()
  const commands = await loadCommands(dir)
  const review = findCommand(commands, 'review')
  const plan = findCommand(commands, 'plan')
  assert.ok(review)
  assert.ok(plan)
  assert.equal(expandCommand(review, 'src/a.ts'), 'Review src/a.ts carefully.')
  assert.equal(expandCommand(plan, 'today'), 'Make a plan.\n\ntoday')
  assert.equal(expandCommand(plan, ''), 'Make a plan.')
})

test('3) 目录不存在时为空', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-command-empty-'))
  assert.deepEqual(await loadCommands(dir), [])
})
