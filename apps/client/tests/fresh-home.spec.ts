/**
 * fresh home 的回归：store 初始状态不得再塞种子项目 / 通知 / 文件。
 *
 * 这些数据以前来自 `client-ui/core/seed.ts`，让空工作台显示虚构的
 * `harness/packhub` 项目、假通知和假文件树。项目现在只来自 `/api/status`，
 * 通知只来自真实运行事件，文件树由 FilesView 直接读 `/api/tree`；没有真实
 * 数据时三者都必须是空数组，由界面显示空态。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

// store.ts 初始化时会读 localStorage、注册 beforeunload，harness-runtime 会读
// location.search；Node 里没有这些浏览器全局，这里只补加载期需要的最小替身。
const scope = globalThis as unknown as Record<string, unknown>
scope.location ??= { search: '' }
scope.window ??= { addEventListener() {}, innerWidth: 1280, setTimeout, clearTimeout }
scope.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} }

const { useUIStore } = await import('@new-harness/client-ui-core/store')
const { suggestions } = await import('@new-harness/client-ui-core/suggestions')

test('fresh home 不包含种子项目 / 通知 / 文件树', () => {
  const state = useUIStore.getState()

  // 项目列表在 connectHarness 拉到真实工作区前为空，不回落样例数据。
  assert.deepEqual(state.projects, [])
  assert.equal(state.activeProjectId, '')

  // 通知只来自真实运行事件；通知浮层自己显示“没有通知”。
  assert.deepEqual(state.notifications, [])

  // 文件树只来自 `/api/tree`（store.refreshFiles + FilesView），初始为空且未拉取。
  assert.deepEqual(state.files, [])
  assert.equal(state.filesLoaded, false)
  assert.equal(state.filesError, undefined)
  assert.equal(typeof state.refreshFiles, 'function')

  // 最近读取只来自真实 openFiles，初始为空；Inspector 显示空态而不是固定路径。
  assert.deepEqual(state.openFiles, [])
  assert.equal(state.fileProjectId, null)

  // 会话同样只来自宿主 `/api/sessions`。
  assert.deepEqual(state.sessions, [])

  // 空态建议卡片是静态 UI 文案，不是伪造的项目 / 会话 / 文件事实，保留。
  assert.ok(suggestions.length > 0)
  const serialized = JSON.stringify(state)
  assert.equal(serialized.includes('packhub'), false)
  assert.equal(serialized.includes('api-scout'), false)
  assert.equal(serialized.includes('layout-auditor'), false)
})
