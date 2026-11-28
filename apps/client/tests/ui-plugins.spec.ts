/**
 * UI 插件运行时的纯函数契约：启动图校验、同 id 覆盖、inject 应用顺序、
 * 惰性加载只执行一次、revision 变化触发重载。不触碰浏览器 API（import、
 * EventSource 与 reload 都是注入的替身）。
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
  type PluginRenderTable,
  type UiPluginApi,
  type UiPluginRowDef,
} from '../src/ui/plugins.ts'
import type { UiRow } from '../src/ui/rows.ts'

/** 占位组件；行解析只比较组件引用，不渲染。 */
function placeholder(): null {
  return null
}

/** 另一个占位组件，用于区分不同来源的行。 */
function placeholderB(): null {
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

/**
 * 造一个启动图条目。
 *
 * @param id - 插件包名。
 * @param rows - 行声明。
 * @param inject - 依赖的插件包名。
 * @returns 条目。
 */
function entryOf(id: string, rows: UiPluginRowDef[], inject: string[] = []): PluginBootEntry {
  return { id, url: `/ui-plugins/${id}/client.js`, inject, rows }
}

/**
 * 造一个启动图。
 *
 * @param entries - 已排好序的条目。
 * @param revision - 启动图 revision。
 * @returns 启动图。
 */
function bootOf(entries: PluginBootEntry[], revision: string | null = 'rev-1'): PluginBoot {
  return { revision, entries, warnings: [] }
}

test('合法插件行通过，可选字段按类型保留', () => {
  const boot = parsePluginBoot({
    revision: 'rev-1',
    entries: [{
      id: '@local/plug',
      url: '/ui-plugins/plug/client.js',
      rows: [
        { id: 'plug-a', slot: 'stage', title: '插件 A', order: 2 },
        { id: 'plug-b', slot: 'overlay' },
        { id: 'plug-c', slot: 'inspector', title: 42, order: Number.NaN },
      ],
    }],
  })
  const rows = boot.entries[0]?.rows ?? []
  assert.deepEqual(rows.map((def) => def.id), ['plug-a', 'plug-b', 'plug-c'])
  assert.equal(rows[0]?.slot, 'stage')
  assert.equal(rows[0]?.title, '插件 A')
  assert.equal(rows[0]?.order, 2)
  assert.equal(rows[1]?.title, undefined)
  assert.equal(rows[1]?.order, undefined)
  // 可选的 title/order 类型不对时只丢这个字段，行本身照收。
  assert.equal(rows[2]?.title, undefined)
  assert.equal(rows[2]?.order, undefined)
})

test('非法插件行被丢弃，合法行不受影响', () => {
  const boot = parsePluginBoot({
    entries: [{
      id: '@local/plug',
      url: '/ui-plugins/plug/client.js',
      rows: [
        { id: '', slot: 'stage' },
        { slot: 'stage' },
        { id: 42, slot: 'stage' },
        { id: 'bad-slot', slot: 'sidebar' },
        null,
        'string',
        { id: 'ok', slot: 'inspector' },
      ],
    }],
  })
  const rows = boot.entries[0]?.rows ?? []
  assert.deepEqual(rows.map((def) => def.id), ['ok'])
})

test('不认识的整体形状归一化为空，不抛错', () => {
  const empty: PluginBoot = { revision: null, entries: [], warnings: [] }
  assert.deepEqual(parsePluginBoot(null), empty)
  assert.deepEqual(parsePluginBoot('plugin'), empty)
  assert.deepEqual(parsePluginBoot({}), empty)
  assert.deepEqual(parsePluginBoot({ entries: 'not-an-array' }), empty)
})

test('同 id 覆盖内建行：组件、标题、排序、slot 都换成插件的', () => {
  const pluginRows = createPluginRuntime(bootOf([
    entryOf('@local/override', [{ id: 'settings', slot: 'stage', title: '插件设置', order: 7 }]),
  ])).rows
  const rows = mergePluginRows(defaults, pluginRows)
  const settings = rows.find((row) => row.id === 'settings')
  assert.equal(rows.filter((row) => row.id === 'settings').length, 1)
  assert.notEqual(settings?.component, defaults[1]?.component)
  assert.equal(settings?.slot, 'stage')
  assert.equal(settings?.title, '插件设置')
  assert.equal(settings?.order, 7)
})

test('新 id 追加到末尾，内建行保持原顺序', () => {
  const pluginRows = createPluginRuntime(bootOf([
    entryOf('@local/plug', [
      { id: 'plug-a', slot: 'stage' },
      { id: 'plug-b', slot: 'inspector' },
    ]),
  ])).rows
  const rows = mergePluginRows(defaults, pluginRows)
  assert.deepEqual(rows.map((row) => row.id), ['chat', 'settings', 'plug-a', 'plug-b'])
})

test('多个插件按顺序合并：后一个插件的同 id 行覆盖前一个', () => {
  const first = createPluginRuntime(bootOf([
    entryOf('@local/one', [{ id: 'chat', slot: 'stage', title: '第一个插件' }]),
  ])).rows
  const second = createPluginRuntime(bootOf([
    entryOf('@local/two', [
      { id: 'chat', slot: 'stage', title: '第二个插件' },
      { id: 'extra', slot: 'overlay' },
    ]),
  ])).rows
  const rows = mergePluginRows(defaults, [...first, ...second])
  assert.equal(rows.find((row) => row.id === 'chat')?.title, '第二个插件')
  assert.deepEqual(rows.map((row) => row.id), ['chat', 'settings', 'extra'])
})

test('插件行渲染时拿到行属性与宿主 React 绑定', async () => {
  let seenProps: Record<string, unknown> | undefined
  let seenApplyApi: UiPluginApi | undefined
  let seenApi: UiPluginApi | undefined
  const runtime = createPluginRuntime(
    bootOf([entryOf('@local/spy', [{ id: 'spy', slot: 'stage' }])]),
    {
      importModule: async () => ({
        default: (api: UiPluginApi) => ({
          render: {
            spy: (props: Record<string, unknown>, renderApi: UiPluginApi) => {
              seenApplyApi = api
              seenProps = props
              seenApi = renderApi
              return null
            },
          },
        }),
      }),
    },
  )
  const table = await runtime.load('@local/spy')
  assert.ok(table !== undefined)
  renderPluginRow('@local/spy', 'spy', table, { sessionId: 's1' })
  assert.deepEqual(seenProps, { sessionId: 's1' })
  assert.equal(seenApplyApi?.React, React)
  assert.equal(seenApi?.React, React)
  assert.equal(seenApi?.h, React.createElement)
  assert.equal(seenApi?.Fragment, React.Fragment)
})

test('不改入参：默认行与插件声明保持原样', () => {
  const boot = bootOf([
    entryOf('@local/plug', [{ id: 'chat', slot: 'overlay', title: '插件对话', order: 9 }]),
  ])
  const pluginRows = createPluginRuntime(boot).rows
  mergePluginRows(defaults, pluginRows)
  assert.equal(defaults.length, 2)
  assert.equal(defaults[0]?.title, '对话')
  assert.equal(defaults[0]?.order, 0)
  assert.equal(pluginRows.length, 1)
  assert.equal(pluginRows[0]?.title, '插件对话')
  assert.equal('component' in (boot.entries[0]?.rows[0] ?? {}), false)
})

test('启动图校验：坏条目、坏行、重复 id 被丢弃，其余条目不受影响', () => {
  const boot = parsePluginBoot({
    revision: 'rev-9',
    warnings: ['宿主丢弃了某个插件', 42],
    entries: [
      {
        id: 'good',
        url: '/ui-plugins/good/client.js',
        inject: ['@local/missing', '', 42],
        rows: [
          { id: 'ok', slot: 'stage' },
          { id: 'bad-slot', slot: 'sidebar' },
          { id: '', slot: 'stage' },
        ],
      },
      { url: '/ui-plugins/no-id/client.js', rows: [] },
      { id: 'no-rows', url: '/ui-plugins/no-rows/client.js' },
      { id: 'bad-url', url: '', rows: [] },
      { id: 'good', url: '/ui-plugins/duplicate/client.js', rows: [] },
      'nope',
    ],
  })
  assert.equal(boot.revision, 'rev-9')
  assert.deepEqual(boot.entries.map((item) => item.id), ['good'])
  assert.deepEqual(boot.entries[0]?.rows.map((def) => def.id), ['ok'])
  assert.deepEqual(boot.entries[0]?.inject, ['@local/missing'])
  assert.deepEqual(boot.warnings, ['宿主丢弃了某个插件'])
})

test('插件行惰性加载：构造时不 import，同一插件多次加载只 apply 一次', async () => {
  let imports = 0
  let applies = 0
  const lazyLoads: Array<() => Promise<{ default: React.ComponentType<any> }>> = []
  const runtime = createPluginRuntime(
    bootOf([entryOf('@local/lazy', [
      { id: 'lazy-a', slot: 'stage' },
      { id: 'lazy-b', slot: 'stage' },
    ])]),
    {
      importModule: async () => {
        imports += 1
        return {
          default: () => {
            applies += 1
            return { render: { 'lazy-a': renderA, 'lazy-b': renderB } }
          },
        }
      },
      lazy: (load) => {
        lazyLoads.push(load)
        return placeholder
      },
    },
  )
  // 行已排好，但构造运行时、拿到组件都还没碰插件模块。
  assert.equal(runtime.rows.length, 2)
  assert.equal(lazyLoads.length, 2)
  assert.equal(imports, 0)
  assert.equal(applies, 0)
  // 两行并行触发首次渲染：同一个插件的模块与 apply 只走一次。
  await Promise.all([runtime.load('@local/lazy'), runtime.load('@local/lazy')])
  assert.equal(imports, 1)
  assert.equal(applies, 1)
  // 行自己的惰性加载器复用同一份缓存。
  const loaded = await Promise.all(lazyLoads.map((load) => load()))
  assert.equal(loaded.length, 2)
  assert.equal(imports, 1)
  assert.equal(applies, 1)
  assert.equal(runtime.rows[0]?.component, placeholder)
})

test('inject 依赖先应用；依赖缺失时当前插件不应用', async () => {
  const applied: string[] = []
  const warnings: string[] = []
  const runtime = createPluginRuntime(
    bootOf([
      entryOf('@local/b', [{ id: 'b', slot: 'stage' }], ['@local/a']),
      entryOf('@local/a', [{ id: 'a', slot: 'stage' }]),
      entryOf('@local/orphan', [{ id: 'orphan', slot: 'stage' }], ['@local/missing']),
    ]),
    {
      importModule: async (url) => ({
        default: () => {
          applied.push(url)
          return { render: {} }
        },
      }),
      warn: (message) => {
        warnings.push(message)
      },
    },
  )
  const b = await runtime.load('@local/b')
  assert.ok(b !== undefined)
  assert.deepEqual(applied, ['/ui-plugins/@local/a/client.js', '/ui-plugins/@local/b/client.js'])
  // 已应用过的依赖不重复 apply。
  await runtime.load('@local/a')
  assert.equal(applied.length, 2)
  const orphan = await runtime.load('@local/orphan')
  assert.equal(orphan, undefined)
  assert.ok(warnings.some((message) => message.includes('@local/missing')))
  assert.equal(applied.includes('/ui-plugins/@local/orphan/client.js'), false)
})

test('inject 成环不死循环，环上的插件各自只应用一次', async () => {
  const applied: string[] = []
  const runtime = createPluginRuntime(
    bootOf([
      entryOf('@local/x', [{ id: 'x', slot: 'stage' }], ['@local/y']),
      entryOf('@local/y', [{ id: 'y', slot: 'stage' }], ['@local/x']),
    ]),
    {
      importModule: async (url) => ({
        default: () => {
          applied.push(url)
          return { render: {} }
        },
      }),
    },
  )
  const table = await Promise.race([
    runtime.load('@local/x'),
    new Promise<undefined>((_, reject) => {
      setTimeout(() => reject(new Error('inject 成环卡死')), 1000)
    }),
  ])
  assert.ok(table !== undefined)
  assert.deepEqual(applied, ['/ui-plugins/@local/y/client.js', '/ui-plugins/@local/x/client.js'])
})

test('插件没声明某行的 render 时渲染 null 并告警，不抛错', () => {
  const warnings: string[] = []
  const table: PluginRenderTable = { render: { known: renderA } }
  assert.equal(renderPluginRow('@local/p', 'ghost', table, {}, (message) => warnings.push(message)), null)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0] ?? '', /ghost/)
  // 插件整体没应用成功时同样只留空这一行。
  assert.equal(renderPluginRow('@local/p', 'known', undefined, {}, (message) => warnings.push(message)), null)
  assert.equal(warnings.length, 2)
})

test('revision 变化触发重载，相同 revision、坏推送与关闭都静默', () => {
  const listeners: Array<(event: { data: string }) => void> = []
  let closed = 0
  let reloads = 0
  const stop = watchPluginRevision('rev-1', {
    reload: () => {
      reloads += 1
    },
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
  emit('{"no":"revision"}')
  assert.equal(reloads, 0)
  emit('{"revision":"rev-2"}')
  assert.equal(reloads, 1)
  // 已经在重载，后续推送不再重复触发。
  emit('{"revision":"rev-3"}')
  assert.equal(reloads, 1)
  stop()
  assert.equal(closed, 1)
})

test('启动图读取失败回落到空启动图：404 与坏 JSON 都静默', async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = (async () => ({ ok: false })) as unknown as typeof fetch
    assert.deepEqual(await loadPluginBoot(), { revision: null, entries: [], warnings: [] })
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => {
        throw new SyntaxError('bad json')
      },
    })) as unknown as typeof fetch
    assert.deepEqual(await loadPluginBoot(), { revision: null, entries: [], warnings: [] })
  } finally {
    globalThis.fetch = original
  }
})
