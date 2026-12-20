/**
 * context 包的契约测试：空注册表、section 排序、变量插值与覆盖、system 拼接、
 * 工具 schema 来源、hook 链、重复注册、disposer 回滚，以及产物的冻结。
 *
 * 全部用例只挂载 context service 本身：组装不依赖 record、llm 或 agent 服务。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { brandString } from '@new-harness/brand'
import { Context } from 'cordis'
import type { AgentId } from '@new-harness/agent'
import type { RecordId } from '@new-harness/record'
import type { ToolSchema } from '@new-harness/llm'
import ContextRegistry from '../src/index.ts'
import type { AssemblyDraft, AssemblyInput } from '../src/index.ts'

/** 在全新 context 上启动组装服务。 */
async function boot(): Promise<ContextRegistry> {
  const ctx = new Context()
  await ctx.use(ContextRegistry)
  return ctx.context
}

/** 组装入参的唯一构造点，避免每个用例重复写字面量。 */
function input(overrides: Partial<AssemblyInput> = {}): AssemblyInput {
  return {
    agentId: brandString<AgentId>('agent-1'),
    recordId: brandString<RecordId>('record-1'),
    ...overrides,
  }
}

/** 一个最小工具声明。 */
function tool(name: string): ToolSchema {
  return { name, description: `${name} tool`, parameters: { type: 'object' } }
}

test('an empty registry assembles an empty frozen assembly', async () => {
  const registry = await boot()
  const assembly = registry.assemble(input())

  assert.deepEqual(assembly, { sections: [], system: '', messages: [], injected: [], tools: [], variables: {} })
  assert.ok(Object.isFrozen(assembly))
  assert.ok(Object.isFrozen(assembly.sections))
  assert.ok(Object.isFrozen(assembly.tools))
  assert.ok(Object.isFrozen(assembly.variables))
})

test('sections sort by order then by name code units', async () => {
  const registry = await boot()
  registry.registerSection({ name: 'b', order: 1, text: 'B' })
  registry.registerSection({ name: 'a', text: 'A' })
  registry.registerSection({ name: 'c', order: 1, text: 'C' })
  registry.registerSection({ name: 'z', order: 2, text: 'Z' })
  registry.registerSection({ name: 'y', order: 2, text: 'Y' })

  const assembly = registry.assemble(input())

  assert.deepEqual(assembly.sections.map((section) => section.name), ['a', 'b', 'c', 'y', 'z'])
  assert.deepEqual(assembly.sections.map((section) => section.order), [0, 1, 1, 2, 2])
})

test('interpolation reads registered variables and tolerates inner spaces', async () => {
  const registry = await boot()
  registry.registerVariable('user', 'Ada')
  registry.registerSection({ name: 'intro', text: 'hi {{ user }}' })

  const assembly = registry.assemble(input())

  assert.equal(assembly.sections[0]?.text, 'hi Ada')
  assert.deepEqual(assembly.variables, { user: 'Ada' })
})

test('input variables override registered ones in the text and in the table', async () => {
  const registry = await boot()
  registry.registerVariable('user', 'Ada')
  registry.registerVariable('tone', 'brief')
  registry.registerSection({ name: 'intro', text: '{{user}}/{{tone}}' })

  const assembly = registry.assemble(input({ variables: { user: 'Bob' } }))

  assert.equal(assembly.sections[0]?.text, 'Bob/brief')
  assert.deepEqual(assembly.variables, { user: 'Bob', tone: 'brief' })
})

test('a missing variable names both the variable and the section', async () => {
  const registry = await boot()
  registry.registerSection({ name: 'broken', text: 'need {{missing}}' })

  assert.throws(
    () => registry.assemble(input()),
    /section "broken" references undefined variable "missing"/,
  )
})

test('system renders sections only; injected blocks sit before the last user message', async () => {
  const registry = await boot()
  registry.registerSection({ name: 'a', text: 'A' })
  registry.registerSection({ name: 'b', text: 'B' })
  const messages = [
    { role: 'user' as const, content: 'hi' },
    { role: 'assistant' as const, content: 'hello' },
    { role: 'user' as const, content: 'question' },
  ]

  const assembly = registry.assemble(input({ messages, injected: ['x', 'y'] }))

  assert.equal(assembly.system, 'A\n\nB')
  assert.deepEqual(assembly.messages, [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
    { role: 'user', content: 'x' },
    { role: 'user', content: 'y' },
    { role: 'user', content: 'question' },
  ])
})

test('ordered runtime facts share one request-only message before caller injections', async () => {
  const registry = await boot()
  registry.registerSection({ name: 'persona', text: 'S' })
  registry.registerHook({
    name: 'usage', order: 60,
    apply: (draft) => ({ ...draft, dynamic: [...draft.dynamic, 'usage 1'] }),
  })
  registry.registerHook({
    name: 'clock', order: 50,
    apply: (draft) => ({ ...draft, dynamic: [...draft.dynamic, '09:00'] }),
  })
  const messages = [{ role: 'user' as const, content: 'question' }]
  const injected = ['note']
  const assembly = registry.assemble(input({ messages, injected }))
  assert.equal(assembly.system, 'S')
  assert.deepEqual(assembly.sections, [{ name: 'persona', order: 0, text: 'S' }])
  assert.deepEqual(assembly.injected, ['[Harness context]\n09:00\nusage 1', 'note'])
  assert.ok(Object.isFrozen(assembly.injected))
  assert.equal('dynamic' in assembly, false)
  assert.deepEqual(assembly.messages, [
    { role: 'user', content: '[Harness context]\n09:00\nusage 1' },
    { role: 'user', content: 'note' },
    { role: 'user', content: 'question' },
  ])
  assert.deepEqual(injected, ['note'])
  assert.deepEqual(messages, [{ role: 'user', content: 'question' }])
})

test('a failing runtime source aborts assembly without returning stale facts', async () => {
  const registry = await boot()
  const failure = new Error('inspection failed')
  registry.registerHook({
    name: 'usage',
    apply: () => { throw failure },
  })
  assert.throws(() => registry.assemble(input()), (error: unknown) => error === failure)
})

test('history messages keep their order and precede injections when it does not end with a user message', async () => {
  const registry = await boot()
  const messages = [
    { role: 'user' as const, content: 'hi' },
    { role: 'assistant' as const, content: 'hello' },
  ]

  const assembly = registry.assemble(input({ messages, injected: ['note'] }))

  assert.deepEqual(assembly.messages, [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
    { role: 'user', content: 'note' },
  ])
  assert.notEqual(assembly.messages, messages, 'the input array is not reused')
  assert.equal(messages.length, 2)
})

test('injected text alone produces messages and an empty system', async () => {
  const registry = await boot()

  const assembly = registry.assemble(input({ injected: ['x', 'y'] }))

  assert.equal(assembly.system, '')
  assert.deepEqual(assembly.messages, [
    { role: 'user', content: 'x' },
    { role: 'user', content: 'y' },
  ])
})

test('tool schema sources run in registration order, once per assemble', async () => {
  const registry = await boot()
  const received: AssemblyInput[] = []
  registry.registerToolSchemas({
    name: 'alpha',
    schemas(assemblyInput) {
      received.push(assemblyInput)
      return [tool('alpha-read')]
    },
  })
  registry.registerToolSchemas({
    name: 'beta',
    schemas() {
      return [tool('beta-read'), tool('beta-write')]
    },
  })

  const shared = input()
  const assembly = registry.assemble(shared)

  assert.deepEqual(assembly.tools.map((entry) => entry.name), [
    'alpha-read',
    'beta-read',
    'beta-write',
  ])
  assert.equal(received.length, 1)
  assert.equal(received[0]?.agentId, shared.agentId)
  registry.assemble(shared)
  assert.equal(received.length, 2, 'each assemble calls every source exactly once')
})

test('duplicate tool schema names throw, within and across sources', async () => {
  const one = await boot()
  one.registerToolSchemas({ name: 'a', schemas: () => [tool('same'), tool('same')] })
  assert.throws(() => one.assemble(input()), /duplicate tool schema "same" in source "a"/)

  const two = await boot()
  two.registerToolSchemas({ name: 'a', schemas: () => [tool('same')] })
  two.registerToolSchemas({ name: 'b', schemas: () => [tool('same')] })
  assert.throws(
    () => two.assemble(input()),
    /duplicate tool schema "same" from sources "a" and "b"/,
  )
})

test('a source error propagates unchanged', async () => {
  const registry = await boot()
  const boom = new Error('source factories are down')
  registry.registerToolSchemas({
    name: 'boom',
    schemas() {
      throw boom
    },
  })

  assert.throws(() => registry.assemble(input()), (error: unknown) => error === boom)
})

test('hooks run by order then name and pass their replacement to the next', async () => {
  const registry = await boot()
  registry.registerSection({ name: 'body', text: 'S' })
  const seen: string[] = []
  const received: AssemblyInput[] = []
  registry.registerHook({
    name: 'b',
    order: 1,
    apply(assembly, assemblyInput) {
      seen.push('b')
      received.push(assemblyInput)
      return { ...assembly, system: `${assembly.system}+b` }
    },
  })
  registry.registerHook({
    name: 'a',
    apply(assembly) {
      seen.push('a')
      return { ...assembly, system: `${assembly.system}+a` }
    },
  })
  registry.registerHook({
    name: 'c',
    order: 1,
    apply(assembly) {
      seen.push('c')
      return {
        ...assembly,
        system: `${assembly.system}+c`,
        tools: [tool('from-c')],
        sections: [...assembly.sections, { name: 'c', order: 2, text: 'C' }],
      }
    },
  })

  const shared = input()
  const assembly = registry.assemble(shared)

  assert.deepEqual(seen, ['a', 'b', 'c'])
  assert.equal(received[0], shared, 'hooks receive the assemble input')
  assert.equal(assembly.system, 'S+a+b+c')
  assert.deepEqual(assembly.tools.map((entry) => entry.name), ['from-c'])
  assert.deepEqual(assembly.sections.map((section) => section.name), ['body', 'c'])
})

test('a hook returning a non-object throws', async () => {
  for (const bad of [null, undefined, 42, 'assembly'] as unknown[]) {
    const registry = await boot()
    registry.registerHook({ name: 'bad', apply: () => bad as AssemblyDraft })
    assert.throws(
      () => registry.assemble(input()),
      /hook "bad" must return an assembly object/,
      String(bad),
    )
  }
})

test('duplicate section, source, and hook names throw', async () => {
  const registry = await boot()
  registry.registerSection({ name: 's', text: '1' })
  assert.throws(
    () => registry.registerSection({ name: 's', text: '2' }),
    /section "s" is already registered/,
  )

  registry.registerToolSchemas({ name: 'src', schemas: () => [] })
  assert.throws(
    () => registry.registerToolSchemas({ name: 'src', schemas: () => [] }),
    /tool schema source "src" is already registered/,
  )

  registry.registerHook({ name: 'h', apply: (assembly) => assembly })
  assert.throws(
    () => registry.registerHook({ name: 'h', apply: (assembly) => assembly }),
    /hook "h" is already registered/,
  )
})

test('disposing a registration removes only its own entry', async () => {
  const registry = await boot()

  const disposeSection = registry.registerSection({ name: 's', text: '1' })
  assert.deepEqual(registry.assemble(input()).sections.map((section) => section.name), ['s'])
  disposeSection()
  assert.deepEqual(registry.assemble(input()).sections, [])
  // 释放后同名可以重新注册；旧 disposer 再调一次不能删掉新注册。
  const second = registry.registerSection({ name: 's', text: '2' })
  disposeSection()
  assert.equal(registry.assemble(input()).sections[0]?.text, '2')
  second()

  const disposeSource = registry.registerToolSchemas({ name: 'src', schemas: () => [tool('t')] })
  assert.deepEqual(registry.assemble(input()).tools.map((entry) => entry.name), ['t'])
  disposeSource()
  assert.deepEqual(registry.assemble(input()).tools, [])

  const disposeHook = registry.registerHook({
    name: 'h',
    apply: (assembly) => ({ ...assembly, system: 'hooked' }),
  })
  assert.equal(registry.assemble(input()).system, 'hooked')
  disposeHook()
  assert.equal(registry.assemble(input()).system, '')
})

test('variables stack: the latest wins and a disposer restores the previous value', async () => {
  const registry = await boot()

  const first = registry.registerVariable('x', 'one')
  const second = registry.registerVariable('x', 'two')
  assert.deepEqual(registry.assemble(input()).variables, { x: 'two' })
  second()
  assert.deepEqual(registry.assemble(input()).variables, { x: 'one' })
  first()
  assert.deepEqual(registry.assemble(input()).variables, {})

  const third = registry.registerVariable('x', 'three')
  const fourth = registry.registerVariable('x', 'four')
  third()
  assert.deepEqual(
    registry.assemble(input()).variables,
    { x: 'four' },
    'undisposing an older registration must not remove the newer value',
  )
  fourth()
  assert.deepEqual(registry.assemble(input()).variables, {})
})

test('the assembled result is frozen one level deep', async () => {
  const registry = await boot()
  registry.registerVariable('x', 'y')
  registry.registerSection({ name: 's', text: '{{x}}' })
  const sourceSchema = tool('t')
  registry.registerToolSchemas({ name: 'src', schemas: () => [sourceSchema] })

  const assembly = registry.assemble(input({ injected: ['i'] }))

  assert.ok(Object.isFrozen(assembly))
  assert.ok(Object.isFrozen(assembly.sections))
  assert.ok(Object.isFrozen(assembly.sections[0]))
  assert.ok(Object.isFrozen(assembly.messages))
  assert.ok(Object.isFrozen(assembly.messages[0]))
  assert.ok(Object.isFrozen(assembly.tools))
  assert.ok(Object.isFrozen(assembly.tools[0]))
  assert.ok(Object.isFrozen(assembly.variables))
  assert.ok(!Object.isFrozen(sourceSchema), 'a source-owned schema must not be frozen')
  assert.equal(assembly.system, 'y')
  assert.deepEqual(assembly.messages, [{ role: 'user', content: 'i' }])
})

test('input tools merge with sources and report cross-origin duplicates', async () => {
  const registry = await boot()
  registry.registerToolSchemas({ name: 'src', schemas: () => [tool('from-source')] })

  const assembly = registry.assemble(input({ tools: [tool('from-input')] }))
  assert.deepEqual(assembly.tools.map((entry) => entry.name), ['from-input', 'from-source'])

  assert.throws(
    () => registry.assemble(input({ tools: [tool('from-source')] })),
    /duplicate tool schema "from-source"/,
  )
  assert.throws(
    () => registry.assemble(input({ tools: [tool('same'), tool('same')] })),
    /duplicate tool schema "same" in the assemble input/,
  )
})
