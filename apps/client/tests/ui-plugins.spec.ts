/**
 * UI 插件运行时的纯函数契约：启动图校验、行合并、固定模块表与服务依赖、
 * 按 entry.rev 热替换、release 变化与热替换失败时的整页重载兜底。不触碰
 * 浏览器 API（import、EventSource、location 与样式注入都是注入的替身）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import {
  createPluginRuntime,
  loadPluginBoot,
  mergePluginRows,
  parsePluginBoot,
  renderPluginRow,
  watchPluginRevision,
  type PluginBoot,
  type PluginBootEntry,
  type PluginBootRelease,
  type PluginInstance,
  type UiPluginApi,
  type UiPluginRowDef,
} from '../src/ui/plugins.ts'
import type { UiRow } from '../src/ui/rows.ts'

/** 占位组件；行解析只比较组件引用，不渲染。 */
function placeholder(): null {
  return null
}

/** 插件行渲染函数；返回 null 是合法的 ReactNode。 */
function renderA(): null {
  return null
}

/** 另一个插件行渲染函数，用于区分不同插件。 */
function renderB(): null {
  return null
}

/** 两条内建行，覆盖 stage 与 overlay。 */
const defaults: readonly UiRow[] = [
  { id: 'chat', slot: 'stage', component: placeholder, title: '对话', order: 0 },
  { id: 'settings', slot: 'overlay', component: placeholder, title: '设置' },
]

/** 默认发布身份。 */
const RELEASE: PluginBootRelease = { version: '1.0.0', commit: 'abc123' }

/** 造条目时可覆盖的字段。 */
interface EntryOptions {
  /** 制品版本；默认 `rev-1`。 */
  readonly rev?: string
  /** 依赖的插件包名。 */
  readonly inject?: readonly string[]
  /** 需要从固定模块表取的模块名。 */
  readonly external?: readonly string[]
  /** 样式路径。 */
  readonly styles?: readonly string[]
  /** 行声明；默认一行 `<名字>-row`。 */
  readonly rows?: readonly UiPluginRowDef[]
  /** 入口地址；默认按包名最后一段拼。 */
  readonly url?: string
}

/**
 * 造一个启动图条目。
 *
 * @param id - 插件包名。
 * @param options - 可覆盖的字段。
 * @returns 条目。
 */
function entryOf(id: string, options: EntryOptions = {}): PluginBootEntry {
  const dir = id.split('/').pop() ?? id
  return {
    id,
    url: options.url ?? `/ui-plugins/${dir}/client.js`,
    inject: options.inject ?? [],
    rows: options.rows ?? [{ id: `${dir}-row`, slot: 'stage' }],
    rev: options.rev ?? 'rev-1',
    external: options.external ?? [],
    styles: options.styles ?? [],
  }
}

/**
 * 造一个启动图。
 *
 * @param entries - 条目。
 * @param options - release、revision 与 warnings 覆盖。
 * @returns 启动图。
 */
function bootOf(
  entries: readonly PluginBootEntry[],
  options: {
    readonly release?: PluginBootRelease | null
    readonly revision?: string | null
    readonly warnings?: readonly string[]
  } = {},
): PluginBoot {
  return {
    release: options.release === undefined ? RELEASE : options.release,
    revision: options.revision === undefined ? 'boot-1' : options.revision,
    entries,
    warnings: options.warnings ?? [],
  }
}

/** 可注入的模块加载器：记录加载过的 URL，按 URL 返回模块。 */
interface TestLoader {
  /** 加载过的 URL。 */
  readonly urls: string[]
  /** 加载入口。 */
  readonly load: (url: string) => Promise<unknown>
}

/**
 * 造一个模块加载器。
 *
 * @param factory - 按 URL 返回模块命名空间。
 * @returns 记录 URL 的加载器。
 */
function loaderFor(factory: (url: string) => unknown): TestLoader {
  const urls: string[] = []
  return {
    urls,
    load: async (url) => {
      urls.push(url)
      return factory(url)
    },
  }
}

/** 造插件模块时可选的行为。 */
interface ModuleOptions {
  /** `apply` 里执行的动作，用来记录顺序、注册服务。 */
  readonly onApply?: (api: UiPluginApi) => void
  /** 行渲染表；默认空表。 */
  readonly render?: Readonly<Record<string, (props: Record<string, unknown>, api: UiPluginApi) => React.ReactNode>>
  /** `dispose` 里执行的动作。 */
  readonly onDispose?: () => void
}

/**
 * 造一个 ESM 插件模块：默认导出 `apply(api)`。
 *
 * @param options - 行为。
 * @returns 模块命名空间。
 */
function moduleWith(options: ModuleOptions = {}): unknown {
  return {
    default: (api: UiPluginApi) => {
      options.onApply?.(api)
      return {
        render: options.render ?? {},
        ...(options.onDispose === undefined ? {} : { dispose: options.onDispose }),
      }
    },
  }
}

/** 把带 `?rev=` 的加载 URL 还原成模块表里的键。 */
function moduleKeyOf(url: string): string {
  return url.split('?')[0] ?? url
}

test('合法插件行通过，可选字段按类型保留', () => {
  const boot = parsePluginBoot({
    release: { version: '2.0.0', commit: null },
    revision: 'rev-x',
    warnings: ['宿主丢弃了某个插件', 42],
    entries: [{
      id: '@local/plug',
      url: '/ui-plugins/plug/client.js',
      rev: 'sha1-abc',
      inject: ['@local/base', '', 42],
      external: ['react', 42, ''],
      styles: ['style.css', ''],
      rows: [
        { id: 'plug-a', slot: 'stage', title: '插件 A', order: 2 },
        { id: 'plug-b', slot: 'overlay' },
        { id: 'plug-c', slot: 'inspector', title: 42, order: Number.NaN },
      ],
    }],
  })
  assert.deepEqual(boot.release, { version: '2.0.0', commit: null })
  assert.equal(boot.revision, 'rev-x')
  assert.deepEqual(boot.warnings, ['宿主丢弃了某个插件'])
  const entry = boot.entries[0]
  assert.ok(entry !== undefined)
  assert.equal(entry.rev, 'sha1-abc')
  assert.deepEqual(entry.inject, ['@local/base'])
  assert.deepEqual(entry.external, ['react'])
  assert.deepEqual(entry.styles, ['style.css'])
  assert.deepEqual(entry.rows.map((def) => def.id), ['plug-a', 'plug-b', 'plug-c'])
  assert.equal(entry.rows[0]?.slot, 'stage')
  assert.equal(entry.rows[0]?.title, '插件 A')
  assert.equal(entry.rows[0]?.order, 2)
  // 可选的 title/order 类型不对时只丢这个字段，行本身照收。
  assert.equal(entry.rows[1]?.title, undefined)
  assert.equal(entry.rows[2]?.title, undefined)
  assert.equal(entry.rows[2]?.order, undefined)
})

test('非法条目与坏行被丢弃，重复 id 只留第一个', () => {
  const boot = parsePluginBoot({
    entries: [
      {
        id: 'good',
        url: '/ui-plugins/good/client.js',
        rows: [
          { id: 'ok', slot: 'stage' },
          { id: '', slot: 'stage' },
          { slot: 'stage' },
          { id: 42, slot: 'stage' },
          { id: 'bad-slot', slot: 'sidebar' },
          null,
          'string',
        ],
      },
      { url: '/ui-plugins/no-id/client.js', rows: [] },
      { id: 'no-rows', url: '/ui-plugins/no-rows/client.js' },
      { id: 'bad-url', url: '', rows: [] },
      { id: 'good', url: '/ui-plugins/duplicate/client.js', rows: [] },
      'nope',
    ],
  })
  assert.deepEqual(boot.entries.map((entry) => entry.id), ['good'])
  assert.deepEqual(boot.entries[0]?.rows.map((def) => def.id), ['ok'])
})

test('不认识的整体形状归一化为空启动图，不抛错', () => {
  const empty: PluginBoot = { release: null, revision: null, entries: [], warnings: [] }
  assert.deepEqual(parsePluginBoot(null), empty)
  assert.deepEqual(parsePluginBoot('plugin'), empty)
  assert.deepEqual(parsePluginBoot({}), empty)
  assert.deepEqual(parsePluginBoot({ entries: 'not-an-array' }), empty)
})

test('同 id 覆盖内建行：组件、标题、排序、slot 都换成插件的', () => {
  const runtime = createPluginRuntime(bootOf([
    entryOf('@local/override', { rows: [{ id: 'settings', slot: 'stage', title: '插件设置', order: 7 }] }),
  ]))
  const rows = mergePluginRows(defaults, runtime.rows())
  const settings = rows.find((row) => row.id === 'settings')
  assert.equal(rows.filter((row) => row.id === 'settings').length, 1)
  assert.notEqual(settings?.component, defaults[1]?.component)
  assert.equal(settings?.slot, 'stage')
  assert.equal(settings?.title, '插件设置')
  assert.equal(settings?.order, 7)
})

test('新 id 追加到末尾，内建行保持原顺序', () => {
  const runtime = createPluginRuntime(bootOf([
    entryOf('@local/plug', {
      rows: [
        { id: 'plug-a', slot: 'stage' },
        { id: 'plug-b', slot: 'inspector' },
      ],
    }),
  ]))
  const rows = mergePluginRows(defaults, runtime.rows())
  assert.deepEqual(rows.map((row) => row.id), ['chat', 'settings', 'plug-a', 'plug-b'])
})

test('多个插件按顺序合并：后一个插件的同 id 行覆盖前一个', () => {
  const first = createPluginRuntime(bootOf([
    entryOf('@local/one', { rows: [{ id: 'chat', slot: 'stage', title: '第一个插件' }] }),
  ])).rows()
  const second = createPluginRuntime(bootOf([
    entryOf('@local/two', {
      rows: [
        { id: 'chat', slot: 'stage', title: '第二个插件' },
        { id: 'extra', slot: 'overlay' },
      ],
    }),
  ])).rows()
  const rows = mergePluginRows(defaults, [...first, ...second])
  assert.equal(rows.find((row) => row.id === 'chat')?.title, '第二个插件')
  assert.deepEqual(rows.map((row) => row.id), ['chat', 'settings', 'extra'])
})

test('不改入参：默认行与插件声明保持原样', () => {
  const boot = bootOf([
    entryOf('@local/plug', { rows: [{ id: 'chat', slot: 'overlay', title: '插件对话', order: 9 }] }),
  ])
  const pluginRows = createPluginRuntime(boot).rows()
  mergePluginRows(defaults, pluginRows)
  assert.equal(defaults.length, 2)
  assert.equal(defaults[0]?.title, '对话')
  assert.equal(defaults[0]?.order, 0)
  assert.equal(pluginRows.length, 1)
  assert.equal(pluginRows[0]?.title, '插件对话')
  assert.equal('component' in (boot.entries[0]?.rows[0] ?? {}), false)
})

test('插件行渲染时拿到行属性与宿主绑定：React、固定模块表、服务', async () => {
  let seenProps: Record<string, unknown> | undefined
  let seenApi: UiPluginApi | undefined
  let applyApi: UiPluginApi | undefined
  const runtime = createPluginRuntime(
    bootOf([entryOf('@local/spy', { rows: [{ id: 'spy', slot: 'stage' }] })]),
    {
      load: async () => moduleWith({
        onApply: (api) => {
          applyApi = api
          api.provide('spy-service', 42)
        },
        render: {
          spy: (props, api) => {
            seenProps = props
            seenApi = api
            return null
          },
        },
      }),
    },
  )
  const instance = await runtime.load('@local/spy')
  assert.ok(instance !== undefined)
  renderPluginRow('@local/spy', 'spy', instance, { sessionId: 's1' })
  assert.deepEqual(seenProps, { sessionId: 's1' })
  assert.equal(applyApi?.React, React)
  assert.equal(seenApi?.h, React.createElement)
  assert.equal(seenApi?.Fragment, React.Fragment)
  assert.equal(seenApi?.modules.has('react'), true)
  assert.equal(seenApi?.modules.get('react'), React)
  assert.equal(seenApi?.modules.get('react-dom/client') !== undefined, true)
  assert.equal(seenApi?.modules.has('lodash'), false)
  assert.equal(applyApi?.get('spy-service'), 42)
})

test('external 缺模块名时不应用插件、行留空且只告警一次', async () => {
  const loader = loaderFor(() => moduleWith({ render: { row: renderA } }))
  const warnings: string[] = []
  const runtime = createPluginRuntime(
    bootOf([entryOf('@local/ext', { external: ['lodash'], rows: [{ id: 'row', slot: 'stage' }] })]),
    { load: loader.load, warn: (message) => warnings.push(message) },
  )
  assert.equal(await runtime.load('@local/ext'), undefined)
  assert.equal(loader.urls.length, 0)
  await runtime.load('@local/ext')
  assert.equal(warnings.filter((message) => message.includes('lodash')).length, 1)
  // 模块表里补上这个模块就能应用。
  const withTable = createPluginRuntime(
    bootOf([entryOf('@local/ext', { external: ['lodash'], rows: [{ id: 'row', slot: 'stage' }] })]),
    { load: loader.load, table: new Map([['lodash', {}]]) },
  )
  assert.ok(await withTable.load('@local/ext') !== undefined)
  assert.equal(loader.urls.length, 1)
  // 应用成功但没声明行的 render：渲染 null 并告警（由行组件用同一个 warn）。
  const instance: PluginInstance | undefined = await withTable.load('@local/ext')
  assert.equal(renderPluginRow('@local/ext', 'row', instance, {}, (message) => warnings.push(message)), null)
})

test('按 entry.rev 缓存：同 rev 只 load/apply 一次，新 rev 重新加载并 dispose 旧实例', async () => {
  let applies = 0
  let disposals = 0
  const loader = loaderFor(() => ({
    default: () => {
      applies += 1
      return {
        render: { row: renderA },
        dispose: () => {
          disposals += 1
        },
      }
    },
  }))
  const runtime = createPluginRuntime(
    bootOf([entryOf('@local/a', { rev: 'r1', rows: [{ id: 'row', slot: 'stage' }] })]),
    { load: loader.load, attachStyle: () => () => {} },
  )
  await runtime.load('@local/a')
  await runtime.load('@local/a')
  assert.equal(applies, 1)
  assert.equal(loader.urls.length, 1)
  assert.match(loader.urls[0] ?? '', /rev=r1/)
  // 同 rev 不同 revision 的启动图：实例与模块都不重建。
  await runtime.sync(bootOf([entryOf('@local/a', { rev: 'r1', rows: [{ id: 'row', slot: 'stage' }] })], { revision: 'boot-2' }))
  assert.equal(applies, 1)
  assert.equal(loader.urls.length, 1)
  // 新 rev：先 dispose 旧实例，再加载并应用新制品。
  await runtime.sync(bootOf([entryOf('@local/a', { rev: 'r2', rows: [{ id: 'row', slot: 'stage' }] })], { revision: 'boot-3' }))
  assert.equal(applies, 2)
  assert.equal(disposals, 1)
  assert.match(loader.urls[1] ?? '', /rev=r2/)
})

test('sync diff：新增惰性注册、不变保留实例、移除后行消失并清理实例/服务/样式', async () => {
  const modules = new Map<string, unknown>()
  let serviceSeen: unknown = 'unset'
  let disposals = 0
  modules.set('/ui-plugins/a/client.js', moduleWith({ render: { 'a-row': renderA } }))
  modules.set('/ui-plugins/b/client.js', moduleWith({
    onApply: (api) => api.provide('svc-b', 'B'),
    render: { 'b-row': renderB },
    onDispose: () => {
      disposals += 1
    },
  }))
  modules.set('/ui-plugins/c/client.js', moduleWith({
    onApply: (api) => {
      serviceSeen = api.get('svc-b')
    },
    render: { 'c-row': renderA },
  }))
  const loader = loaderFor((url) => modules.get(moduleKeyOf(url)) ?? moduleWith({}))
  const attached: string[] = []
  const detached: string[] = []
  const runtime = createPluginRuntime(
    bootOf([
      entryOf('@local/a', { rows: [{ id: 'a-row', slot: 'stage' }] }),
      entryOf('@local/b', { rows: [{ id: 'b-row', slot: 'overlay' }], styles: ['style.css'] }),
    ]),
    {
      load: loader.load,
      attachStyle: (entry) => {
        attached.push(entry.id)
        return () => detached.push(entry.id)
      },
    },
  )
  await runtime.load('@local/a')
  await runtime.load('@local/b')
  const aComponent = runtime.rows()[0]?.component
  assert.deepEqual(runtime.rows().map((row) => row.id), ['a-row', 'b-row'])
  assert.deepEqual(attached, ['@local/a', '@local/b'])
  const notified: number[] = []
  runtime.subscribe(() => notified.push(1))

  const next = bootOf([
    entryOf('@local/a', { rows: [{ id: 'a-row', slot: 'stage' }] }),
    entryOf('@local/c', { rows: [{ id: 'c-row', slot: 'inspector' }] }),
  ], { revision: 'boot-2' })
  await runtime.sync(next)
  assert.deepEqual(runtime.rows().map((row) => row.id), ['a-row', 'c-row'])
  // 未变化的插件保留原来的组件实例。
  assert.equal(runtime.rows()[0]?.component, aComponent)
  // 新增插件只注册行，还没有加载模块。
  assert.equal(loader.urls.some((url) => url.startsWith('/ui-plugins/c/')), false)
  assert.equal(notified.length, 1)
  // 移除的插件：dispose 一次、它的服务注销、样式 link 删掉。
  assert.equal(disposals, 1)
  assert.deepEqual(detached, ['@local/b'])
  await runtime.load('@local/c')
  assert.equal(serviceSeen, undefined)
})

test('inject 依赖先应用，服务可被依赖方读取；重复 provide 告警并保留先注册的', async () => {
  const order: string[] = []
  let bSaw: unknown = 'unset'
  const warnings: string[] = []
  const loader = loaderFor((url) => {
    const dir = url.split('/')[2] ?? ''
    return moduleWith({
      onApply: (api) => {
        order.push(dir)
        if (dir === 'a') api.provide('shared', 'A')
        if (dir === 'b') bSaw = api.get('shared')
        if (dir === 'c') api.provide('shared', 'C')
      },
    })
  })
  const runtime = createPluginRuntime(
    bootOf([
      entryOf('@local/b', { inject: ['@local/a'], rows: [{ id: 'b-row', slot: 'stage' }] }),
      entryOf('@local/a', { rows: [{ id: 'a-row', slot: 'stage' }] }),
      entryOf('@local/c', { rows: [{ id: 'c-row', slot: 'overlay' }] }),
    ]),
    { load: loader.load, warn: (message) => warnings.push(message) },
  )
  assert.ok(await runtime.load('@local/b') !== undefined)
  assert.deepEqual(order, ['a', 'b'])
  assert.equal(bSaw, 'A')
  const cInstance = await runtime.load('@local/c')
  assert.ok(cInstance !== undefined)
  assert.deepEqual(order, ['a', 'b', 'c'])
  assert.equal(cInstance.api.get('shared'), 'A')
  assert.equal(warnings.some((message) => message.includes('shared')), true)
})

test('inject 成环不死循环，环上的插件各自只应用一次', async () => {
  const applied: string[] = []
  const loader = loaderFor((url) => {
    const dir = url.split('/')[2] ?? ''
    return moduleWith({ onApply: () => applied.push(dir) })
  })
  const runtime = createPluginRuntime(
    bootOf([
      entryOf('@local/x', { inject: ['@local/y'] }),
      entryOf('@local/y', { inject: ['@local/x'] }),
    ]),
    { load: loader.load },
  )
  const instance = await Promise.race([
    runtime.load('@local/x'),
    new Promise<undefined>((_, reject) => {
      setTimeout(() => reject(new Error('inject 成环卡死')), 1000)
    }),
  ])
  assert.ok(instance !== undefined)
  assert.deepEqual(applied, ['y', 'x'])
})

test('依赖不在启动图里时当前插件不应用，行留空', async () => {
  const loader = loaderFor(() => moduleWith({}))
  const warnings: string[] = []
  const runtime = createPluginRuntime(
    bootOf([entryOf('@local/orphan', { inject: ['@local/missing'] })]),
    { load: loader.load, warn: (message) => warnings.push(message) },
  )
  assert.equal(await runtime.load('@local/orphan'), undefined)
  assert.ok(warnings.some((message) => message.includes('@local/missing')))
  assert.equal(renderPluginRow('@local/orphan', 'orphan-row', undefined, {}, (message) => warnings.push(message)), null)
})

test('release 不同时整页重载而不是热替换', async () => {
  const loader = loaderFor(() => moduleWith({}))
  let reloads = 0
  const runtime = createPluginRuntime(bootOf([], { release: { version: '1.0.0', commit: 'a' } }), {
    load: loader.load,
    reload: () => {
      reloads += 1
    },
  })
  await runtime.sync(bootOf([entryOf('@local/new')], {
    release: { version: '2.0.0', commit: 'b' },
    revision: 'boot-2',
  }))
  assert.equal(reloads, 1)
  assert.equal(runtime.rows().length, 0)
  assert.equal(loader.urls.length, 0)
})

test('热替换过程抛错时整页重载兜底', async () => {
  const loader = loaderFor(() => moduleWith({}))
  let reloads = 0
  const runtime = createPluginRuntime(bootOf([entryOf('@local/a')]), {
    load: loader.load,
    reload: () => {
      reloads += 1
    },
  })
  runtime.subscribe(() => {
    throw new Error('listener boom')
  })
  await runtime.sync(bootOf([entryOf('@local/b')], { revision: 'boot-2' }))
  assert.equal(reloads, 1)
  assert.deepEqual(runtime.rows().map((row) => row.id), ['b-row'])
})

test('revision 变化触发 onChange，相同 revision 与坏推送静默', () => {
  const listeners: Array<(event: { data: string }) => void> = []
  const seen: string[] = []
  let closed = 0
  const stop = watchPluginRevision('rev-1', {
    onChange: (revision) => seen.push(revision),
    openEvents: () => ({
      addEventListener: (type, listener) => {
        if (type === 'message') listeners.push(listener)
      },
      close: () => {
        closed += 1
      },
    }),
  })
  const emit = (data: string): void => {
    for (const listener of listeners) listener({ data })
  }
  emit('{"revision":"rev-1"}')
  emit('not-json')
  emit('{"revision":42}')
  assert.deepEqual(seen, [])
  emit('{"revision":"rev-2"}')
  emit('{"revision":"rev-2"}')
  assert.deepEqual(seen, ['rev-2'])
  // 热替换可以连续发生：再来一个新 revision 继续通知。
  emit('{"revision":"rev-3"}')
  assert.deepEqual(seen, ['rev-2', 'rev-3'])
  stop()
  assert.equal(closed, 1)
})

test('启动图读取失败回落到空启动图：404 与坏 JSON 都静默', async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = (async () => ({ ok: false })) as unknown as typeof fetch
    assert.deepEqual(await loadPluginBoot(), { release: null, revision: null, entries: [], warnings: [] })
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => {
        throw new SyntaxError('bad json')
      },
    })) as unknown as typeof fetch
    assert.deepEqual(await loadPluginBoot(), { release: null, revision: null, entries: [], warnings: [] })
  } finally {
    globalThis.fetch = original
  }
})
