/**
 * `packages/client-ui/*` 的覆盖口径：不写逐组件单测，由这一条把“行装配契约”
 * 钉住，其余浏览器行为由 `apps/client` 的 tsc 与页面验收覆盖。
 *
 * 13 个 client-ui 包里，9 个导出 `manifest` 行（chat/files/tasks/insights/
 * extensions/settings/terminal/palette/inspector），它们由 `apps/client/src/ui/
 * defaults.ts` 收集成 `DEFAULT_ROWS`，再交给 `resolveRows()` 按 slot 分组；
 * core/kit/shell 是共享运行时与骨架，plugin-host 是插件宿主；都不是行，不参与装配。
 *
 * 这里只导入 `DEFAULT_ROWS` 与 `resolveRows`，真实渲染留给浏览器：组件是
 * React 组件，逐组件断言等于重复测 React 与样式。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

// store.ts 初始化时会读 localStorage、注册 beforeunload，harness-runtime 会读
// location.search；Node 里没有这些浏览器全局，这里只补加载期需要的最小替身。
const scope = globalThis as unknown as Record<string, unknown>
scope.location ??= { search: '' }
scope.window ??= { addEventListener() {}, innerWidth: 1280, setTimeout, clearTimeout }
scope.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} }

const { DEFAULT_ROWS } = await import('../src/ui/defaults.ts')
const { resolveRows } = await import('../src/ui/rows.ts')

/** 不导出行的 client-ui 包：共享运行时（core）、基础件（kit）与骨架（shell）、插件宿主（plugin-host）。 */
const SHARED_PACKAGES = ['core', 'kit', 'plugin-host', 'shell'] as const

/** 从 `<packages/client-ui>/<name>/src/index.ts` 里读出的 manifest 摘要。 */
interface ClientUiManifest {
  /** 包目录名，`client-ui-` 之后的部分。 */
  readonly dir: string
  /** 清单里的行 id。 */
  readonly id: string
  /** 清单里的 slot。 */
  readonly slot: string
}

/**
 * 扫描 client-ui 包的 manifest 声明，不 import 组件。
 * @returns 每个包名与它声明的行；没有 manifest 的包记为 undefined。
 */
async function scanManifests(): Promise<{
  readonly withManifest: ClientUiManifest[]
  readonly withoutManifest: string[]
}> {
  const root = fileURLToPath(new URL('../../../packages/client-ui/', import.meta.url))
  const names = (await readdir(root, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  const withManifest: ClientUiManifest[] = []
  const withoutManifest: string[] = []
  for (const dir of names) {
    const source = await readFile(join(root, dir, 'src', 'index.ts'), 'utf8')
    const match = /export const manifest = \{ id: '([^']+)', slot: '([^']+)'/.exec(source)
    if (match === null) {
      withoutManifest.push(dir)
      continue
    }
    withManifest.push({ dir, id: match[1]!, slot: match[2]! })
  }
  return { withManifest, withoutManifest }
}

test('1) 行包的 manifest 全部装配进 DEFAULT_ROWS，槽位与顺序固定', () => {
  assert.deepEqual(DEFAULT_ROWS.map((row: { id: string; slot: string }) => [row.id, row.slot]), [
    ['chat', 'stage'],
    ['files', 'stage'],
    ['tasks', 'stage'],
    ['insights', 'stage'],
    ['extensions', 'stage'],
    ['settings', 'overlay'],
    ['terminal', 'overlay'],
    ['palette', 'overlay'],
    ['inspector', 'inspector'],
  ])
  // 每个组件都必须存在：函数组件直接是函数，`lazy()` 包过的行是对象。
  for (const row of DEFAULT_ROWS) {
    assert.ok(row.component, `${row.id} 行缺少组件`)
    assert.equal(typeof row.component === 'function' || typeof row.component === 'object', true)
  }
})

test('2) 每个导出 manifest 的 client-ui 包都在行装配里；只有 core/kit/shell/plugin-host 豁免', async () => {
  const { withManifest, withoutManifest } = await scanManifests()
  assert.equal(withManifest.length, 9)
  assert.deepEqual(withoutManifest, [...SHARED_PACKAGES])

  const assembled = new Map(DEFAULT_ROWS.map((row: { id: string; slot: string }) => [row.id, row.slot]))
  for (const manifest of withManifest) {
    assert.equal(assembled.get(manifest.id), manifest.slot, `${manifest.dir} 的 manifest 未按原槽位装配`)
  }
  assert.deepEqual([...assembled.keys()].sort(), withManifest.map((manifest) => manifest.id).sort())
})

test('3) 行装配按 slot 分组，浏览器里的页面由这些行组成', () => {
  const rows = resolveRows(DEFAULT_ROWS)
  assert.deepEqual(rows.stage.map((row: { id: string }) => row.id), ['chat', 'files', 'tasks', 'insights', 'extensions'])
  assert.deepEqual(rows.overlay.map((row: { id: string }) => row.id), ['settings', 'terminal', 'palette'])
  assert.deepEqual(rows.inspector.map((row: { id: string }) => row.id), ['inspector'])
})
