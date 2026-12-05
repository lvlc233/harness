/**
 * V7 独立验收：插件包管理。
 *
 * 断言真实目录、真实 entry `import()`、工具注册、plugins.json 与 HTTP 状态；
 * 不 mock loader。每个用例使用自己的 mkdtemp，finally 释放 host/服务并删除目录。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { PluginHost } from '@new-harness/plugin'
import { startWebHost } from '@new-harness/web'

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))

type PluginManifest = {
  name: string
  version: string
  entry: string
  description?: string
  dependencies?: Record<string, string>
  permissions: { tools: string[] }
  [extra: string]: unknown
}

/** 生成真实入口模块：apply() 期间注册给定的每个工具。 */
function entrySource(toolNames: string[]): string {
  const declarations = toolNames
    .map(
      (name) => `  ctx.tools.declare({
    name: ${JSON.stringify(name)},
    description: ${JSON.stringify(name)},
    parameters: { type: 'object', properties: {} },
    execute() { return { content: ${JSON.stringify(name)} } }
  })`,
    )
    .join('\n')
  return `export function apply(ctx) {\n${declarations}\n}\n`
}

type WritePluginOptions = {
  /** manifest.entry 指向的文件；默认与 entry 一致，坏清单用例可指定安全落点。 */
  entryFile?: string
  /** 实际落盘的入口代码，默认注册 permissions.tools。 */
  tools?: string[]
}

async function writePlugin(
  home: string,
  dirName: string,
  manifest: PluginManifest,
  options: WritePluginOptions = {},
): Promise<string> {
  const dir = join(home, 'plugins', dirName)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2))
  const entryFile = options.entryFile ?? manifest.entry
  await writeFile(join(dir, entryFile), entrySource(options.tools ?? manifest.permissions.tools))
  return dir
}

async function makeHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'dsh-plugin-accept-'))
}

async function withHost(
  home: string,
  run: (host: PluginHost, ctx: Context) => Promise<void>,
): Promise<void> {
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  const host = new PluginHost(ctx, { home })
  try {
    await run(host, ctx)
  } finally {
    await host.dispose()
    await rm(home, { recursive: true, force: true })
  }
}

function rowOf(host: PluginHost, name: string) {
  const row = host.list().find((entry) => entry.name === name)
  assert.ok(row, `expected a plugin row for "${name}"`)
  return row
}

function toolNames(ctx: Context): string[] {
  return ctx.tools.schemas().map((schema) => schema.name)
}

async function disabledList(home: string): Promise<string[]> {
  const path = join(home, 'plugins.json')
  if (!existsSync(path)) return []
  const parsed = JSON.parse(await readFile(path, 'utf8')) as { disabled?: string[] }
  return parsed.disabled ?? []
}

/** 真实入口复制到 <home>/src-*，供 install 使用。 */
async function makeSourceDir(
  home: string,
  dirName: string,
  manifest: PluginManifest,
): Promise<string> {
  const dir = join(home, dirName)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2))
  await writeFile(join(dir, 'index.mjs'), entrySource(manifest.permissions.tools))
  return dir
}

function baseManifest(name: string, extra: Partial<PluginManifest> = {}): PluginManifest {
  return {
    name,
    version: '1.0.0',
    entry: 'index.mjs',
    permissions: { tools: [`${name}_tool`] },
    ...extra,
  }
}

test('loads dependencies in order, registers tools, and recovers after reinstall', async () => {
  const home = await makeHome()
  await writePlugin(home, 'a', baseManifest('a'))
  await writePlugin(home, 'b', baseManifest('b', { dependencies: { a: '^1.0.0' } }))
  const sourceA = await makeSourceDir(home, 'source-a', baseManifest('a'))

  await withHost(home, async (host, ctx) => {
    await host.load()

    assert.deepEqual(
      host.list().map((row) => row.name),
      ['a', 'b'],
      'manifest packages load in dependency order',
    )
    assert.equal(rowOf(host, 'a').status, 'loaded')
    assert.equal(rowOf(host, 'b').status, 'loaded')
    assert.deepEqual(toolNames(ctx).sort(), ['a_tool', 'b_tool'])

    const execution = await ctx.tools.execute([
      { callId: 'call-a', name: 'a_tool', arguments: '{}' },
      { callId: 'call-b', name: 'b_tool', arguments: '{}' },
    ])
    assert.equal(execution.results.find((result) => result.callId === 'call-a')?.content, 'a_tool')
    assert.equal(execution.results.find((result) => result.callId === 'call-b')?.content, 'b_tool')

    assert.equal(await host.remove('a'), true)
    const blocked = rowOf(host, 'b')
    assert.equal(blocked.status, 'blocked')
    assert.match(blocked.error ?? '', /missing|depend/i)
    assert.deepEqual(toolNames(ctx), [], 'removing a dependency withdraws dependent tools')

    const executionAfterRemove = await ctx.tools.execute([
      { callId: 'call-b2', name: 'b_tool', arguments: '{}' },
    ])
    assert.equal(executionAfterRemove.results[0]?.isError, true)

    await host.install(sourceA)
    assert.equal(rowOf(host, 'a').status, 'loaded')
    assert.equal(rowOf(host, 'b').status, 'loaded')
    assert.deepEqual(toolNames(ctx).sort(), ['a_tool', 'b_tool'])
  })
})

test('marks a plugin blocked when its dependency is missing', async () => {
  const home = await makeHome()
  await writePlugin(home, 'orphan', baseManifest('orphan', { dependencies: { ghost: '*' } }))

  await withHost(home, async (host, ctx) => {
    await host.load()
    const row = rowOf(host, 'orphan')
    assert.equal(row.status, 'blocked')
    assert.match(row.error ?? '', /missing plugin "ghost"/)
    assert.deepEqual(toolNames(ctx), [], 'blocked plugin tools are not registered')
  })
})

test('marks a plugin failed when a dependency version range is not satisfied', async () => {
  const home = await makeHome()
  await writePlugin(home, 'a', baseManifest('a'))
  await writePlugin(home, 'needs-v2', baseManifest('needs-v2', { dependencies: { a: '^2.0.0' } }))

  await withHost(home, async (host, ctx) => {
    await host.load()
    assert.equal(rowOf(host, 'a').status, 'loaded')
    const row = rowOf(host, 'needs-v2')
    assert.notEqual(row.status, 'loaded')
    assert.match(row.error ?? '', /requires "a" \^2\.0\.0, but 1\.0\.0 is installed/)
    assert.deepEqual(toolNames(ctx), ['a_tool'])
  })
})

test('accepts exact, tilde, caret and comparison ranges but rejects ||', async () => {
  const home = await makeHome()
  await writePlugin(home, 'a', baseManifest('a'))
  await writePlugin(home, 'exact', baseManifest('exact', { dependencies: { a: '1.0.0' } }))
  await writePlugin(home, 'tilde', baseManifest('tilde', { dependencies: { a: '~1.0.0' } }))
  await writePlugin(home, 'caret', baseManifest('caret', { dependencies: { a: '^1.0.0' } }))
  await writePlugin(home, 'range', baseManifest('range', { dependencies: { a: '>=1.0.0 <2.0.0' } }))
  await writePlugin(home, 'either', baseManifest('either', { dependencies: { a: '^1.0.0 || ^2.0.0' } }))

  await withHost(home, async (host) => {
    await host.load()
    for (const name of ['exact', 'tilde', 'caret', 'range']) {
      assert.equal(rowOf(host, name).status, 'loaded', `${name} range must resolve`)
    }
    const rejected = rowOf(host, 'either')
    assert.equal(rejected.status, 'failed')
    assert.match(rejected.error ?? '', /invalid version range/)
  })
})

test('rejects dependency cycles with an explicit load error', async () => {
  const home = await makeHome()
  await writePlugin(home, 'p', baseManifest('p', { dependencies: { q: '*' } }))
  await writePlugin(home, 'q', baseManifest('q', { dependencies: { p: '*' } }))

  await withHost(home, async (host) => {
    await host.load()
    for (const name of ['p', 'q']) {
      const row = rowOf(host, name)
      assert.equal(row.status, 'failed')
      assert.match(row.error ?? '', /dependency cycle/)
    }
  })
})

test('rejects a manifest whose name does not match its directory', async () => {
  const home = await makeHome()
  await writePlugin(home, 'alpha', baseManifest('beta'))

  await withHost(home, async (host) => {
    await host.load()
    const row = rowOf(host, 'alpha')
    assert.equal(row.status, 'failed')
    assert.match(row.error ?? '', /"name" is "beta" but the package directory is "alpha"/)
  })
})

test('rejects an entry path that escapes the package directory', async () => {
  const home = await makeHome()
  await writePlugin(
    home,
    'escape',
    baseManifest('escape', { entry: '../outside.mjs' }),
    { entryFile: 'placeholder.mjs', tools: [] },
  )

  await withHost(home, async (host) => {
    await host.load()
    const row = rowOf(host, 'escape')
    assert.equal(row.status, 'failed')
    assert.match(row.error ?? '', /"entry" must stay inside the package directory/)
  })
})

test('rejects unknown manifest fields instead of silently accepting them', async () => {
  const home = await makeHome()
  await writePlugin(home, 'typo', baseManifest('typo', { unexpectedKey: true }))

  await withHost(home, async (host) => {
    await host.load()
    const row = rowOf(host, 'typo')
    assert.equal(row.status, 'failed', 'a manifest with an unknown field must not load')
    assert.match(row.error ?? '', /unknown|unexpected/i)
  })
})

test('fails permission mismatches in both directions and withdraws registered tools', async () => {
  const home = await makeHome()
  await writePlugin(home, 'extra-tool', {
    ...baseManifest('extra-tool'),
    permissions: { tools: ['extra_tool'] },
  }, { tools: ['extra_tool', 'undeclared_tool'] })
  await writePlugin(home, 'missing-tool', {
    ...baseManifest('missing-tool'),
    permissions: { tools: ['missing_tool', 'never_registered'] },
  }, { tools: ['missing_tool'] })

  await withHost(home, async (host, ctx) => {
    await host.load()

    const extra = rowOf(host, 'extra-tool')
    assert.equal(extra.status, 'failed')
    assert.match(extra.error ?? '', /registered but not declared: undeclared_tool/)

    const missing = rowOf(host, 'missing-tool')
    assert.equal(missing.status, 'failed')
    assert.match(missing.error ?? '', /declared but not registered: never_registered/)

    assert.deepEqual(toolNames(ctx), [], 'permission failure withdraws every tool the plugin registered')
  })
})

test('blocks enable when a dependency is disabled, and recovers in dependency order', async () => {
  const home = await makeHome()
  await writePlugin(home, 'a', baseManifest('a'))
  await writePlugin(home, 'b', baseManifest('b', { dependencies: { a: '*' } }))
  await writeFile(join(home, 'plugins.json'), JSON.stringify({ disabled: ['a'] }))

  await withHost(home, async (host, ctx) => {
    await host.load()
    assert.equal(rowOf(host, 'a').status, 'disabled')
    const blocked = rowOf(host, 'b')
    assert.equal(blocked.status, 'blocked')
    assert.match(blocked.error ?? '', /dependency "a" is disabled/)
    assert.deepEqual(await disabledList(home), ['a'])

    await assert.rejects(host.enable('b'), /dependency "a" is disabled/)
    assert.deepEqual(await disabledList(home), ['a'], 'a refused enable does not change disabled state')
    assert.deepEqual(toolNames(ctx), [])

    await host.enable('a')
    assert.equal(rowOf(host, 'a').status, 'loaded')
    await host.enable('b')
    assert.equal(rowOf(host, 'b').status, 'loaded')
    assert.deepEqual(await disabledList(home), [])
    assert.deepEqual(toolNames(ctx).sort(), ['a_tool', 'b_tool'])
  })
})

test('refuses disable while a loaded plugin depends on it, then succeeds after the dependent is disabled', async () => {
  const home = await makeHome()
  await writePlugin(home, 'a', baseManifest('a'))
  await writePlugin(home, 'b', baseManifest('b', { dependencies: { a: '*' } }))

  await withHost(home, async (host, ctx) => {
    await host.load()
    await assert.rejects(host.disable('a'), /enabled plugins depend on it: b/)
    assert.equal(rowOf(host, 'a').status, 'loaded')
    assert.deepEqual(await disabledList(home), [], 'the refused disable writes nothing')

    await host.disable('b')
    await host.disable('a')
    assert.equal(rowOf(host, 'a').status, 'disabled')
    assert.deepEqual((await disabledList(home)).sort(), ['a', 'b'])
    assert.deepEqual(toolNames(ctx), [], 'disabling withdraws the tools')
  })
})

test('install copies a local directory, refuses duplicates, and remove does not cascade', async () => {
  const home = await makeHome()
  const source = await makeSourceDir(
    home,
    'source-package',
    baseManifest('installed', { version: '2.1.0', description: 'copied package' }),
  )
  await writePlugin(home, 'dependent', baseManifest('dependent', { dependencies: { installed: '^2.0.0' } }))

  await withHost(home, async (host, ctx) => {
    await host.load()
    assert.equal(rowOf(host, 'dependent').status, 'blocked')

    await host.install(source)
    const installedJson = JSON.parse(
      await readFile(join(home, 'plugins', 'installed', 'plugin.json'), 'utf8'),
    ) as PluginManifest
    assert.equal(installedJson.name, 'installed')
    assert.equal(installedJson.version, '2.1.0')
    assert.ok(existsSync(join(home, 'plugins', 'installed', 'index.mjs')))
    assert.equal(rowOf(host, 'installed').status, 'loaded')
    assert.equal(rowOf(host, 'dependent').status, 'loaded')
    assert.deepEqual(toolNames(ctx).sort(), ['dependent_tool', 'installed_tool'])

    await assert.rejects(host.install(source), /already installed/)
    assert.ok(existsSync(join(home, 'plugins', 'installed', 'plugin.json')))

    assert.equal(await host.remove('installed'), true)
    assert.equal(existsSync(join(home, 'plugins', 'installed')), false)
    const blocked = rowOf(host, 'dependent')
    assert.equal(blocked.status, 'blocked')
    assert.match(blocked.error ?? '', /missing plugin "installed"/)
  })
})

test('legacy bare .mjs files load but cannot be managed with remove', async () => {
  const home = await makeHome()
  await mkdir(join(home, 'plugins'), { recursive: true })
  await writeFile(join(home, 'plugins', 'legacy.mjs'), entrySource(['legacy_tool']))

  await withHost(home, async (host, ctx) => {
    await host.load()
    const row = rowOf(host, 'legacy')
    assert.equal(row.kind, 'legacy')
    assert.equal(row.status, 'loaded')
    assert.deepEqual(toolNames(ctx), ['legacy_tool'])

    assert.equal(await host.remove('legacy'), false)
    assert.ok(existsSync(join(home, 'plugins', 'legacy.mjs')), 'remove must not delete a legacy file')
    assert.equal(rowOf(host, 'legacy').status, 'loaded')
  })
})

function runCli(home: string, ...args: string[]) {
  return spawnSync(
    process.execPath,
    ['--import', 'tsx', join(repoRoot, 'apps', 'cli', 'src', 'bin.ts'), 'plugins', ...args, '--home', home],
    { cwd: repoRoot, encoding: 'utf8' },
  )
}

test('CLI manages the real home: list, disable, enable, reload', async () => {
  const home = await makeHome()
  try {
    await writePlugin(home, 'a', baseManifest('a'))

    const list = runCli(home, 'list')
    assert.equal(list.status, 0)
    assert.match(list.stdout, /a@1\.0\.0\s+loaded\s+package/)

    const listJson = runCli(home, 'list', '--json')
    assert.equal(listJson.status, 0)
    const parsed = JSON.parse(listJson.stdout) as { plugins: Array<{ name: string; status: string; kind: string }> }
    assert.equal(parsed.plugins[0]?.name, 'a')
    assert.equal(parsed.plugins[0]?.status, 'loaded')
    assert.equal(parsed.plugins[0]?.kind, 'package')

    const disable = runCli(home, 'disable', 'a')
    assert.equal(disable.status, 0)
    assert.match(disable.stdout, /disabled a/)
    assert.deepEqual(await disabledList(home), ['a'])
    assert.match(runCli(home, 'list').stdout, /a@1\.0\.0\s+disabled\s+package/)

    const enable = runCli(home, 'enable', 'a')
    assert.equal(enable.status, 0)
    assert.match(enable.stdout, /a@1\.0\.0\s+loaded/)
    assert.deepEqual(await disabledList(home), [])

    const reload = runCli(home, 'reload', 'a')
    assert.equal(reload.status, 0)
    assert.match(reload.stdout, /a@1\.0\.0\s+loaded/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('CLI install/remove operate on real directories and fail clearly', async () => {
  const home = await makeHome()
  try {
    const source = await makeSourceDir(home, 'source-cli', baseManifest('cli-installed', { version: '3.0.0' }))

    const install = runCli(home, 'install', source)
    assert.equal(install.status, 0)
    assert.match(install.stdout, /cli-installed@3\.0\.0\s+loaded/)
    assert.ok(existsSync(join(home, 'plugins', 'cli-installed', 'plugin.json')))

    const duplicate = runCli(home, 'install', source)
    assert.equal(duplicate.status, 1)
    assert.match(duplicate.stdout, /already installed/)

    const remove = runCli(home, 'remove', 'cli-installed')
    assert.equal(remove.status, 0)
    assert.match(remove.stdout, /removed cli-installed/)
    assert.equal(existsSync(join(home, 'plugins', 'cli-installed')), false)

    const removeAgain = runCli(home, 'remove', 'cli-installed')
    assert.equal(removeAgain.status, 1)
    assert.match(removeAgain.stdout, /is not an installed package/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

type JsonBody = Record<string, any>

async function requestJson(url: string, init?: RequestInit): Promise<{ status: number; body: JsonBody }> {
  const response = await fetch(url, init)
  const text = await response.text()
  return { status: response.status, body: text ? (JSON.parse(text) as JsonBody) : {} }
}

function postJson(url: string, body: unknown): Promise<{ status: number; body: JsonBody }> {
  return requestJson(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function withWebHost(home: string, run: (baseUrl: string) => Promise<void>): Promise<void> {
  const dist = await mkdtemp(join(tmpdir(), 'dsh-dist-accept-'))
  const previousDist = process.env.HARNESS_DIST
  await writeFile(join(dist, 'index.html'), '<!doctype html><title>acceptance fixture</title>')
  process.env.HARNESS_DIST = dist
  const server = await startWebHost({ home, port: 0, yes: true })
  try {
    await run(server.url)
  } finally {
    await server.close()
    if (previousDist === undefined) delete process.env.HARNESS_DIST
    else process.env.HARNESS_DIST = previousDist
    await rm(dist, { recursive: true, force: true })
  }
}

test('HTTP GET /api/plugins reports kind, description and dependencies of loaded packages', async () => {
  const home = await makeHome()
  try {
    await writePlugin(home, 'a', baseManifest('a', { description: 'alpha description' }))
    await writePlugin(
      home,
      'b',
      baseManifest('b', { description: 'beta description', dependencies: { a: '^1.0.0' } }),
    )

    await withWebHost(home, async (baseUrl) => {
      const { status, body } = await requestJson(`${baseUrl}/api/plugins`)
      assert.equal(status, 200)
      const plugins = body.plugins as Array<Record<string, any>>
      assert.deepEqual(plugins.map((plugin) => plugin.name), ['a', 'b'])

      const a = plugins.find((plugin) => plugin.name === 'a')
      const b = plugins.find((plugin) => plugin.name === 'b')
      assert.ok(a && b)
      assert.equal(a.kind, 'package')
      assert.equal(a.description, 'alpha description')
      assert.deepEqual(a.dependencies, {})
      assert.equal(a.status, 'loaded')
      assert.equal(b.kind, 'package')
      assert.equal(b.description, 'beta description')
      assert.deepEqual(b.dependencies, { a: '^1.0.0' })
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('HTTP install/remove use real directories and reject malformed bodies', async () => {
  const home = await makeHome()
  try {
    const source = await makeSourceDir(home, 'source-http', baseManifest('http-installed', { version: '4.0.0' }))
    await writePlugin(home, 'a', baseManifest('a'))

    await withWebHost(home, async (baseUrl) => {
      const install = await postJson(`${baseUrl}/api/plugins/install`, { path: source })
      assert.equal(install.status, 200)
      assert.equal(install.body.plugin?.name, 'http-installed')
      assert.equal(install.body.plugin?.status, 'loaded')
      assert.ok(existsSync(join(home, 'plugins', 'http-installed', 'plugin.json')))

      const duplicate = await postJson(`${baseUrl}/api/plugins/install`, { path: source })
      assert.equal(duplicate.status, 400)
      assert.match(String(duplicate.body.error), /already installed/)

      const badInstall = await postJson(`${baseUrl}/api/plugins/install`, {})
      assert.equal(badInstall.status, 400)
      assert.match(String(badInstall.body.error), /path must be a non-empty string/)

      const remove = await postJson(`${baseUrl}/api/plugins/remove`, { name: 'http-installed' })
      assert.equal(remove.status, 200)
      assert.equal(remove.body.removed, true)
      assert.equal(existsSync(join(home, 'plugins', 'http-installed')), false)

      const removeMissing = await postJson(`${baseUrl}/api/plugins/remove`, { name: 'http-installed' })
      assert.equal(removeMissing.status, 200)
      assert.equal(removeMissing.body.removed, false)

      const badRemove = await postJson(`${baseUrl}/api/plugins/remove`, {})
      assert.equal(badRemove.status, 400)
      assert.match(String(badRemove.body.error), /name must be a non-empty string/)
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('HTTP reload/enable/disable follow dependency rules and reject malformed bodies', async () => {
  const home = await makeHome()
  try {
    await writePlugin(home, 'a', baseManifest('a'))
    await writePlugin(home, 'b', baseManifest('b', { dependencies: { a: '*' } }))

    await withWebHost(home, async (baseUrl) => {
      const reload = await postJson(`${baseUrl}/api/plugins/reload`, { name: 'a' })
      assert.equal(reload.status, 200)
      assert.equal(reload.body.plugin?.status, 'loaded')

      const disableBlocked = await postJson(`${baseUrl}/api/plugins/disable`, { name: 'a' })
      assert.equal(disableBlocked.status, 400)
      assert.match(String(disableBlocked.body.error), /enabled plugins depend on it: b/)

      const badReload = await postJson(`${baseUrl}/api/plugins/reload`, {})
      assert.equal(badReload.status, 400)
      const badEnable = await postJson(`${baseUrl}/api/plugins/enable`, {})
      assert.equal(badEnable.status, 400)
      const badDisable = await postJson(`${baseUrl}/api/plugins/disable`, {})
      assert.equal(badDisable.status, 400)

      const removeB = await postJson(`${baseUrl}/api/plugins/remove`, { name: 'b' })
      assert.equal(removeB.status, 200)
      assert.equal(removeB.body.removed, true)

      const disableA = await postJson(`${baseUrl}/api/plugins/disable`, { name: 'a' })
      assert.equal(disableA.status, 200)
      assert.equal(disableA.body.plugin?.status, 'disabled')
      assert.deepEqual(await disabledList(home), ['a'])

      const enableA = await postJson(`${baseUrl}/api/plugins/enable`, { name: 'a' })
      assert.equal(enableA.status, 200)
      assert.equal(enableA.body.plugin?.status, 'loaded')
      assert.deepEqual(await disabledList(home), [])
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
