/**
 * 结构化模式编辑器的纯逻辑契约：front matter 解析/序列化往返、节点增删排序、
 * kind 切换、routes 与工具面、图分析与字段级错误。
 *
 * 不依赖 DOM；组件交互在 mode-editor-dom.spec.ts 里覆盖。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  addNode,
  addRoute,
  analyzeModeDraft,
  blankNode,
  createModeDraft,
  formatToolsText,
  moveNode,
  parseModeDraft,
  parseToolsText,
  removeNode,
  removeRoute,
  serializeModeDraft,
  setNodeKind,
  setNodeTools,
  updateNode,
  updateRoute,
} from '@new-harness/client-ui-core/mode-editor'

/** 内置 think-gate 的原文。 */
const THINK_GATE = `---
description: 先过一道思考门，再决定是否进入工具循环
skeleton:
  - id: gate
    gate:
      prompt: Decide whether this task needs tools.
      routes:
        act: work
        answer: done
  - id: work
    react: {}
  - id: done
    stop: {}
---
You solve the task. The gate decided whether tools are needed; follow its conclusion.
`

/** 内置 plan-execute 的原文（块标量 prompt）。 */
const PLAN_EXECUTE = `---
description: 先写计划，再执行，最后总结
skeleton:
  - id: plan
    think: |
      Write a short numbered plan for the task. Do not call tools.
  - id: execute
    react: {}
  - id: summarize
    think: |
      Summarize what was done and what remains, in one paragraph.
---
You solve the task. Plan first, execute, then summarize.
`

test('1) 解析内置模式并序列化往返：节点顺序、gate routes、正文都保留', () => {
  const draft = parseModeDraft('think-gate', THINK_GATE)
  assert.equal(draft.description, '先过一道思考门，再决定是否进入工具循环')
  assert.deepEqual(draft.nodes.map((node) => `${node.id}:${node.kind}`), ['gate:gate', 'work:react', 'done:stop'])
  assert.deepEqual(draft.nodes[0]?.routes, [
    { decision: 'act', target: 'work' },
    { decision: 'answer', target: 'done' },
  ])
  assert.equal(draft.nodes[0]?.prompt, 'Decide whether this task needs tools.')

  const text = serializeModeDraft(draft)
  assert.match(text, /^---\n/)
  assert.match(text, /skeleton:\n {2}- id: gate/)
  assert.match(text, /routes:\n {8}act: work/)
  const again = parseModeDraft('think-gate', text)
  assert.deepEqual(again.nodes, draft.nodes)
  assert.equal(again.prompt, draft.prompt)
  assert.equal(serializeModeDraft(again), text)
})

test('2) 块标量 prompt 往返后语义不变', () => {
  const draft = parseModeDraft('plan-execute', PLAN_EXECUTE)
  assert.equal(draft.nodes[0]?.kind, 'think')
  assert.match(draft.nodes[0]?.prompt ?? '', /^Write a short numbered plan/)
  const again = parseModeDraft('plan-execute', serializeModeDraft(draft))
  assert.deepEqual(again.nodes.map((node) => node.prompt.trim()), draft.nodes.map((node) => node.prompt.trim()))
})

test('3) 没有 skeleton 的旧模式：保留“无骨架”语义，不强行写 react', () => {
  const draft = parseModeDraft('legacy', 'Just answer directly.')
  assert.deepEqual(draft.nodes, [])
  assert.equal(draft.prompt, 'Just answer directly.')
  const text = serializeModeDraft(draft)
  assert.doesNotMatch(text, /skeleton:/)
  const analysis = analyzeModeDraft(draft)
  assert.equal(analysis.ok, true)
  assert.equal(analysis.issues[0]?.level, 'warning')
  assert.equal(parseModeDraft('legacy', text).nodes.length, 0)
})

test('4) 节点增删与上移下移', () => {
  let draft = createModeDraft('demo')
  draft = addNode(draft, 'think')
  draft = addNode(draft, 'gate')
  assert.deepEqual(draft.nodes.map((node) => node.kind), ['react', 'think', 'gate'])

  draft = moveNode(draft, 2, -1)
  assert.deepEqual(draft.nodes.map((node) => node.kind), ['react', 'gate', 'think'])
  draft = moveNode(draft, 0, 1)
  assert.deepEqual(draft.nodes.map((node) => node.kind), ['gate', 'react', 'think'])
  // 越界移动不改草稿。
  assert.equal(moveNode(draft, 0, -1), draft)
  assert.equal(moveNode(draft, 2, 1), draft)

  draft = removeNode(draft, 1)
  assert.deepEqual(draft.nodes.map((node) => node.kind), ['gate', 'think'])
})

test('5) kind 切换清掉不接受的字段，gate 自动补一条空路由', () => {
  let draft = createModeDraft('switch')
  let node = draft.nodes[0]!
  draft = updateNode(draft, 0, {
    ...node,
    id: 'a',
    kind: 'think',
    prompt: 'think first',
    next: 'b',
    provider: 'deepseek',
    model: 'deepseek-chat',
    toolsAllow: ['read_file'],
    maxSteps: '2',
  })
  draft = setNodeKind(draft, 0, 'stop')
  node = draft.nodes[0]!
  assert.equal(node.kind, 'stop')
  assert.equal(node.prompt, '')
  assert.deepEqual(node.routes, [])
  assert.equal(node.next, '')
  assert.equal(node.provider, '')
  assert.deepEqual(node.toolsAllow, [])
  assert.equal(node.maxSteps, '')

  draft = setNodeKind(draft, 0, 'gate')
  node = draft.nodes[0]!
  assert.equal(node.kind, 'gate')
  assert.deepEqual(node.routes, [{ decision: '', target: '' }])

  draft = setNodeKind(draft, 0, 'react')
  node = draft.nodes[0]!
  assert.deepEqual(node.routes, [])
  assert.equal(node.prompt, '')
})

test('6) routes、工具列表与序列化形状', () => {
  let draft = createModeDraft('routes')
  draft = setNodeKind(draft, 0, 'gate')
  draft = addRoute(draft, 0)
  assert.equal(draft.nodes[0]?.routes.length, 2)
  draft = updateRoute(draft, 0, 0, { decision: 'act', target: 'step1' })
  draft = updateRoute(draft, 0, 1, { decision: 'done', target: 'step2' })
  draft = addNode(draft, 'stop')
  draft = setNodeTools(draft, 0, 'allow', parseToolsText('read_file, write_file read_file'))
  assert.deepEqual(draft.nodes[0]?.toolsAllow, ['read_file', 'write_file'])
  draft = updateNode(draft, 0, { next: 'step2', maxSteps: '3', provider: 'deepseek', model: 'deepseek-chat' })

  const text = serializeModeDraft(draft)
  assert.match(text, /- id: step1/)
  assert.match(text, /gate:\n {6}prompt:/)
  assert.match(text, /next: step2/)
  assert.match(text, /maxSteps: 3/)
  assert.match(text, /tools:\n {6}allow:\n {8}- read_file/)
  assert.match(formatToolsText(draft.nodes[0]?.toolsAllow ?? []), /read_file, write_file/)

  draft = removeRoute(draft, 0, 0)
  assert.equal(draft.nodes[0]?.routes.length, 1)
})

test('7) 分析：合法模板通过；重复/未知/回跳/不可达/空 prompt/maxSteps 都是 error', () => {
  const valid = analyzeModeDraft(parseModeDraft('think-gate', THINK_GATE))
  assert.equal(valid.ok, true)
  assert.deepEqual(valid.issues, [])
  assert.deepEqual(valid.edges.map((edge) => `${edge.from}->${String(edge.to)}:${edge.label}`), [
    '0->1:act',
    '0->2:answer',
    '1->2:fallthrough',
  ])

  const duplicate = parseModeDraft('dup', `---
skeleton:
  - id: a
    react: {}
  - id: a
    stop: {}
---
body
`)
  assert.match(analyzeModeDraft(duplicate).issues.map((issue) => issue.message).join('\n'), /重复/)

  let unknown = createModeDraft('unknown')
  unknown = updateNode(unknown, 0, { next: 'ghost' })
  assert.equal(analyzeModeDraft(unknown).ok, false)
  assert.match(analyzeModeDraft(unknown).issues.find((issue) => issue.field === 'nodes[0].next')?.message ?? '', /未知节点 "ghost"/)

  let backward = createModeDraft('back')
  backward = addNode(backward, 'think')
  backward = updateNode(backward, 1, { next: 'step1' })
  const backAnalysis = analyzeModeDraft(backward)
  assert.equal(backAnalysis.ok, false)
  assert.match(backAnalysis.issues.map((issue) => issue.message).join('\n'), /回跳/)

  let unreachable = parseModeDraft('unreachable', `---
skeleton:
  - id: a
    gate:
      prompt: go
      routes:
        only: c
  - id: b
    react: {}
  - id: c
    stop: {}
---
body
`)
  const unreachableAnalysis = analyzeModeDraft(unreachable)
  assert.equal(unreachableAnalysis.ok, false)
  assert.match(unreachableAnalysis.issues.map((issue) => issue.message).join('\n'), /不可达/)
  assert.equal(unreachableAnalysis.reachable[1], false)

  let emptyPrompt = createModeDraft('empty')
  emptyPrompt = setNodeKind(emptyPrompt, 0, 'think')
  assert.match(analyzeModeDraft(emptyPrompt).issues.map((issue) => issue.message).join('\n'), /prompt 不能为空/)

  let gateNoRoutes = createModeDraft('gate')
  gateNoRoutes = setNodeKind(gateNoRoutes, 0, 'gate')
  gateNoRoutes = removeRoute(gateNoRoutes, 0, 0)
  assert.match(analyzeModeDraft(gateNoRoutes).issues.map((issue) => issue.message).join('\n'), /至少需要一条路由/)

  let badSteps = createModeDraft('steps')
  badSteps = updateNode(badSteps, 0, { maxSteps: '0' })
  assert.match(analyzeModeDraft(badSteps).issues.map((issue) => issue.message).join('\n'), /maxSteps 必须是正整数/)
})

test('8) gate 回跳/未知路由目标会生成带 problem 的坏边', () => {
  const draft = parseModeDraft('bad-routes', `---
skeleton:
  - id: g
    gate:
      prompt: pick
      routes:
        back: g
        miss: ghost
  - id: e
    stop: {}
---
body
`)
  const analysis = analyzeModeDraft(draft)
  assert.equal(analysis.ok, false)
  assert.equal(analysis.edges.filter((edge) => edge.problem !== undefined).length, 2)
  assert.equal(analysis.edges.find((edge) => edge.label === 'miss')?.to, undefined)
})

test('9) 空节点草稿与 1-based 默认 id', () => {
  const node = blankNode('react', 3)
  assert.equal(node.id, 'step3')
  assert.deepEqual(node.routes, [])
  assert.equal(createModeDraft('x').nodes[0]?.id, 'step1')
})
