/**
 * host 行 bundle 的契约测试：行集合与顺序、行 `config` 的开关与覆盖、环境 hook
 * 与 system prompt 的 section 注册、压缩函数选择、插件默认关闭/禁用，以及
 * sessionRows 的禁用路径。
 *
 * 不启真实 harness、不调模型：Context 用只记 section/hook 的最小替身，目录用
 * mkdtemp 建、用完删；需要的 provider 级行为（插件目录为空、AGENTS.md）走真实
 * 文件系统。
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
 * 造一份带 preset 的输入；preset 只填被测行会读的 `content`。
 * @param cwd - 工作目录。
 * @param home - harness home。
 * @param content - preset 正文。
 * @param options - 入口选项。
 * @returns 行共享的输入。
 */
function presetInput(
  cwd: string,
  home: string,
  content: string,
  options: HarnessOptions = {},
): BaseComposeInput {
  const base = input(cwd, home, options)
  return { ...base, state: { ...base.state, preset: { name: 'test', content } as never } }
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

/** 一组长历史；每条 100 字符，超过裁剪预算时足以触发前缀丢弃。 */
const HISTORY = Array.from({ length: 12 }, (_value, index) => ({
  role: 'user' as const,
  content: `${index}:`.padEnd(100, 'x'),
}))

test('1) 两批行的集合、顺序与 profileBundle 声明', () => {
  assert.deepEqual(rows.map((entry) => entry.id), [
    'environment',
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
    const assembly: AssemblyLike = { sections: [], system: '' }
    const applied = hook.apply(assembly)
    assert.match(applied.system, /Current time:/)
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

test('3) system-prompt 行：默认文案、config.text 覆盖与 preset 优先', async () => {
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

    const preset = stubContext()
    await row('system-prompt').mount(preset.ctx, presetInput(cwd, home, 'PRESET PROMPT', { systemPrompt: 'OPTION' }), {
      text: 'CONFIG',
    })
    assert.equal(preset.sections[0]?.text, 'PRESET PROMPT')
  } finally {
    await rm(cwd, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

test('4) compaction 行：config 选摘要器并传字符预算', async () => {
  const cwd = await tempDir()
  const home = await tempDir()
  try {
    // 默认是同步裁剪：预算足够时不改历史。
    const plain = input(cwd, home)
    await row('compaction').mount(stubContext().ctx, plain)
    assert.equal(typeof plain.state.compact, 'function')
    assert.deepEqual(plain.state.compact!(HISTORY), HISTORY)

    // 行 config 的 maxHistoryChars 覆盖选项缺省：预算变小，旧前缀被丢成占位。
    const tight = input(cwd, home, { maxHistoryChars: 100_000 })
    await row('compaction').mount(stubContext().ctx, tight, { maxHistoryChars: 100 })
    const compacted = tight.state.compact!(HISTORY)
    assert.equal(Array.isArray(compacted), true)
    assert.match((compacted as readonly { content: string }[])[0]!.content, /^\[Earlier conversation omitted:/)

    // config.strategy=summary 换成异步摘要器。
    const summarized = input(cwd, home)
    await row('compaction').mount(stubContext({ llm: {} }).ctx, summarized, { strategy: 'summary' })
    const result = summarized.state.compact!([])
    assert.equal(typeof (result as { then?: unknown }).then, 'function')
    await (result as Promise<unknown>)
  } finally {
    await rm(cwd, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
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
