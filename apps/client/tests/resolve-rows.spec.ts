/**
 * UI 行解析的契约测试：slot 分组、覆盖、禁用、`use` 换组件与 order 排序。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveRows, type UiRow } from '../src/ui/rows.ts'

/** 占位组件；行解析只比较组件引用，不渲染。 */
function placeholder(): null {
  return null
}

const Chat = placeholder
const Files = placeholder
const Tasks = placeholder
const Settings = placeholder
const Activity = placeholder

/** 五个 slot 上的默认行，顺序与 `DEFAULT_ROWS` 一致。 */
const defaults: readonly UiRow[] = [
  { id: 'chat', slot: 'stage', component: Chat, title: '对话' },
  { id: 'files', slot: 'stage', component: Files, title: '文件' },
  { id: 'tasks', slot: 'stage', component: Tasks, title: '任务' },
  { id: 'settings', slot: 'overlay', component: Settings, title: '设置' },
  { id: 'activity', slot: 'inspector', component: Activity, title: '活动' },
]

test('按 slot 分组并保留默认顺序', () => {
  const rows = resolveRows(defaults)
  assert.deepEqual(rows.stage.map((row) => row.id), ['chat', 'files', 'tasks'])
  assert.deepEqual(rows.overlay.map((row) => row.id), ['settings'])
  assert.deepEqual(rows.inspector.map((row) => row.id), ['activity'])
})

test('覆盖标题与 order，未提到的行保持默认', () => {
  const rows = resolveRows(defaults, [
    { id: 'files', title: '文件（改过）' },
    { id: 'settings', order: 5 },
  ])
  assert.equal(rows.stage.find((row) => row.id === 'files')?.title, '文件（改过）')
  assert.equal(rows.stage.find((row) => row.id === 'chat')?.title, '对话')
  assert.equal(rows.overlay[0]?.order, 5)
})

test('disabled 删除行，之后同名覆盖不再复活它', () => {
  const rows = resolveRows(defaults, [
    { id: 'settings', disabled: true },
    { id: 'settings', title: '设置' },
  ])
  assert.deepEqual(rows.overlay, [])
})

test('use 换成另一个现有行的组件，id 与 slot 保持不变', () => {
  const rows = resolveRows(defaults, [{ id: 'tasks', use: 'chat' }])
  const tasks = rows.stage.find((row) => row.id === 'tasks')
  assert.equal(tasks?.component, Chat)
  assert.equal(tasks?.slot, 'stage')
  assert.equal(tasks?.title, '任务')
})

test('use 指向的中间行也可以再被覆盖，串起来生效', () => {
  const rows = resolveRows(defaults, [
    { id: 'chat', use: 'files' },
    { id: 'tasks', use: 'chat' },
  ])
  assert.equal(rows.stage.find((row) => row.id === 'tasks')?.component, Files)
})

test('order 排序：缺省为 0，相等时保持默认顺序', () => {
  const rows = resolveRows(defaults, [
    { id: 'tasks', order: -1 },
    { id: 'files', order: 1 },
  ])
  assert.deepEqual(rows.stage.map((row) => row.id), ['tasks', 'chat', 'files'])
})

test('未知 id 的覆盖被忽略，不新增行', () => {
  const rows = resolveRows(defaults, [{ id: 'nope', title: '不存在' }])
  assert.deepEqual(rows.stage.map((row) => row.id), ['chat', 'files', 'tasks'])
})

test('不改写入参：默认行保持原样', () => {
  resolveRows(defaults, [{ id: 'chat', order: 9, title: '改过' }])
  const chat = defaults.find((row) => row.id === 'chat')
  assert.equal(chat?.title, '对话')
  assert.equal(chat?.order, undefined)
})
