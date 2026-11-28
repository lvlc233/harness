/**
 * UI 插件运行时的纯函数契约：归一化丢弃非法行、同 id 覆盖内建行、新 id 追加、
 * 多插件按顺序合并，以及宿主 React 绑定透传。不触碰浏览器 API。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import {
  mergePluginRows,
  normalizePlugin,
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

test('合法插件行通过，可选字段按类型保留', () => {
  const defs = normalizePlugin({
    rows: [
      { id: 'plug-a', slot: 'stage', title: '插件 A', order: 2, render: renderA },
      { id: 'plug-b', slot: 'overlay', render: renderA },
      { id: 'plug-c', slot: 'inspector', title: 42, order: Number.NaN, render: renderA },
    ],
  })
  assert.deepEqual(defs.map((def) => def.id), ['plug-a', 'plug-b', 'plug-c'])
  assert.equal(defs[0]?.slot, 'stage')
  assert.equal(defs[0]?.title, '插件 A')
  assert.equal(defs[0]?.order, 2)
  assert.equal(defs[0]?.render, renderA)
  assert.equal(defs[1]?.title, undefined)
  assert.equal(defs[1]?.order, undefined)
  // 可选的 title/order 类型不对时只丢这个字段，行本身照收。
  assert.equal(defs[2]?.title, undefined)
  assert.equal(defs[2]?.order, undefined)
})

test('非法插件行被丢弃，合法行不受影响', () => {
  const defs = normalizePlugin({
    rows: [
      { id: '', slot: 'stage', render: renderA },
      { slot: 'stage', render: renderA },
      { id: 42, slot: 'stage', render: renderA },
      { id: 'bad-slot', slot: 'sidebar', render: renderA },
      { id: 'bad-render', slot: 'stage', render: 'nope' },
      null,
      'string',
      { id: 'ok', slot: 'inspector', render: renderA },
    ],
  })
  assert.deepEqual(defs.map((def) => def.id), ['ok'])
})

test('不认识的整体形状归一化为空，不抛错', () => {
  assert.deepEqual(normalizePlugin(null), [])
  assert.deepEqual(normalizePlugin('plugin'), [])
  assert.deepEqual(normalizePlugin({}), [])
  assert.deepEqual(normalizePlugin({ rows: 'not-an-array' }), [])
})

test('同 id 覆盖内建行：组件、标题、排序、slot 都换成插件的', () => {
  const rows = mergePluginRows(defaults, [
    { id: 'settings', slot: 'stage', title: '插件设置', order: 7, render: renderA },
  ])
  const settings = rows.find((row) => row.id === 'settings')
  assert.equal(rows.filter((row) => row.id === 'settings').length, 1)
  assert.notEqual(settings?.component, defaults[1]?.component)
  assert.equal(settings?.slot, 'stage')
  assert.equal(settings?.title, '插件设置')
  assert.equal(settings?.order, 7)
})

test('新 id 追加到末尾，内建行保持原顺序', () => {
  const rows = mergePluginRows(defaults, [
    { id: 'plug-a', slot: 'stage', render: renderA },
    { id: 'plug-b', slot: 'inspector', render: renderB },
  ])
  assert.deepEqual(rows.map((row) => row.id), ['chat', 'settings', 'plug-a', 'plug-b'])
})

test('多个插件按顺序合并：后一个插件的同 id 行覆盖前一个', () => {
  const first: UiPluginRowDef[] = normalizePlugin({
    rows: [{ id: 'chat', slot: 'stage', title: '第一个插件', render: renderA }],
  })
  const second: UiPluginRowDef[] = normalizePlugin({
    rows: [
      { id: 'chat', slot: 'stage', title: '第二个插件', render: renderB },
      { id: 'extra', slot: 'overlay', render: renderB },
    ],
  })
  const rows = mergePluginRows(defaults, [...first, ...second])
  assert.equal(rows.find((row) => row.id === 'chat')?.title, '第二个插件')
  assert.deepEqual(rows.map((row) => row.id), ['chat', 'settings', 'extra'])
})

test('插件行组件调用时拿到行属性与宿主 React 绑定', () => {
  let seenProps: Record<string, unknown> | undefined
  let seenApi: UiPluginApi | undefined
  const defs = normalizePlugin({
    rows: [{
      id: 'spy',
      slot: 'stage',
      render: (props, api) => {
        seenProps = props
        seenApi = api
        return null
      },
    }],
  })
  const row = mergePluginRows([], defs)[0]
  assert.ok(row !== undefined)
  row.component({ sessionId: 's1' })
  assert.deepEqual(seenProps, { sessionId: 's1' })
  assert.equal(seenApi?.React, React)
  assert.equal(seenApi?.h, React.createElement)
  assert.equal(seenApi?.Fragment, React.Fragment)
})

test('不改入参：默认行与插件声明保持原样', () => {
  const pluginRows: readonly UiPluginRowDef[] = [
    { id: 'chat', slot: 'overlay', title: '插件对话', order: 9, render: renderA },
  ]
  mergePluginRows(defaults, pluginRows)
  assert.equal(defaults.length, 2)
  assert.equal(defaults[0]?.title, '对话')
  assert.equal(defaults[0]?.order, 0)
  assert.equal(pluginRows.length, 1)
  assert.equal(pluginRows[0]?.title, '插件对话')
  assert.equal('component' in pluginRows[0]!, false)
})
