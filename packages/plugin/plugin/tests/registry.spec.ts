/**
 * registry 安装契约：真实 npm 进程（本地 HTTP registry fixture，不 mock）拉 tarball、
 * 递归依赖、依赖环、坏 tarball/路径穿越/符号链接、失败回滚、`--ignore-scripts`、
 * scoped 包、锁记录 spec/integrity 与旧锁兼容。
 *
 * 测试自带一个最小 npm registry（packument + tarball），fixture tarball 由真实
 * `npm pack` 生成；被测代码通过 `--registry` 走 npm 自己的 registry 协议。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { PluginHost } from '../src/index.ts'
import { parseRegistrySpec, registryPackArgs } from '../src/registry.ts'

/** 一个 registry fixture 包。 */
interface FixturePackage {
  /** npm 包名（同时是插件名）。 */
  name: string
  /** 版本。 */
  version: string
  /** 插件依赖。 */
  dependencies?: Record<string, string>
  /** 声明的工具。 */
  tools?: string[]
  /** 入口正文。 */
  body?: string
  /** package.json 的 scripts；用于 ignore-scripts 断言。 */
  scripts?: Record<string, string>
  /** 额外文件（相对包目录）。 */
  files?: Record<string, string>
}

/** registry 里的一条版本记录。 */
interface RegistryEntry {
  /** 包名。 */
  name: string
  /** 版本。 */
  version: string
  /** tarball 文件名。 */
  filename: string
  /** tarball 字节。 */
  tgz: Buffer
  /** 可选 SRI。 */
  integrity?: string
}

/** 解析后的 registry fixture。 */
interface RegistryFixture {
  /** registry 根地址。 */
  url: string
  /** 关闭 server。 */
  close: () => Promise<void>
}

/** 默认入口正文：注册给定工具。 */
function entrySource(tools: readonly string[]): string {
  return `export function apply(ctx) {\n${tools.map((tool) => `  ctx.tools.declare({
    name: ${JSON.stringify(tool)},
    description: ${JSON.stringify(tool)},
    parameters: { type: 'object', properties: {} },
    execute: () => ({ content: ${JSON.stringify(tool)} }),
  })`).join('\n')}\n}\n`
}

/**
 * 找宿主正在用的 npm CLI；与被测代码同一套兜底顺序。
 * @returns `npm-cli.js` 绝对路径。
 */
function npmCliPath(): string {
  const execpath = process.env.npm_execpath
  if (execpath !== undefined && execpath.endsWith('npm-cli.js') && existsSync(execpath)) return execpath
  return join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
}

/**
 * 跑一次 npm 命令。
 * @param args - npm CLI 之后的参数。
 * @param cwd - 工作目录。
 * @returns stdout 文本。
 */
async function runNpm(args: readonly string[], cwd: string): Promise<string> {
  return await new Promise((resolvePromise, reject) => {
    execFile(
      process.execPath,
      [npmCliPath(), ...args],
      { cwd, timeout: 120_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error !== null) reject(new Error(`${error.message}\n${stderr}`))
        else resolvePromise(stdout)
      },
    )
  })
}

/**
 * 把 fixture 包目录用真实 `npm pack` 打成 tarball。
 * @param root - fixture 根目录。
 * @param input - 包内容。
 * @param options - `ignoreScripts: false` 让 fixture 生成阶段真实跑一次 prepack。
 * @returns registry 记录。
 */
async function packFixture(
  root: string,
  input: FixturePackage,
  options: { ignoreScripts?: boolean } = {},
): Promise<RegistryEntry> {
  const safe = input.name.replace(/[^A-Za-z0-9._-]+/g, '_')
  const directory = join(root, `src-${safe}-${input.version}`)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'package.json'), `${JSON.stringify({
    name: input.name,
    version: input.version,
    ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
  }, null, 2)}\n`)
  const tools = input.tools ?? []
  await writeFile(join(directory, 'plugin.json'), `${JSON.stringify({
    name: input.name,
    version: input.version,
    entry: 'index.mjs',
    ...(input.dependencies === undefined ? {} : { dependencies: input.dependencies }),
    permissions: { tools, services: [] },
  }, null, 2)}\n`)
  await writeFile(join(directory, 'index.mjs'), input.body ?? entrySource(tools))
  for (const [path, content] of Object.entries(input.files ?? {})) {
    await mkdir(dirname(join(directory, path)), { recursive: true })
    await writeFile(join(directory, path), content)
  }
  const packDir = join(root, 'packed')
  await mkdir(packDir, { recursive: true })
  const output = await runNpm([
    'pack',
    directory,
    '--json',
    '--pack-destination',
    packDir,
    ...(options.ignoreScripts === false ? [] : ['--ignore-scripts']),
  ], root)
  const parsed = JSON.parse(output) as Array<{ filename: string; integrity?: string }>
  const meta = parsed[0]!
  return {
    name: input.name,
    version: input.version,
    filename: meta.filename,
    tgz: await readFile(join(packDir, meta.filename)),
    ...(meta.integrity === undefined ? {} : { integrity: meta.integrity }),
  }
}

/**
 * 启动一个最小 npm registry：packument 与 tarball 都走真实 HTTP。
 * @param entries - 提供的所有版本。
 * @returns registry 地址与关闭函数。
 */
async function startRegistry(entries: readonly RegistryEntry[]): Promise<RegistryFixture> {
  const versionsOf = (name: string): RegistryEntry[] =>
    entries.filter((entry) => entry.name === name).sort((left, right) => left.version.localeCompare(right.version))
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    let path = url.pathname.replace(/^\//, '')
    try {
      path = decodeURIComponent(path)
    } catch {
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 'bad path encoding' }))
      return
    }
    if (path.endsWith('.tgz')) {
      const filename = path.slice(path.lastIndexOf('/') + 1)
      const entry = entries.find((candidate) => candidate.filename === filename)
      if (entry === undefined) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'Not found' }))
        return
      }
      response.writeHead(200, { 'content-type': 'application/octet-stream' })
      response.end(entry.tgz)
      return
    }
    const versions = versionsOf(path)
    if (versions.length === 0) {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 'Not found' }))
      return
    }
    const port = server.address() !== null && typeof server.address() === 'object'
      ? (server.address() as { port: number }).port
      : 0
    const base = `http://127.0.0.1:${port}`
    const metadata = {
      name: path,
      'dist-tags': { latest: versions[versions.length - 1]!.version },
      versions: Object.fromEntries(versions.map((entry) => [entry.version, {
        name: entry.name,
        version: entry.version,
        dist: {
          tarball: `${base}/${encodeURIComponent(entry.name)}/-/${entry.filename}`,
          ...(entry.integrity === undefined ? {} : { integrity: entry.integrity }),
        },
      }])),
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(metadata))
  })
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise()))
  const address = server.address()
  const port = address !== null && typeof address === 'object' ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
    },
  }
}

/** 一个手工构造的 tar 条目。 */
interface TarEntry {
  /** 条目名。 */
  name: string
  /** 条目内容。 */
  data?: Buffer
  /** tar typeflag；默认普通文件。 */
  type?: string
}

/**
 * 写一个八进制 tar 字段。
 * @param value - 数字。
 * @param length - 字段长度。
 * @returns 字段文本。
 */
function octalField(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, '0')}\0`
}

/**
 * 写一个 512 字节 tar 头。
 * @param name - 条目名。
 * @param size - 内容长度。
 * @param type - typeflag。
 * @returns 头部字节。
 */
function tarHeader(name: string, size: number, type: string): Buffer {
  const block = Buffer.alloc(512)
  block.write(name, 0, 100, 'utf8')
  block.write(octalField(0o644, 8), 100, 8, 'ascii')
  block.write(octalField(0, 8), 108, 8, 'ascii')
  block.write(octalField(0, 8), 116, 8, 'ascii')
  block.write(octalField(size, 12), 124, 12, 'ascii')
  block.write(octalField(0, 12), 136, 12, 'ascii')
  block.write('        ', 148, 8, 'ascii')
  block.write(type, 156, 1, 'ascii')
  block.write('ustar\0', 257, 6, 'ascii')
  block.write('00', 263, 2, 'ascii')
  let sum = 0
  for (const byte of block) sum += byte
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return block
}

/**
 * 手工构造 gzip tar（用于坏归档用例）。
 * @param entries - 条目。
 * @returns gzip 后的 tarball 字节。
 */
function tarGz(entries: readonly TarEntry[]): Buffer {
  const parts: Buffer[] = []
  for (const entry of entries) {
    const data = entry.data ?? Buffer.alloc(0)
    parts.push(tarHeader(entry.name, data.length, entry.type ?? '0'))
    parts.push(data)
    const padding = (512 - (data.length % 512)) % 512
    if (padding > 0) parts.push(Buffer.alloc(padding))
  }
  parts.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(parts))
}

/**
 * 建一个 home 与 PluginHost。
 * @returns home、context 与 host。
 */
async function boot(): Promise<{ home: string; ctx: Context; host: PluginHost }> {
  const home = await mkdtemp(join(tmpdir(), 'harness-plugin-registry-home-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  const host = new PluginHost(ctx, { home })
  return { home, ctx, host }
}

/**
 * 读锁文件；不存在时返回 undefined。
 * @param home - harness home。
 * @returns 锁文件 JSON。
 */
async function readLock(home: string): Promise<{ plugins: Record<string, Record<string, unknown>> } | undefined> {
  try {
    return JSON.parse(await readFile(join(home, 'plugins', 'plugins.lock.json'), 'utf8')) as {
      plugins: Record<string, Record<string, unknown>>
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * 释放 context 并删 home。
 * @param ctx - context。
 * @param home - home。
 */
async function cleanup(ctx: Context, home: string): Promise<void> {
  await ctx.fiber.dispose()
  await rm(home, { recursive: true, force: true })
}

test('1) registry 安装：真实 npm 拉取、递归依赖、scoped 包与锁来源', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-plugin-registry-fixture-'))
  const { home, ctx, host } = await boot()
  const entries: RegistryEntry[] = []
  entries.push(await packFixture(root, { name: '@local/dep', version: '1.0.0', tools: ['dep_tool'] }))
  entries.push(await packFixture(root, { name: '@local/dep', version: '2.0.0', tools: ['dep_tool'] }))
  entries.push(await packFixture(root, {
    name: 'app',
    version: '1.0.0',
    dependencies: { '@local/dep': '^1.0.0' },
    tools: ['app_tool'],
  }))
  entries.push(await packFixture(root, {
    name: 'app',
    version: '2.0.0',
    dependencies: { '@local/dep': '^1.0.0' },
    tools: ['app_tool'],
  }))
  entries.push(await packFixture(root, {
    name: 'app',
    version: '3.0.0',
    dependencies: { '@local/dep': '^2.0.0' },
    tools: ['app_tool'],
  }))
  const registry = await startRegistry(entries)
  try {
    const first = await host.installFromRegistry('app@1.0.0', { registry: registry.url })
    assert.equal(first.plugin.name, 'app')
    assert.equal(first.plugin.status, 'loaded')
    assert.equal(first.plugin.version, '1.0.0')
    assert.deepEqual(first.installed.map((info) => info.name), ['@local/dep', 'app'])
    assert.deepEqual(
      host.list().filter((info) => info.status === 'loaded').map((info) => info.name).sort(),
      ['@local/dep', 'app'],
    )
    assert.deepEqual(ctx.tools.schemas().map((schema) => schema.name).sort(), ['app_tool', 'dep_tool'])
    assert.ok(existsSync(join(home, 'plugins', '@local', 'dep', 'plugin.json')))
    assert.ok(existsSync(join(home, 'plugins', 'app', 'plugin.json')))

    const lock = await readLock(home)
    assert.equal(lock?.plugins.app?.spec, 'app@1.0.0')
    assert.match(String(lock?.plugins.app?.integrity), /^sha512-/)
    assert.equal(lock?.plugins['@local/dep']?.spec, '@local/dep@^1.0.0')

    // 已安装同一工件：noop，不重复安装。
    const noop = await host.installFromRegistry('@local/dep@1.0.0', { registry: registry.url })
    assert.equal(noop.plugin.status, 'loaded')
    assert.deepEqual(noop.installed, [])

    // range 解析到 2.0.0（^1.0.0 不含 2.0.0，用范围让 npm 选）；依赖已满足不重装。
    const upgraded = await host.installFromRegistry('app@>=1.0.0 <3.0.0', { registry: registry.url })
    assert.equal(upgraded.plugin.version, '2.0.0')
    assert.deepEqual(upgraded.installed.map((info) => info.name), ['app'])
    const upgradedLock = await readLock(home)
    assert.equal(upgradedLock?.plugins.app?.spec, 'app@>=1.0.0 <3.0.0')
    assert.equal(upgradedLock?.plugins['@local/dep']?.spec, '@local/dep@^1.0.0')

    // 依赖版本不满足时递归升级依赖，再装顶层。
    const depUpgraded = await host.installFromRegistry('app@3.0.0', { registry: registry.url })
    assert.equal(depUpgraded.plugin.version, '3.0.0')
    assert.deepEqual(depUpgraded.installed.map((info) => info.name), ['@local/dep', 'app'])
    const depUpgradedLock = await readLock(home)
    assert.equal(depUpgradedLock?.plugins['@local/dep']?.version, '2.0.0')
    assert.equal(depUpgradedLock?.plugins['@local/dep']?.spec, '@local/dep@^2.0.0')
    assert.equal(depUpgradedLock?.plugins.app?.version, '3.0.0')

    // scoped 插件的卸载会清掉空的 scope 目录，依赖方变成 blocked。
    assert.equal(await host.remove('@local/dep'), true)
    assert.equal(existsSync(join(home, 'plugins', '@local')), false)
    assert.equal(host.list().find((info) => info.name === 'app')?.status, 'blocked')
  } finally {
    await registry.close()
    await cleanup(ctx, home)
    await rm(root, { recursive: true, force: true })
  }
})

test('2) 依赖环被检测并给出路径，不安装任何一方', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-plugin-registry-cycle-'))
  const { home, ctx, host } = await boot()
  const entries = [
    await packFixture(root, { name: 'cycle-a', version: '1.0.0', dependencies: { 'cycle-b': '^1.0.0' } }),
    await packFixture(root, { name: 'cycle-b', version: '1.0.0', dependencies: { 'cycle-a': '^1.0.0' } }),
  ]
  const registry = await startRegistry(entries)
  try {
    await assert.rejects(
      () => host.installFromRegistry('cycle-a', { registry: registry.url }),
      /plugin dependency cycle: cycle-a -> cycle-b -> cycle-a/,
    )
    assert.equal(existsSync(join(home, 'plugins', 'cycle-a')), false)
    assert.equal(existsSync(join(home, 'plugins', 'cycle-b')), false)
    const lock = await readLock(home)
    assert.deepEqual(lock?.plugins ?? {}, {})
  } finally {
    await registry.close()
    await cleanup(ctx, home)
    await rm(root, { recursive: true, force: true })
  }
})

test('3) 坏 tarball、无 plugin.json、路径穿越、符号链接都明确失败且不留 live', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-plugin-registry-bad-'))
  const { home, ctx, host } = await boot()
  const noManifestDir = join(root, 'no-manifest-src')
  await mkdir(noManifestDir, { recursive: true })
  await writeFile(join(noManifestDir, 'package.json'), '{"name":"no-manifest","version":"1.0.0"}\n')
  const packDir = join(root, 'packed')
  await mkdir(packDir, { recursive: true })
  const packed = JSON.parse(await runNpm(
    ['pack', noManifestDir, '--ignore-scripts', '--json', '--pack-destination', packDir],
    root,
  )) as Array<{ filename: string }>
  const noManifest = await readFile(join(packDir, packed[0]!.filename))

  const entries: RegistryEntry[] = [
    { name: 'bad-gzip', version: '1.0.0', filename: 'bad-gzip-1.0.0.tgz', tgz: Buffer.from('not a gzip archive') },
    { name: 'no-manifest', version: '1.0.0', filename: 'no-manifest-1.0.0.tgz', tgz: noManifest },
    {
      name: 'traversal',
      version: '1.0.0',
      filename: 'traversal-1.0.0.tgz',
      tgz: tarGz([{ name: '../escape.txt', data: Buffer.from('escape') }]),
    },
    {
      name: 'symlink',
      version: '1.0.0',
      filename: 'symlink-1.0.0.tgz',
      tgz: tarGz([
        { name: 'package/plugin.json', data: Buffer.from('{}') },
        { name: 'package/link.mjs', type: '2' },
      ]),
    },
  ]
  const registry = await startRegistry(entries)
  try {
    await assert.rejects(
      () => host.installFromRegistry('bad-gzip', { registry: registry.url }),
      /not a valid gzip archive/,
    )
    await assert.rejects(
      () => host.installFromRegistry('no-manifest', { registry: registry.url }),
      /does not contain plugin\.json/,
    )
    await assert.rejects(
      () => host.installFromRegistry('traversal', { registry: registry.url }),
      /path traversal/,
    )
    await assert.rejects(
      () => host.installFromRegistry('symlink', { registry: registry.url }),
      /unsupported entry type "2"/,
    )
    for (const name of ['bad-gzip', 'no-manifest', 'traversal', 'symlink']) {
      assert.equal(existsSync(join(home, 'plugins', name)), false, `${name} must not reach live`)
    }
    const lock = await readLock(home)
    assert.deepEqual(lock?.plugins ?? {}, {})
  } finally {
    await registry.close()
    await cleanup(ctx, home)
    await rm(root, { recursive: true, force: true })
  }
})

test('4) 递归安装中某个依赖失败：旧版本保持，不留半安装', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-plugin-registry-rollback-'))
  const { home, ctx, host } = await boot()
  const goodLockEntries: RegistryEntry[] = [
    await packFixture(root, { name: '@local/dep', version: '1.0.0' }),
    await packFixture(root, {
      name: 'app',
      version: '1.0.0',
      dependencies: { '@local/dep': '^1.0.0' },
      tools: ['app_tool'],
    }),
  ]
  const goodRegistry = await startRegistry(goodLockEntries)
  let badRegistry: RegistryFixture | undefined
  try {
    await host.installFromRegistry('app', { registry: goodRegistry.url })
    const lockBefore = await readLock(home)

    // v2 依赖一个坏 tarball 的 dep@2.0.0：依赖安装失败，app 必须还是 v1。
    const badEntries: RegistryEntry[] = [
      { name: '@local/dep', version: '2.0.0', filename: 'dep-2.0.0.tgz', tgz: Buffer.from('broken') },
      await packFixture(root, {
        name: 'app',
        version: '2.0.0',
        dependencies: { '@local/dep': '^2.0.0' },
        tools: ['app_tool'],
      }),
    ]
    badRegistry = await startRegistry(badEntries)
    await assert.rejects(
      () => host.installFromRegistry('app@2.0.0', { registry: badRegistry!.url }),
      /not a valid gzip archive/,
    )
    assert.equal(host.list().find((info) => info.name === 'app')?.version, '1.0.0')
    assert.equal(host.list().find((info) => info.name === 'app')?.status, 'loaded')
    assert.equal(existsSync(join(home, 'plugins', '@local', 'dep', 'plugin.json')), true)
    const lockAfter = await readLock(home)
    assert.equal(lockAfter?.plugins.app?.version, '1.0.0')
    assert.equal(lockAfter?.plugins.app?.contentHash, lockBefore?.plugins.app?.contentHash)
    assert.equal(lockAfter?.plugins['@local/dep']?.version, '1.0.0')
  } finally {
    await goodRegistry.close()
    await badRegistry?.close()
    await cleanup(ctx, home)
    await rm(root, { recursive: true, force: true })
  }
})

test('5) ignore-scripts：安装链路不执行包的生命周期脚本', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-plugin-registry-scripts-'))
  const { home, ctx, host } = await boot()
  const marker = join(root, 'src-scripted-1.0.0', 'prepack-marker.txt')
  // fixture 生成阶段真实执行一次 prepack，证明脚本确实会跑并留下标记。
  const entry = await packFixture(root, {
    name: 'scripted',
    version: '1.0.0',
    tools: ['scripted_tool'],
    scripts: {
      prepack: 'node prepack.mjs',
    },
    files: {
      'prepack.mjs': "import { writeFileSync } from 'node:fs'\nwriteFileSync('prepack-marker.txt', 'ran')\n",
    },
  }, { ignoreScripts: false })
  assert.equal(existsSync(marker), true, 'fixture prepack must have run during setup')
  await rm(marker, { force: true })
  // 契约层：给 npm 的参数必须带 --ignore-scripts 与隔离 cache。
  const args = registryPackArgs('scripted', root, 'http://127.0.0.1:9')
  assert.ok(args.includes('--ignore-scripts'))
  assert.ok(args.includes('--json'))
  assert.equal(args[args.indexOf('--registry') + 1], 'http://127.0.0.1:9')
  const registry = await startRegistry([entry])
  try {
    const result = await host.installFromRegistry('scripted', { registry: registry.url })
    assert.equal(result.plugin.status, 'loaded')
    assert.equal(existsSync(marker), false, 'install must not run package lifecycle scripts')
    assert.equal(existsSync(join(home, 'plugins', 'scripted', 'node_modules')), false)
  } finally {
    await registry.close()
    await cleanup(ctx, home)
    await rm(root, { recursive: true, force: true })
  }
})

test('6) spec 解析、npm 失败报错与旧锁兼容', async () => {
  assert.deepEqual(parseRegistrySpec('alpha'), { name: 'alpha', raw: 'alpha' })
  assert.deepEqual(parseRegistrySpec('alpha@1.2.3'), { name: 'alpha', selector: '1.2.3', raw: 'alpha@1.2.3' })
  assert.deepEqual(parseRegistrySpec('alpha@^1.0.0'), { name: 'alpha', selector: '^1.0.0', raw: 'alpha@^1.0.0' })
  assert.deepEqual(parseRegistrySpec('@local/alpha'), { name: '@local/alpha', raw: '@local/alpha' })
  assert.deepEqual(parseRegistrySpec('@local/alpha@^2.0.0'), {
    name: '@local/alpha',
    selector: '^2.0.0',
    raw: '@local/alpha@^2.0.0',
  })
  for (const spec of ['', '   ', '@scope', 'alpha@', '@local/alpha@', 'bad name']) {
    assert.throws(() => parseRegistrySpec(spec), /registry spec|is not a valid plugin name/, spec)
  }

  const root = await mkdtemp(join(tmpdir(), 'harness-plugin-registry-misc-'))
  const { home, ctx, host } = await boot()
  const entries = [await packFixture(root, { name: 'alpha', version: '1.0.0', tools: ['alpha_tool'] })]
  const registry = await startRegistry(entries)
  try {
    await assert.rejects(
      () => host.installFromRegistry('ghost', { registry: registry.url }),
      /npm pack "ghost" failed/,
    )
    assert.deepEqual((await readLock(home))?.plugins ?? {}, {})

    const installed = await host.installFromRegistry('alpha', { registry: registry.url })
    assert.equal(installed.plugin.status, 'loaded')
    // 去掉 registry 来源字段模拟旧锁：条目仍然可读、可加载。
    const lockPath = join(home, 'plugins', 'plugins.lock.json')
    const lock = JSON.parse(await readFile(lockPath, 'utf8')) as {
      plugins: Record<string, Record<string, unknown>>
    }
    delete lock.plugins.alpha?.spec
    delete lock.plugins.alpha?.integrity
    await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8')
    const infos = await host.load()
    assert.equal(infos.find((info) => info.name === 'alpha')?.status, 'loaded')
    assert.equal((await readLock(home))?.plugins.alpha?.spec, undefined)
  } finally {
    await registry.close()
    await cleanup(ctx, home)
    await rm(root, { recursive: true, force: true })
  }
})
