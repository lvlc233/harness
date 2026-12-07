/**
 * git 工具的契约测试：状态、diff、log 与路径逃逸。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { mountGitTools } from '../src/index.ts'

/**
 * 建一个有一次提交、随后修改过文件的仓库。
 * @returns 仓库目录。
 */
async function repo() {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-git-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' })
  git('init')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  await writeFile(join(cwd, 'a.txt'), 'original\n', 'utf8')
  git('add', 'a.txt')
  git('commit', '-m', 'initial commit')
  await writeFile(join(cwd, 'a.txt'), 'changed\n', 'utf8')
  return cwd
}

/**
 * 挂载工具并返回执行器。
 * @param cwd - 仓库目录。
 * @returns context 与执行器。
 */
async function boot(cwd: string) {
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  mountGitTools(ctx, { cwd })
  const run = async (name: string, input: unknown = {}) => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name, arguments: JSON.stringify(input) },
    ])
    return execution.results[0]!
  }
  return { ctx, run }
}

test('1) git_status 显示修改，git_diff 显示内容', async () => {
  const cwd = await repo()
  const { ctx, run } = await boot(cwd)
  const status = await run('git_status')
  assert.equal(status.isError, false)
  assert.match(status.content, /a\.txt/)

  const diff = await run('git_diff')
  assert.equal(diff.isError, false)
  assert.match(diff.content, /-original/)
  assert.match(diff.content, /\+changed/)
  await ctx.fiber.dispose()
})

test('2) git_log 显示提交', async () => {
  const cwd = await repo()
  const { ctx, run } = await boot(cwd)
  const log = await run('git_log', { limit: 3 })
  assert.equal(log.isError, false)
  assert.match(log.content, /initial commit/)
  await ctx.fiber.dispose()
})

test('3) diff 路径逃出工作目录被拒绝', async () => {
  const cwd = await repo()
  const { ctx, run } = await boot(cwd)
  const diff = await run('git_diff', { path: '../outside.txt' })
  assert.equal(diff.isError, true)
  assert.match(diff.content, /escapes the working directory/)
  await ctx.fiber.dispose()
})

test('4) 输出超过 maxBuffer 时报错，不伪装成 exit 0', async () => {
  const cwd = await repo()
  // 2 MiB 的 diff 超过 execFile 的 1 MiB maxBuffer；旧实现会把它折成 exit 0。
  const huge = 'x'.repeat(2 * 1024 * 1024)
  await writeFile(join(cwd, 'huge.txt'), huge, 'utf8')
  execFileSync('git', ['add', 'huge.txt'], { cwd, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'huge'], { cwd, stdio: 'ignore' })
  await writeFile(join(cwd, 'huge.txt'), `${huge}y`, 'utf8')

  const { ctx, run } = await boot(cwd)
  const diff = await run('git_diff')
  assert.equal(diff.isError, true)
  assert.doesNotMatch(diff.content, /^exit 0/)
  await ctx.fiber.dispose()
})
