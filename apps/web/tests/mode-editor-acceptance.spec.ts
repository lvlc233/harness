/**
 * V7 独立验收：模式编辑器的纯逻辑与宿主 HTTP 契约。
 *
 * 只测 createModeDraft/parseModeDraft/serializeModeDraft/analyzeModeDraft 与
 * reducer 操作、真实 preset 解析、真实 web host 的 /api/modes 路由；
 * 不测 DOM 像素或浏览器渲染。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  addNode,
  addRoute,
  analyzeModeDraft,
  createModeDraft,
  parseModeDraft,
  removeRoute,
  serializeModeDraft,
  setDescription,
  setModePrompt,
  setNodeKind,
  updateNode,
  updateRoute,
} from '@new-harness/client-ui-core/mode-editor'
import { parsePresetText } from '@new-harness/preset'
import { startWebHost } from '@new-harness/web'

type PresetNodeView = {
  id: string
  kind: string
  prompt?: string
  routes?: Record<string, string>
}

type DraftView = {
  name: string
  description: string
  prompt: string
  nodes: Array<{
    id: string
    kind: string
    prompt: string
    routes: Array<{ decision: string; target: string }>
  }>
}

/** 用 reducer 搭出 think → gate(routes) → react → stop 的草稿。 */
function buildDraft() {
  let draft = createModeDraft('acceptance-combo')
  draft = setDescription(draft, 'think plus gate routes plus react plus stop')
  draft = setModePrompt(draft, 'You solve the task.')

  draft = setNodeKind(draft, 0, 'think')
  draft = updateNode(draft, 0, { id: 'think', prompt: 'Think about the task first.' })

  draft = addNode(draft, 'gate')
  draft = updateNode(draft, 1, { id: 'gate', prompt: 'Choose a route.' })

  draft = addNode(draft, 'react')
  draft = updateNode(draft, 2, { id: 'act' })

  draft = addNode(draft, 'stop')
  draft = updateNode(draft, 3, { id: 'done' })

  draft = addRoute(draft, 1)
  draft = updateRoute(draft, 1, 0, { decision: 'work', target: 'act' })
  draft = addRoute(draft, 1)
  draft = updateRoute(draft, 1, 1, { decision: 'answer', target: 'done' })
  return draft
}

function presetNodes(text: string, name = 'acceptance-combo'): PresetNodeView[] {
  const preset = parsePresetText(name, text)
  return ((preset.skeleton ?? []) as unknown) as PresetNodeView[]
}

function draftView(draft: unknown): DraftView {
  const view = draft as DraftView
  return {
    name: view.name,
    description: view.description,
    prompt: view.prompt,
    nodes: view.nodes.map((node) => ({
      id: node.id,
      kind: node.kind,
      prompt: node.prompt,
      routes: node.routes.map((route) => ({ decision: route.decision, target: route.target })),
    })),
  }
}

test('serializes a think/gate/routes/react/stop draft into a preset the real parser accepts', () => {
  const draft = buildDraft()
  assert.equal(analyzeModeDraft(draft).ok, true)

  const text = serializeModeDraft(draft)
  const nodes = presetNodes(text)
  assert.deepEqual(nodes.map((node) => node.id), ['think', 'gate', 'act', 'done'])
  assert.deepEqual(nodes.map((node) => node.kind), ['think', 'gate', 'react', 'stop'])

  const think = nodes.find((node) => node.id === 'think')
  const gate = nodes.find((node) => node.id === 'gate')
  const react = nodes.find((node) => node.id === 'act')
  const stop = nodes.find((node) => node.id === 'done')
  assert.ok(think && gate && react && stop)
  assert.equal(think.prompt, 'Think about the task first.')
  assert.equal(gate.prompt, 'Choose a route.')
  assert.deepEqual(gate.routes, { work: 'act', answer: 'done' })

  const order = nodes.map((node) => node.id)
  for (const target of Object.values(gate.routes ?? {})) {
    assert.ok(
      order.indexOf(target) > order.indexOf('gate'),
      `gate route target "${target}" must be a later node`,
    )
  }

  const reparsed = parseModeDraft('acceptance-combo', text)
  assert.deepEqual(draftView(reparsed), draftView(draft))
})

test('analyzeModeDraft reports every structural error at the node field', () => {
  const cases: Array<{ label: string; draft: ReturnType<typeof buildDraft>; field: string }> = [
    { label: 'backward next', draft: updateNode(buildDraft(), 1, { next: 'think' }), field: 'nodes[1].next' },
    { label: 'unknown target', draft: updateNode(buildDraft(), 0, { next: 'nowhere' }), field: 'nodes[0].next' },
    { label: 'unreachable node', draft: updateNode(buildDraft(), 0, { next: 'act' }), field: 'nodes[1].id' },
    { label: 'duplicate id', draft: updateNode(buildDraft(), 2, { id: 'think' }), field: 'nodes[2].id' },
    { label: 'empty think prompt', draft: updateNode(buildDraft(), 0, { prompt: '' }), field: 'nodes[0].prompt' },
    { label: 'stop with next', draft: updateNode(buildDraft(), 3, { next: 'think' }), field: 'nodes[3].next' },
  ]

  let gateWithoutRoutes = buildDraft()
  gateWithoutRoutes = removeRoute(gateWithoutRoutes, 1, 1)
  gateWithoutRoutes = removeRoute(gateWithoutRoutes, 1, 0)
  cases.push({ label: 'gate without routes', draft: gateWithoutRoutes, field: 'nodes[1].routes' })

  for (const entry of cases) {
    const analysis = analyzeModeDraft(entry.draft)
    assert.equal(analysis.ok, false, `${entry.label}: analysis must fail`)
    const issue = analysis.issues.find(
      (candidate) => candidate.level === 'error' && candidate.field === entry.field,
    )
    assert.ok(issue, `${entry.label}: expected an error issue at ${entry.field}`)
    assert.ok(issue.message.length > 0, `${entry.label}: error must carry a message`)
  }
})

test('editing and deleting gate routes is reflected in serialized text and parsed routes', () => {
  const draft = buildDraft()

  const edited = updateRoute(draft, 1, 0, { decision: 'work-later' })
  const editedText = serializeModeDraft(edited)
  assert.match(editedText, /work-later: act/)
  assert.doesNotMatch(editedText, /work: act/)
  assert.deepEqual(
    presetNodes(editedText).find((node) => node.id === 'gate')?.routes,
    { 'work-later': 'act', answer: 'done' },
  )

  const deleted = removeRoute(edited, 1, 1)
  const deletedText = serializeModeDraft(deleted)
  assert.match(deletedText, /work-later: act/)
  assert.doesNotMatch(deletedText, /answer: done/)
  assert.deepEqual(
    presetNodes(deletedText).find((node) => node.id === 'gate')?.routes,
    { 'work-later': 'act' },
  )
  assert.equal(analyzeModeDraft(deleted).ok, true)
})

const BAD_MODES: Record<string, string> = {
  backward: `---\nskeleton:\n  - id: a\n    next: b\n    react: {}\n  - id: b\n    next: a\n    react: {}\n---\nP\n`,
  unknown: `---\nskeleton:\n  - id: a\n    next: nowhere\n    react: {}\n---\nP\n`,
  unreachable: `---\nskeleton:\n  - id: a\n    next: c\n    react: {}\n  - id: b\n    react: {}\n  - id: c\n    stop: {}\n---\nP\n`,
  duplicate: `---\nskeleton:\n  - id: a\n    react: {}\n  - id: a\n    stop: {}\n---\nP\n`,
  'empty-prompt': `---\nskeleton:\n  - id: a\n    think: ""\n  - id: b\n    stop: {}\n---\nP\n`,
  'gate-no-routes': `---\nskeleton:\n  - id: a\n    gate:\n      prompt: pick\n      routes: {}\n  - id: b\n    stop: {}\n---\nP\n`,
  'stop-next': `---\nskeleton:\n  - id: a\n    next: b\n    stop: {}\n  - id: b\n    stop: {}\n---\nP\n`,
}

type JsonBody = Record<string, any>

async function requestJson(url: string, init?: RequestInit): Promise<{ status: number; body: JsonBody }> {
  const response = await fetch(url, init)
  const text = await response.text()
  return { status: response.status, body: text ? (JSON.parse(text) as JsonBody) : {} }
}

function postJson(url: string, body: unknown): Promise<{ status: number; body: JsonBody }> {
  return requestJson(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function withWebHost(home: string, run: (baseUrl: string) => Promise<void>): Promise<void> {
  const dist = await mkdtemp(join(tmpdir(), 'dsh-dist-mode-accept-'))
  const previousDist = process.env.HARNESS_DIST
  await writeFile(join(dist, 'index.html'), '<!doctype html><title>mode acceptance fixture</title>')
  process.env.HARNESS_DIST = dist
  const server = await startWebHost({ home, port: 0, yes: true })
  try {
    await run(server.url)
  } finally {
    await server.close()
    if (previousDist === undefined) delete process.env.HARNESS_DIST
    else process.env.HARNESS_DIST = previousDist
    await rm(dist, { recursive: true, force: true })
  }
}

async function makeHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'dsh-mode-accept-'))
}

test('HTTP /api/modes/validate accepts the serialized draft and rejects bad modes with 400', async () => {
  const home = await makeHome()
  try {
    const good = serializeModeDraft(buildDraft())
    await withWebHost(home, async (baseUrl) => {
      const accepted = await postJson(`${baseUrl}/api/modes/validate`, { name: 'good-mode', content: good })
      assert.equal(accepted.status, 200)
      assert.equal(accepted.body.ok, true)
      assert.equal(accepted.body.mode?.name, 'good-mode')

      for (const [name, content] of Object.entries(BAD_MODES)) {
        const rejected = await postJson(`${baseUrl}/api/modes/validate`, { name, content })
        assert.equal(rejected.status, 400, `${name} must be rejected`)
        assert.equal(rejected.body.ok, false)
        assert.match(String(rejected.body.error), /skeleton/, `${name}: error must locate the skeleton field`)
        assert.equal(
          existsSync(join(home, 'presets', `${name}.md`)),
          false,
          `${name}: validate must not write a preset file`,
        )
      }

      const malformed = await postJson(`${baseUrl}/api/modes/validate`, { name: 'only-name' })
      assert.equal(malformed.status, 400)
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('HTTP /api/modes saves a readable mode and refuses to persist a bad one', async () => {
  const home = await makeHome()
  try {
    const good = serializeModeDraft(buildDraft())
    const bad = BAD_MODES.backward

    await withWebHost(home, async (baseUrl) => {
      const saved = await postJson(`${baseUrl}/api/modes`, { name: 'saved-good', content: good })
      assert.equal(saved.status, 200)
      assert.ok(existsSync(join(home, 'presets', 'saved-good.md')))

      const read = await requestJson(`${baseUrl}/api/modes/saved-good`)
      assert.equal(read.status, 200)
      assert.equal(read.body.content, good)
      assert.doesNotThrow(() => parsePresetText('saved-good', String(read.body.content)))

      const rejected = await postJson(`${baseUrl}/api/modes`, { name: 'saved-bad', content: bad })
      assert.equal(rejected.status, 400)
      assert.match(String(rejected.body.error), /skeleton/)

      const missing = await requestJson(`${baseUrl}/api/modes/saved-bad`)
      assert.equal(missing.status, 404)
      assert.equal(existsSync(join(home, 'presets', 'saved-bad.md')), false)
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
