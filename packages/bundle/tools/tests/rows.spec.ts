/**
 * tools 行 bundle 的契约测试：行集合与顺序、provider 行按序挂载、行 `config`
 * 覆盖 sandbox 的开关/文件访问级别/deny，以及 fs provider 行给出的读写面。
 *
 * 不起真实 harness、不调模型：Context 只装被挂的行，输入用固定的假
 * `BaseComposeInput`；目录用 mkdtemp 建、用完删。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { applyRows } from '@new-harness/profile'
import { DEFAULT_ROUTE } from '@new-harness/bundle-core'
import type { BaseComposeInput, HarnessOptions } from '@new-harness/bundle-core'
import { profileBundle, rows } from '../src/index.ts'

/**
 * 造一份最小组装输入。
 * @param cwd - 工作目录，也是各 provider 的根。
 * @param home - harness home；本包里只有占位用途。
 * @param options - 入口选项。
 * @returns 行共享的输入。
 */
function input(cwd: string, home: string, options: HarnessOptions = {}): BaseComposeInput {
  return {
    options,
    cwd,
    home,
    state: { route: DEFAULT_ROUTE, llmWarnings: [], plugins: [] },
  }
}

/**
 * 建一个临时目录。
 * @returns 目录绝对路径。
 */
async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'harness-bundle-tools-'))
}

/**
 * 按 id 取一行。
 * @param id - 行 id。
 * @returns 该行。
 */
function row(id: string) {
  const found = rows.find((candidate) => candidate.id === id)
  assert.ok(found, `缺少行 ${id}`)
  return found
}

test('1) 行集合、顺序与 profileBundle 声明', () => {
  assert.deepEqual(rows.map((entry) => entry.id), [
    'fs-provider',
    'fs-observation',
    'subprocess',
    'tool-fs',
    'tool-search',
    'tool-git',
    'jobs',
    'tasks',
    'workflow',
    'workspace-snapshot',
    'agent-messages',
    'todo',
    'ask-user',
    'skills',
    'mcp',
    'lsp',
    'session-tools',
    'memory',
    'web',
    'browser',
    'tool-browser',
    'sandbox',
    'shell-provider',
    'tool-shell',
  ])
  assert.equal(profileBundle.id, '@new-harness/bundle-tools')
  assert.equal(profileBundle.rows, rows)
  assert.equal(profileBundle.sessionRows, undefined)
  assert.equal(Object.isFrozen(rows), true)
})

test('2) provider 行按顺序挂载，dispose 后逐个卸载', async () => {
  const cwd = await tempDir()
  const home = await tempDir()
  const ctx = new Context()
  try {
    const providers = rows.filter((entry) => (
      entry.id === 'fs-provider'
      || entry.id === 'fs-observation'
      || entry.id === 'subprocess'
      || entry.id === 'sandbox'
    ))
    await applyRows(ctx, providers, input(cwd, home))
    for (const name of ['fs', 'fsObservation', 'subprocess', 'sandbox']) {
      assert.notEqual(ctx.get(name), undefined, `${name} 应已挂上`)
    }
    await ctx.fiber.dispose()
    for (const name of ['fs', 'fsObservation', 'subprocess', 'sandbox']) {
      assert.equal(ctx.get(name), undefined, `${name} 应随 context 卸载`)
    }
  } finally {
    await rm(cwd, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

test('3) sandbox 行 config.enabled=false 压过 options.sandbox', async () => {
  const cwd = await tempDir()
  const home = await tempDir()
  const ctx = new Context()
  try {
    await row('sandbox').mount(ctx, input(cwd, home, { sandbox: true }), { enabled: false })
    assert.equal(ctx.get('sandbox'), undefined)
  } finally {
    await ctx.fiber.dispose()
    await rm(cwd, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

test('4) sandbox 行 config.kind 覆盖 options.sandbox=false', async () => {
  const cwd = await tempDir()
  const home = await tempDir()
  const ctx = new Context()
  try {
    await row('sandbox').mount(ctx, input(cwd, home, { sandbox: false }), { kind: 'local' })
    const sandbox = ctx.get('sandbox')!
    assert.notEqual(sandbox, undefined)
    assert.deepEqual(
      await sandbox.prepare({ command: 'echo ok', cwd }),
      { command: 'echo ok', cwd },
    )
  } finally {
    await ctx.fiber.dispose()
    await rm(cwd, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

test('5) sandbox 行 config.deny 压过 options.sandboxDeny，没写时回落到选项', async () => {
  const cwd = await tempDir()
  const home = await tempDir()

  const fromConfig = new Context()
  try {
    await row('sandbox').mount(fromConfig, input(cwd, home, { sandboxDeny: ['keep '] }), {
      deny: ['blocked '],
    })
    const sandbox = fromConfig.get('sandbox')!
    await assert.rejects(() => sandbox.prepare({ command: 'run blocked now', cwd }), /denied by sandbox/)
    // 行 config 是整行替换：选项里的 deny 不再生效。
    assert.equal((await sandbox.prepare({ command: 'run keep now', cwd })).command, 'run keep now')
  } finally {
    await fromConfig.fiber.dispose()
  }

  const fromOptions = new Context()
  try {
    await row('sandbox').mount(fromOptions, input(cwd, home, { sandboxDeny: ['keep '] }), undefined)
    const sandbox = fromOptions.get('sandbox')!
    await assert.rejects(() => sandbox.prepare({ command: 'run keep now', cwd }), /denied by sandbox/)
  } finally {
    await fromOptions.fiber.dispose()
    await rm(cwd, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

test('6) fs-provider 行把可读写的 fs 挂到 ctx', async () => {
  const cwd = await tempDir()
  const home = await tempDir()
  const ctx = new Context()
  try {
    await row('fs-provider').mount(ctx, input(cwd, home))
    const fs = ctx.get('fs')!
    assert.notEqual(fs, undefined)
    await fs.write(join(cwd, 'a.txt'), new TextEncoder().encode('hello'))
    assert.equal(await readFile(join(cwd, 'a.txt'), 'utf8'), 'hello')
    const bytes = await fs.read(join(cwd, 'a.txt'), 1024)
    assert.equal(new TextDecoder().decode(bytes), 'hello')
    const entries = await fs.list(cwd)
    assert.deepEqual(entries.map((entry: { name: string }) => entry.name), ['a.txt'])
    const stat = await fs.stat(join(cwd, 'a.txt'))
    assert.equal(stat.isFile, true)
    // 外部写入的文件也能列出来：行挂的是真实 provider，不是内存替身。
    await writeFile(join(cwd, 'b.txt'), 'plain', 'utf8')
    assert.deepEqual((await fs.list(cwd)).map((entry: { name: string }) => entry.name), ['a.txt', 'b.txt'])
  } finally {
    await ctx.fiber.dispose()
    await rm(cwd, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

// windows-low provider 构造时会打 ACL 标签，只能在 Windows 上验。
test('7) windows-low 后端的 deny 接线：行 config 与 preset 兜底都生效', { skip: process.platform !== 'win32' }, async () => {
  const cwd = await tempDir()
  const home = await tempDir()
  try {
    const fromConfig = new Context()
    try {
      await row('sandbox').mount(fromConfig, input(cwd, home), { kind: 'windows-low', deny: ['blocked '] })
      const sandbox = fromConfig.get('sandbox')!
      await assert.rejects(() => sandbox.prepare({ command: 'run blocked now', cwd }), /denied by sandbox/)
      assert.equal((await sandbox.prepare({ command: 'run ok now', cwd })).command, 'run ok now')
    } finally {
      await fromConfig.fiber.dispose()
    }

    // 行 config 没写 deny 时用 preset 的 sandboxDeny：低完整性只限制写，
    // 命令护栏不能因为换了后端就整条失效。
    const fromPreset = new Context()
    try {
      const presetInput = input(cwd, home)
      Object.assign(presetInput.state, { preset: { sandboxDeny: ['curl '] } })
      await row('sandbox').mount(fromPreset, presetInput, { kind: 'windows-low' })
      const sandbox = fromPreset.get('sandbox')!
      await assert.rejects(() => sandbox.prepare({ command: 'curl example.com', cwd }), /denied by sandbox/)
    } finally {
      await fromPreset.fiber.dispose()
    }
  } finally {
    await rm(cwd, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

test('8) sandbox 行 kind os：danger 挂 full-access，Windows 上 read-only 挂 OS runner', async () => {
  const cwd = await tempDir()
  const home = await tempDir()
  try {
    const fullCtx = new Context()
    try {
      await row('sandbox').mount(fullCtx, input(cwd, home), { kind: 'os', access: 'danger-full-access' })
      const prepared = await fullCtx.get('sandbox')!.prepare({ command: 'echo ok', cwd })
      assert.equal(prepared.command, 'echo ok')
      assert.equal(prepared.access, 'danger-full-access')
      assert.equal(prepared.enforcement, 'full')
    } finally {
      await fullCtx.fiber.dispose()
    }

    if (process.platform === 'win32') {
      const readOnlyCtx = new Context()
      try {
        await row('sandbox').mount(readOnlyCtx, input(cwd, home), { kind: 'os', access: 'read-only' })
        const prepared = await readOnlyCtx.get('sandbox')!.prepare({ command: 'echo ok', cwd })
        assert.equal(prepared.access, 'read-only')
        assert.equal(prepared.enforcement, 'partial')
        assert.match(prepared.command, /sandbox-run\.ps1/)
      } finally {
        await readOnlyCtx.fiber.dispose()
      }
    } else if (process.platform === 'linux' || process.platform === 'darwin') {
      // 找不到 runner 时 prepare 必须失败关闭，而不是返回未限制命令。
      const osCtx = new Context()
      try {
        await row('sandbox').mount(osCtx, input(cwd, home), { kind: 'os', access: 'read-only' })
        const sandbox = osCtx.get('sandbox')!
        const prepared = await sandbox.prepare({ command: 'echo ok', cwd })
        assert.equal(prepared.access, 'read-only')
        assert.equal(prepared.enforcement, 'full')
      } catch (error) {
        assert.match(String(error), /SANDBOX_UNAVAILABLE|no sandbox backend/)
      } finally {
        await osCtx.fiber.dispose()
      }
    }
  } finally {
    await rm(cwd, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})


test('10) tool-browser 在缺少 browser provider 时跳过，不抛错；有 provider 时声明工具', async () => {
  const cwd = await tempDir()
  const home = await tempDir()
  try {
    // provider 被单独禁用：工具行静默跳过，harness 仍可组装。
    const withoutProvider = new Context()
    await withoutProvider.use(ToolRegistry)
    await row('tool-browser').mount(withoutProvider, input(cwd, home), undefined)
    const skipped = withoutProvider.tools.schemas().map((schema) => schema.name)
    assert.equal(skipped.includes('browser_open'), false)
    assert.equal(skipped.includes('browser_screenshot'), false)
    await withoutProvider.fiber.dispose()

    // 正常顺序：先 provider 再工具行，两个工具都出现。
    const withProvider = new Context()
    await withProvider.use(ToolRegistry)
    await row('browser').mount(withProvider, input(cwd, home), undefined)
    await row('tool-browser').mount(withProvider, input(cwd, home), undefined)
    const names = withProvider.tools.schemas().map((schema) => schema.name)
    assert.equal(names.includes('browser_open'), true)
    assert.equal(names.includes('browser_screenshot'), true)
    await withProvider.fiber.dispose()
  } finally {
    await rm(cwd, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})