/**
 * host 行 bundle 的契约测试：行集合与顺序、行 `config` 的开关与覆盖、环境 hook
 * 与 system prompt 的 section 注册、压缩服务的挂载与 loop 事件桥接、插件默认
 * 关闭/禁用，以及 sessionRows 的禁用路径。
 *
 * 不启真实 harness、不调模型：Context 用只记 section/hook 的最小替身，压缩行用
 * 真实 Context（它要注册服务与事件监听）；目录用 mkdtemp 建、用完删。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { DEFAULT_ROUTE } from '@new-harness/bundle-core'
import type {
  BaseComposeInput,
  HarnessOptions,
  SessionComposeInput,
} from '@new-harness/bundle-core'
import { COMPACTION_CONFIG_SCHEMA, DEFAULT_HISTORY_BUDGET_TOKENS } from '@new-harness/compaction'
import RecordStore from '@new-harness/record'
import type { CallId, RecordId } from '@new-harness/record'
import { profileBundle, rows, sessionRows } from '../src/index.ts'

/** 一条被替身记下的 section 注册。 */
interface SectionRecord {
  readonly name: string
  readonly order?: number
  readonly text: string
}

/** 一条被替身记下的 hook 注册；`apply` 的入参是本文件里的最小 assembly。 */
interface HookRecord {
  readonly name: string
  readonly order?: number
  apply(assembly: AssemblyLike): AssemblyLike
}

/** 组装结果里本文件关心的字段。 */
interface AssemblyLike {
  readonly sections: readonly unknown[]
  readonly system: string
  readonly dynamic: readonly string[]
}

/** 只记 section/hook 的 Context 替身，可附加其它服务。 */
interface StubContext {
  /** 可直接传给 `row.mount()`；只实现了被用到的面。 */
  readonly ctx: Context
  /** 按注册顺序记下的 section。 */
  readonly sections: SectionRecord[]
  /** 按注册顺序记下的 hook。 */
  readonly hooks: HookRecord[]
}

/**
 * 造一个最小的 Context 替身。
 * @param extra - 行会读到的其它服务，例如 `sessionPersistence`。
 * @returns 替身与它的注册记录。
 */
function stubContext(extra: Record<string, unknown> = {}): StubContext {
  const sections: SectionRecord[] = []
  const hooks: HookRecord[] = []
  const stub = {
    context: {
      registerSection(section: SectionRecord): () => void {
        sections.push(section)
        return (): void => {
          const index = sections.indexOf(section)
          if (index >= 0) sections.splice(index, 1)
        }
      },
      registerHook(hook: HookRecord): () => void {
        hooks.push(hook)
        return (): void => {
          const index = hooks.indexOf(hook)
          if (index >= 0) hooks.splice(index, 1)
        }
      },
    },
    ...extra,
  }
  return { ctx: stub as unknown as Context, sections, hooks }
}

/**
 * 造一份最小组装输入。
 * @param cwd - 工作目录。
 * @param home - harness home。
 * @param options - 入口选项。
 * @returns 行共享的输入。
 */
function input(cwd: string, home: string, options: HarnessOptions = {}): BaseComposeInput {
  return {
    options,
    cwd,
    home,
    state: { route: DEFAULT_ROUTE, llmWarnings: [], plugins: [] },
  }
}

/**
 * 造一份会后会话输入；`opened`/`agent` 只用来满足类型，被测的禁用行不读它们。
 * @param base - 组装输入。
 * @returns 会话行输入。
 */
function sessionInput(base: BaseComposeInput): SessionComposeInput {
  return { ...base, opened: { sessionId: 's1' } as never, agent: {} as never }
}

/**
 * 建一个临时目录。
 * @returns 目录绝对路径。
 */
async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'harness-bundle-host-'))
}

/**
 * 按 id 取一行。
 * @param id - 行 id。
 * @returns 该行。
 */
function row(id: string) {
  const found = rows.find((candidate) => candidate.id === id)
  assert.ok(found, `缺少行 ${id}`)
  return found
}

/**
 * 按 id 取一行 session 行。
 * @param id - 行 id。
 * @returns 该行。
 */
function sessionRow(id: string) {
  const found = sessionRows.find((candidate) => candidate.id === id)
  assert.ok(found, `缺少 session 行 ${id}`)
  return found
}

/**
 * 造一份不读目录的组装输入；压缩行只挂服务与事件，不读 cwd/home。
 * @returns 行共享的输入。
 */
function compactionInput(): BaseComposeInput {
  return {
    options: {},
    cwd: process.cwd(),
    home: process.cwd(),
    state: { route: DEFAULT_ROUTE, llmWarnings: [], plugins: [] },
  }
}

test('1) 两批行的集合、顺序与 profileBundle 声明', () => {
  assert.deepEqual(rows.map((entry) => entry.id), [
    'environment',
    'present',
    'subagents',
    'delegate',
    'team',
    'telemetry',
    'system-prompt',
    'project-instructions',
    'plugins',
    'compaction',
  ])
  assert.deepEqual(sessionRows.map((entry) => entry.id), [
    'session-title',
    'feedback',
    'schedule',
    'goal',
  ])
  assert.equal(profileBundle.id, '@new-harness/bundle-host')
  assert.equal(profileBundle.rows, rows)
  assert.equal(profileBundle.sessionRows, sessionRows)
  assert.equal(Object.isFrozen(rows), true)
  assert.equal(Object.isFrozen(sessionRows), true)
})

test('2) environment 行：默认挂 hook，config.enabled=false 不挂', async () => {
  const cwd = await tempDir()
  const home = await tempDir()
  try {
    const enabled = stubContext()
    const unmount = await row('environment').mount(enabled.ctx, input(cwd, home))
    assert.equal(typeof unmount, 'function')
    assert.equal(enabled.hooks.length, 1)
    const hook = enabled.hooks[0]!
    assert.equal(hook.name, 'environment')
    assert.equal(hook.order, 50)
    const assembly: AssemblyLike = { sections: [], system: '', dynamic: [] }
    const applied = hook.apply(assembly)
    assert.doesNotMatch(applied.system, /Current time:/)
    assert.equal(applied.dynamic.length, 1)
    assert.match(applied.dynamic[0]!, /^Current time: .+/)
    assert.match(applied.system, new RegExp(`Working directory: ${cwd.replace(/\\/g, '\\\\')}`))
    // 行把清理函数原样交出：调用它，hook 从 context 上撤掉。
    ;(unmount as () => void)()
    assert.equal(enabled.hooks.length, 0)

    const disabled = stubContext()
    assert.equal(
      await row('environment').mount(disabled.ctx, input(cwd, home, { environment: true }), { enabled: false }),
      undefined,
    )
    assert.equal(disabled.hooks.length, 0)
  } finally {
    await rm(cwd, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

test('3) system-prompt 行：默认文案、config.text 覆盖与选项回落', async () => {
  const cwd = await tempDir()
  const home = await tempDir()
  try {
    const defaults = stubContext()
    await row('system-prompt').mount(defaults.ctx, input(cwd, home))
    assert.deepEqual(defaults.sections.map((section) => [section.name, section.order]), [['harness', 0]])
    assert.match(defaults.sections[0]!.text, /You are a coding agent running inside new-harness/)

    const configured = stubContext()
    await row('system-prompt').mount(configured.ctx, input(cwd, home), { text: 'CUSTOM PROMPT' })
    assert.equal(configured.sections[0]?.text, 'CUSTOM PROMPT')

    const fallback = stubContext()
    await row('system-prompt').mount(fallback.ctx, input(cwd, home, { systemPrompt: 'OPTION PROMPT' }))
    assert.equal(fallback.sections[0]?.text, 'OPTION PROMPT')
  } finally {
    await rm(cwd, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

test('4) compaction 行：挂 ctx.compaction、schema 来自新包、loop 溢出事件桥接到服务', async () => {
  const ctx = new Context()
  await ctx.use(RecordStore)
  ctx.provide('llm', {
    async prepareCall(route: { provider: string; model: string }) {
      return { route }
    },
  } as never)
  try {
    const input = compactionInput()
    await row('compaction').mount(ctx, input)
    const service = ctx.get('compaction')
    assert.notEqual(service, undefined, 'compaction 行应挂 ctx.compaction')
    assert.equal(typeof service!.compactNow, 'function')
    // configSchema 与缺省预算都直接引用新包导出的那一份，不在这里复制字段/数值。
    assert.equal(row('compaction').configSchema, COMPACTION_CONFIG_SCHEMA)
    assert.deepEqual(row('compaction').config, {
      historyBudgetTokens: DEFAULT_HISTORY_BUDGET_TOKENS,
    })

    const record = ctx.records.create({ kind: 'memory' }, 'row-compaction-test' as RecordId)
    await record.append('turn/start', { input: 'go' })
    await record.append('user/message', { content: 'u'.repeat(200) })
    await record.append('user/message', { content: 'tail' })
    await record.append('turn/end', { steps: 1, outcome: 'completed' })
    // 没有窗口也没有预算：溢出恢复照样给一次机会，服务以 NO_CAPACITY 稳定失败，
    // 监听方返回 false 让 loop 走稳定文本（`serial` 只把 true 当作已恢复）。
    const applied = await ctx.serial('loop/context-overflow', {
      record,
      step: 1,
      turn: 1,
      route: DEFAULT_ROUTE,
      signal: new AbortController().signal,
      failure: { code: 'CONTEXT_WINDOW', message: 'too long' },
    })
    assert.notEqual(applied, true)
    const failed = record.events().filter((event) => event.type === 'compaction/failed')
    assert.equal(failed.length, 1)
    assert.equal((failed[0]!.data as { reason: string }).reason, 'NO_CAPACITY')
    assert.equal(record.events().some((event) => event.type === 'compaction/checkpoint'), false)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('4b) 溢出监听方：修剪已释放空间（nothing/pruned-enough）也返回 true 让 loop 重试', async () => {
  const ctx = new Context()
  await ctx.use(RecordStore)
  ctx.provide('llm', {
    async prepareCall(route: { provider: string; model: string }) {
      return { route }
    },
  } as never)
  try {
    await row('compaction').mount(ctx, compactionInput(), {
      historyBudgetTokens: 6000,
      retainTokens: 100,
      pruneTokens: 100,
    })
    const record = ctx.records.create({ kind: 'memory' }, 'row-prune-test' as RecordId)
    await record.append('turn/start', { input: 'go' })
    await record.append('user/message', { content: 'u'.repeat(200) })
    await record.append('assistant/message', {
      content: '',
      toolCalls: [{ callId: 'c1' as CallId, name: 'read', arguments: '{}' }],
    })
    await record.append('tool/result', { callId: 'c1' as CallId, content: 'x'.repeat(4000) })
    await record.append('turn/end', { steps: 1, outcome: 'completed' })

    const applied = await ctx.serial('loop/context-overflow', {
      record,
      step: 1,
      turn: 1,
      route: DEFAULT_ROUTE,
      signal: new AbortController().signal,
      failure: { code: 'CONTEXT_WINDOW', message: 'too long' },
    })
    // 只修剪了大 tool 结果、压力已回落到阈值下：没有检查点，但 loop 必须重试。
    assert.equal(applied, true)
    assert.equal(record.events().filter((event) => event.type === 'compaction/prune').length, 1)
    assert.equal(record.events().some((event) => event.type === 'compaction/checkpoint'), false)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('5) subagents 行的 config 关闭状态供 delegate/team 提前退出', async () => {
  const cwd = await tempDir()
  const home = await tempDir()
  try {
    const stub = stubContext()
    const disabled = input(cwd, home, { subagents: true })
    await row('subagents').mount(stub.ctx, disabled, { enabled: false })
    assert.equal(disabled.state.subagents, false)
    // subagents 没启用时，delegate 与 team 不碰 ctx（替身没有 tools/agents）。
    assert.equal(await row('delegate').mount(stub.ctx, disabled), undefined)
    assert.equal(await row('team').mount(stub.ctx, disabled, { enabled: true }), undefined)

    const fromOptions = input(cwd, home, { subagents: false })
    await row('subagents').mount(stubContext().ctx, fromOptions)
    assert.equal(fromOptions.state.subagents, false)
  } finally {
    await rm(cwd, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

test('6) telemetry 默认关闭，config.enabled=true 压过选项并给出句柄', async () => {
  const cwd = await tempDir()
  const home = await tempDir()
  try {
    const off = input(cwd, home)
    await row('telemetry').mount(stubContext().ctx, off)
    assert.equal(off.state.telemetry, undefined)

    const fromConfig = input(cwd, home, { telemetry: false })
    const ctx = new Context()
    await row('telemetry').mount(ctx, fromConfig, { enabled: true })
    assert.equal(fromConfig.state.telemetry?.path, join(home, 'telemetry.jsonl'))
    await fromConfig.state.telemetry?.close()
    await ctx.fiber.dispose()
  } finally {
    await rm(cwd, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

test('7) project-instructions 行受 config 与选项控制', async () => {
  const cwd = await tempDir()
  const home = await tempDir()
  try {
    await writeFile(join(cwd, 'AGENTS.md'), 'PROJECT RULE: use tabs.', 'utf8')

    const enabled = stubContext()
    await row('project-instructions').mount(enabled.ctx, input(cwd, home))
    assert.deepEqual(enabled.sections.map((section) => [section.name, section.order]), [['project-instructions', 10]])
    assert.match(enabled.sections[0]!.text, /PROJECT RULE: use tabs/)

    const disabled = stubContext()
    await row('project-instructions').mount(disabled.ctx, input(cwd, home, { instructions: true }), { enabled: false })
    assert.deepEqual(disabled.sections, [])

    const fromOptions = stubContext()
    await row('project-instructions').mount(fromOptions.ctx, input(cwd, home, { instructions: false }))
    assert.deepEqual(fromOptions.sections, [])
  } finally {
    await rm(cwd, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

test('8) plugins 行：空 home 得空清单，config.enabled=false 清空并跳过加载', async () => {
  const cwd = await tempDir()
  const home = await tempDir()
  try {
    const ctx = new Context()
    const loaded = input(cwd, home)
    await row('plugins').mount(ctx, loaded)
    assert.deepEqual(loaded.state.plugins, [])
    assert.notEqual(ctx.get('pluginHost'), undefined)
    await ctx.fiber.dispose()

    const skipped = stubContext()
    const disabled = input(cwd, home, { plugins: true })
    const seeded = { ...disabled, state: { ...disabled.state, plugins: [{ name: 'old', path: 'old.mjs' }] } }
    await row('plugins').mount(skipped.ctx, seeded, { enabled: false })
    assert.deepEqual(seeded.state.plugins, [])
  } finally {
    await rm(cwd, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

test('9) sessionRows：title 写入持久化，feedback/schedule/goal 的 config 禁用生效', async () => {
  const cwd = await tempDir()
  const home = await tempDir()
  try {
    const titles: [string, string][] = []
    const titled = stubContext({
      sessionPersistence: {
        setTitle: async (sessionId: string, title: string): Promise<void> => {
          titles.push([sessionId, title])
        },
      },
    })
    const base = input(cwd, home, { title: 'Named' })
    assert.equal(await sessionRow('session-title').mount(titled.ctx, sessionInput(base)), undefined)
    assert.deepEqual(titles, [['s1', 'Named']])

    for (const id of ['feedback', 'schedule', 'goal'] as const) {
      const stub = stubContext()
      const disabled = input(cwd, home, { feedback: true, schedule: true, goal: true })
      const result = await sessionRow(id).mount(stub.ctx, sessionInput(disabled), { enabled: false })
      assert.equal(result, undefined, `${id} 被 config 禁用后不应挂载`)
    }
  } finally {
    await rm(cwd, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

