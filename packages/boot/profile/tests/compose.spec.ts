/**
 * bundle 加载与 compose 打补丁的契约测试：顺序、叠加、disabled、整行 config
 * 替换、insert 定位、warning，以及装配时把行配置传给 `mount()`。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { applyRows, loadBundles, resolveComposeRows } from '../src/index.ts'
import type { ComposeOverride, ProfileBundle, RowMount } from '../src/index.ts'

/** 记一次挂载、返回一个空实现的假行。 */
function row(id: string, seen?: string[], config?: Readonly<Record<string, unknown>>): RowMount<{ seen: string[] }> {
  return {
    id,
    ...(config === undefined ? {} : { config }),
    mount: (_ctx, input) => {
      seen?.push(id)
      input.seen.push(id)
    },
  }
}

/**
 * 拼一个模块导出。
 * @param value - 模块对象。
 * @returns 注入用的加载器。
 */
function moduleOf(value: unknown): () => Promise<unknown> {
  return () => Promise.resolve(value)
}

test('1) loadBundles 按名字顺序加载，缺 profileBundle 时读顶层 rows/sessionRows', async () => {
  const loaded: string[] = []
  const bundles = await loadBundles<{ seen: string[] }, undefined>([
    '@new-harness/bundle-a',
    '@new-harness/bundle-b',
  ], {
    importModule: async (name) => {
      loaded.push(name)
      return name.endsWith('a')
        ? { profileBundle: { rows: [row('a1'), row('a2')] } }
        : { rows: [row('b1')], sessionRows: [row('b2')] }
    },
  })
  assert.deepEqual(loaded, ['@new-harness/bundle-a', '@new-harness/bundle-b'])
  assert.deepEqual(bundles.map((bundle) => bundle.id), ['@new-harness/bundle-a', '@new-harness/bundle-b'])
  assert.deepEqual(bundles[0]?.rows.map((entry) => entry.id), ['a1', 'a2'])
  assert.equal(bundles[1]?.sessionRows?.[0]?.id, 'b2')
})

test('2) loadBundles：导入失败、缺导出、非法行都抛错并带 bundle 名', async () => {
  await assert.rejects(
    () => loadBundles(['@new-harness/broken'], {
      importModule: async () => {
        throw new Error('boom')
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /cannot load bundle "@new-harness\/broken"/)
      assert.match(error.message, /boom/)
      return true
    },
  )
  await assert.rejects(
    () => loadBundles(['@new-harness/no-rows'], { importModule: moduleOf({}) }),
    /"@new-harness\/no-rows" did not export profileBundle or rows/,
  )
  await assert.rejects(
    () => loadBundles(['@new-harness/bad-row'], {
      importModule: moduleOf({ profileBundle: { rows: [{ id: 'x' }] } }),
    }),
    /"@new-harness\/bad-row": profileBundle\.rows\[0\] \("x"\)\.mount must be a function/,
  )
  await assert.rejects(
    () => loadBundles(['@new-harness/bad-rows'], {
      importModule: moduleOf({ profileBundle: { rows: 'nope' } }),
    }),
    /profileBundle\.rows must be an array/,
  )
})

test('3) resolveComposeRows 按 bundle 顺序叠加；跨 bundle 重复 id 后者覆盖前者并沿用首个位置', () => {
  const bundles: readonly ProfileBundle<{ seen: string[] }>[] = [
    { id: 'one', rows: [row('a'), row('b'), row('c')] },
    { id: 'two', rows: [row('d'), row('b', undefined, { replaced: true })] },
  ]
  const resolved = resolveComposeRows(bundles)
  assert.deepEqual(resolved.rows.map((entry) => entry.id), ['a', 'b', 'c', 'd'])
  assert.deepEqual(resolved.rows[1]?.config, { replaced: true })
  assert.deepEqual(resolved.sessionRows, [])
  assert.deepEqual(resolved.warnings, [])
})

test('4) disabled 删除行；config 整行替换（不深合并）；未知 id 记 warning', () => {
  const bundles: readonly ProfileBundle<{ seen: string[] }>[] = [
    {
      rows: [
        row('a', undefined, { keep: 1, drop: 2 }),
        row('b'),
        row('c'),
      ],
      sessionRows: [row('s1'), row('s2')],
    },
  ]
  const overrides: readonly ComposeOverride[] = [
    { id: 'c', disabled: true },
    { id: 'a', config: { only: true } },
    { id: 's2', config: { session: true } },
    { id: 'ghost', disabled: true },
  ]
  const resolved = resolveComposeRows(bundles, overrides)
  assert.deepEqual(resolved.rows.map((entry) => entry.id), ['a', 'b'])
  assert.deepEqual(resolved.rows[0]?.config, { only: true })
  assert.deepEqual(resolved.sessionRows.map((entry) => entry.id), ['s1', 's2'])
  assert.deepEqual(resolved.sessionRows[1]?.config, { session: true })
  assert.ok(resolved.warnings.some((warning) => warning.includes('unknown row "ghost"')))
})

test('5) insert.before / insert.after 重排已有行，锚点缺失只 warning 并保持原位', () => {
  const bundles: readonly ProfileBundle<{ seen: string[] }>[] = [
    { rows: [row('a'), row('b'), row('c'), row('d')] },
  ]
  const moved = resolveComposeRows(bundles, [
    { id: 'd', insert: { before: 'a' } },
    { id: 'a', insert: { after: 'c' } },
  ])
  // d 先挪到最前 → d a b c；再把 a 挪到 c 后面 → d b c a。
  assert.deepEqual(moved.rows.map((entry) => entry.id), ['d', 'b', 'c', 'a'])
  assert.deepEqual(moved.warnings, [])

  const missing = resolveComposeRows(bundles, [{ id: 'b', insert: { before: 'nope' } }])
  assert.deepEqual(missing.rows.map((entry) => entry.id), ['a', 'b', 'c', 'd'])
  assert.ok(missing.warnings.some((warning) => warning.includes('insert anchor "nope" not found')))
})

test('6) compose 覆盖能落到 sessionRows 上，两批行都按覆盖后的顺序返回', () => {
  const bundles: readonly ProfileBundle<{ seen: string[] }, { seen: string[] }>[] = [
    {
      rows: [row('a')],
      sessionRows: [row('s-title'), row('s-feedback'), row('s-goal')],
    },
  ]
  const resolved = resolveComposeRows(bundles, [
    { id: 's-goal', insert: { before: 's-title' } },
    { id: 's-feedback', disabled: true },
  ])
  assert.deepEqual(resolved.rows.map((entry) => entry.id), ['a'])
  assert.deepEqual(resolved.sessionRows.map((entry) => entry.id), ['s-goal', 's-title'])
})

test('7) applyRows 把 row.config 作为第三个参数交给 mount', async () => {
  const ctx = new Context()
  const seen: Array<[string, unknown]> = []
  const rows: readonly RowMount<{ seen: string[] }>[] = [
    {
      id: 'configured',
      config: { strategy: 'summary' },
      mount: (_ctx, _input, config) => {
        seen.push(['configured', config])
      },
    },
    {
      id: 'plain',
      mount: (_ctx, _input, config) => {
        seen.push(['plain', config])
      },
    },
  ]
  await applyRows(ctx, rows, { seen: [] })
  assert.deepEqual(seen, [['configured', { strategy: 'summary' }], ['plain', undefined]])
  await ctx.fiber.dispose()
})
