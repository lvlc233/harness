/**
 * 插件展示模型的纯函数契约：状态、依赖文本与权限声明归一化。
 *
 * 这些判定不依赖 React，组件测试只关心渲染；这里钉住“后端没报就显示未提供”。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  dependencyText,
  permissionView,
  pluginCardStatus,
  pluginDotStatus,
  pluginStatusLabel,
} from '../src/plugin-view.ts'
import type { PluginViewRow } from '../src/plugin-view.ts'

/** 构造一行插件。 */
function row(overrides: Partial<PluginViewRow> = {}): PluginViewRow {
  return { name: 'alpha', ...overrides }
}

test('状态标签覆盖全部后端状态，未知值不假装成功', () => {
  assert.equal(pluginStatusLabel('loaded'), '已加载')
  assert.equal(pluginStatusLabel('failed'), '加载失败')
  assert.equal(pluginStatusLabel('disabled'), '已禁用')
  assert.equal(pluginStatusLabel('blocked'), '依赖阻塞')
  assert.equal(pluginStatusLabel(undefined), '状态未知')

  assert.equal(pluginCardStatus('loaded'), 'connected')
  assert.equal(pluginCardStatus('failed'), 'error')
  assert.equal(pluginCardStatus('disabled'), 'disabled')
  assert.equal(pluginCardStatus('blocked'), 'blocked')
  assert.equal(pluginDotStatus('blocked'), 'connecting')
})

test('依赖文本区分空依赖与真实依赖', () => {
  assert.equal(dependencyText(row()), '无依赖')
  assert.equal(dependencyText(row({ dependencies: { beta: '^1.0.0', gamma: '*' } })), 'beta@^1.0.0、gamma@*')
})

test('权限声明：只有后端报了 tools 才算声明', () => {
  assert.deepEqual(permissionView(row({ permissions: { tools: ['lookup'] } })), {
    kind: 'declared',
    tools: ['lookup'],
    services: [],
  })
  assert.deepEqual(permissionView(row({ permissions: { tools: ['lookup'], services: ['cache'] } })), {
    kind: 'declared',
    tools: ['lookup'],
    services: ['cache'],
  })
  assert.deepEqual(permissionView(row()), { kind: 'missing' })
  // 空 tools 是“声明了但没有工具”，仍然算声明，不能折叠成“未提供”。
  assert.deepEqual(permissionView(row({ permissions: { tools: [] } })), {
    kind: 'declared',
    tools: [],
    services: [],
  })
})
