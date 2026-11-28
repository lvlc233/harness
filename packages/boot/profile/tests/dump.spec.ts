/**
 * `dumpConfig()` / `dumpConfigSchema()` 的契约测试：字段、最终行顺序、稳定性与
 * 两种行词汇表的枚举。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KNOWN_ROW_IDS, PROFILE_ENTRIES, dumpConfig, dumpConfigSchema, loadProfile, resolveComposeRows } from '../src/index.ts'
import type { ProfileBundle, ResolvedProfile, RowMount } from '../src/index.ts'

/**
 * 造一个只关心 id 与 config 的假行。
 * @param id - 行 id。
 * @param config - 行配置。
 * @returns 可挂载的假行。
 */
function row(id: string, config?: Readonly<Record<string, unknown>>): RowMount<unknown> {
  return {
    id,
    ...(config === undefined ? {} : { config }),
    mount: () => {},
  }
}

/** JSON Schema 里会被断言到的字段，足够按树读。 */
interface SchemaNode {
  /** draft 标识。 */
  $schema?: string
  /** 类型。 */
  type?: string
  /** 允许的属性。 */
  properties?: Record<string, SchemaNode>
  /** 数组元素。 */
  items?: SchemaNode
  /** 必填键。 */
  required?: readonly string[]
  /** 枚举值。 */
  enum?: readonly string[]
  /** 是否允许额外键。 */
  additionalProperties?: boolean
  /** 互斥分支。 */
  oneOf?: readonly SchemaNode[]
}

test('1) dumpConfig 输出最终行、sessionRows、目录与两类 warning', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-dump-'))
  const dir = join(home, 'profiles', 'demo')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'profile.json'), JSON.stringify({
    name: 'demo',
    bundles: ['@new-harness/bundle-core'],
    compose: [
      { id: 'b', disabled: true },
      { id: 'c', insert: { before: 'a' } },
      { id: 'ghost', disabled: true },
    ],
  }, null, 2), 'utf8')
  const profile = await loadProfile(home, 'demo')
  const bundles: readonly ProfileBundle<unknown, unknown>[] = [{
    id: 'fake',
    rows: [row('a'), row('b', { kept: 1 }), row('c', { n: 2 })],
    sessionRows: [row('s1'), row('s2')],
  }]
  const compose = resolveComposeRows(bundles, profile.compose)
  const parsed = JSON.parse(dumpConfig(profile, compose)) as {
    name: string
    dir: string
    bundles: string[]
    rows: Array<{ id: string; config?: Readonly<Record<string, unknown>> }>
    sessionRows: string[]
    profileWarnings: string[]
    composeWarnings: string[]
  }

  assert.equal(parsed.name, 'demo')
  assert.equal(parsed.dir, dir)
  assert.deepEqual(parsed.bundles, ['@new-harness/bundle-core'])
  // c 被挪到 a 之前，b 被删掉：顺序就是真实挂载顺序。
  assert.deepEqual(parsed.rows.map((entry) => entry.id), ['c', 'a'])
  assert.deepEqual(parsed.rows[0]?.config, { n: 2 })
  assert.equal(parsed.rows[1]?.config, undefined)
  assert.deepEqual(parsed.sessionRows, ['s1', 's2'])
  assert.deepEqual(parsed.profileWarnings, [])
  assert.ok(parsed.composeWarnings.some((warning) => warning.includes('unknown row "ghost"')))
  // 行对象只序列化 id/config，mount 函数不进 JSON。
  assert.equal('mount' in parsed.rows[0]!, false)
})

test('2) dumpConfig 稳定：键排序、warning 排序，行保持挂载顺序', () => {
  const profile: ResolvedProfile = {
    name: 'stable',
    entry: 'chat',
    dir: '/tmp/stable',
    bundles: ['b2', 'b1'],
    compose: [],
    rows: [],
    warnings: ['z-last', 'a-first'],
  }
  const compose = {
    rows: [row('second'), row('first')],
    sessionRows: [row('s-b'), row('s-a')],
    warnings: ['y', 'b'],
  }
  const first = dumpConfig(profile, compose)
  const second = dumpConfig(
    { ...profile, warnings: ['a-first', 'z-last'] },
    { ...compose, warnings: ['b', 'y'] },
  )
  assert.equal(first, second)
  assert.equal(first.endsWith('\n'), false)
  const parsed = JSON.parse(first) as {
    rows: Array<{ id: string }>
    sessionRows: string[]
    profileWarnings: string[]
    composeWarnings: string[]
  }
  // 数组保持顺序：行是挂载顺序，warning 排序。
  assert.deepEqual(parsed.rows.map((entry) => entry.id), ['second', 'first'])
  assert.deepEqual(parsed.sessionRows, ['s-b', 's-a'])
  assert.deepEqual(parsed.profileWarnings, ['a-first', 'z-last'])
  assert.deepEqual(parsed.composeWarnings, ['b', 'y'])
  // 对象键递归排序：bundles 在 name 之前。
  assert.ok(first.indexOf('"bundles"') < first.indexOf('"name"'))
})

test('3) dumpConfigSchema 的枚举、必填与 additionalProperties', () => {
  const schema = JSON.parse(dumpConfigSchema(['tool-fs', 'web', 'tool-fs'])) as SchemaNode
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema')
  assert.equal(schema.type, 'object')
  assert.equal(schema.additionalProperties, false)
  assert.deepEqual(
    Object.keys(schema.properties ?? {}).sort(),
    ['bundles', 'compose', 'entry', 'name', 'rows'],
  )
  assert.deepEqual(schema.properties?.entry?.enum, [...PROFILE_ENTRIES])

  const rows = schema.properties?.rows?.items
  assert.deepEqual(rows?.required, ['id'])
  assert.equal(rows?.additionalProperties, false)
  assert.deepEqual(rows?.properties?.id?.enum, [...KNOWN_ROW_IDS])
  assert.equal(rows?.properties?.disabled?.type, 'boolean')
  assert.equal(rows?.properties?.config?.type, 'object')

  const compose = schema.properties?.compose?.items
  assert.deepEqual(compose?.required, ['id'])
  assert.equal(compose?.additionalProperties, false)
  assert.deepEqual(compose?.properties?.id?.enum, ['tool-fs', 'web'])
  const insert = compose?.properties?.insert
  assert.equal(insert?.additionalProperties, false)
  assert.deepEqual(insert?.properties?.before?.enum, ['tool-fs', 'web'])
  assert.deepEqual(insert?.properties?.after?.enum, ['tool-fs', 'web'])
  assert.deepEqual(insert?.oneOf, [{ required: ['before'] }, { required: ['after'] }])

  // 同一组行 id 换个顺序得到同一份 schema。
  assert.equal(dumpConfigSchema(['web', 'tool-fs']), dumpConfigSchema(['tool-fs', 'web']))
})
