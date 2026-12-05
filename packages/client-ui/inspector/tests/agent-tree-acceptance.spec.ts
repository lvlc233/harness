import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { buildAgentTree } from '../src/agent-tree.ts'

type Agent = Parameters<typeof buildAgentTree>[0][number]
type Tree = ReturnType<typeof buildAgentTree>
type TreeNode = Tree['roots'][number]

/** 深度优先收集树里的全部节点，用来证明环/重复没有丢节点也没有递归挂死。 */
function collectNodes(tree: Tree): TreeNode[] {
  const out: TreeNode[] = []
  const visit = (node: TreeNode) => {
    out.push(node)
    for (const child of node.children) visit(child)
  }
  for (const root of tree.roots) visit(root)
  return out
}

const base = (childId: string, parentId: string, name: string, depth = 1): Agent => ({
  childId,
  parentId,
  name,
  depth,
})

// ---- 纯逻辑：buildAgentTree ----

test('正常两层/多根：roots、children、name→childId 稳定排序与 depth 推导', () => {
  const tree = buildAgentTree([
    base('p', 'main', 'Parent'),
    base('q', 'main', 'Quark'),
    base('b2', 'p', 'Same', 2),
    base('b1', 'p', 'Same', 2),
    base('a', 'p', 'Alpha', 2),
  ])

  assert.equal(tree.roots.length, 2)
  assert.deepEqual(tree.roots.map((node) => node.agent.childId), ['p', 'q'])
  assert.deepEqual(tree.roots.map((node) => node.depth), [1, 1])

  const parent = tree.roots[0]
  assert.equal(parent.agent.name, 'Parent')
  assert.deepEqual(parent.children.map((node) => node.agent.childId), ['a', 'b1', 'b2'])
  assert.deepEqual(parent.children.map((node) => node.depth), [2, 2, 2])
  assert.deepEqual(parent.children.map((node) => node.agent.name), ['Alpha', 'Same', 'Same'])

  // 顶层子代理的 parentId 指向未列出的主代理：按根处理并报 orphan，这是正常结构。
  assert.deepEqual(
    tree.issues.filter((issue) => issue.kind === 'orphan').map((issue) => issue.childId),
    ['p', 'q'],
  )
})

test('孤立节点（parentId 不在列表）成为根并报 orphan', () => {
  const tree = buildAgentTree([base('x', 'ghost', 'X')])
  assert.equal(tree.roots.length, 1)
  assert.equal(tree.roots[0].agent.childId, 'x')
  assert.equal(tree.roots[0].depth, 1)
  const issue = tree.issues.find((entry) => entry.kind === 'orphan')
  assert.ok(issue)
  assert.equal(issue.childId, 'x')
  assert.match(issue.message, /ghost/)
})

test('环：所有节点仍在树里，环上每个节点都有 cycle issue，递归正常结束', () => {
  const tree = buildAgentTree([
    base('x', 'y', 'X'),
    base('y', 'x', 'Y', 2),
    base('z', 'x', 'Z', 2),
  ])

  assert.equal(tree.roots.length, 1)
  assert.equal(tree.roots[0].agent.childId, 'x')

  const nodes = collectNodes(tree)
  assert.deepEqual(nodes.map((node) => node.agent.childId).sort(), ['x', 'y', 'z'])
  assert.deepEqual(nodes.map((node) => node.depth).sort(), [1, 2, 2])

  const cycleIssues = tree.issues.filter((issue) => issue.kind === 'cycle')
  assert.deepEqual(cycleIssues.map((issue) => issue.childId).sort(), ['x', 'y'])
  for (const issue of cycleIssues) assert.match(issue.message, /检测到环/)
})

test('重复 childId：保留第一条并报 duplicate', () => {
  const tree = buildAgentTree([
    base('a', 'main', 'First'),
    base('a', 'main', 'Second'),
    base('b', 'a', 'B', 2),
  ])

  assert.equal(tree.roots.length, 1)
  assert.equal(tree.roots[0].agent.name, 'First')
  assert.deepEqual(tree.roots[0].children.map((node) => node.agent.childId), ['b'])
  assert.equal(collectNodes(tree).filter((node) => node.agent.childId === 'a').length, 1)

  const duplicate = tree.issues.find((issue) => issue.kind === 'duplicate')
  assert.ok(duplicate)
  assert.equal(duplicate.childId, 'a')
})

test('声明 depth 与父链不一致：按父链推导并报 depth-mismatch', () => {
  const tree = buildAgentTree([
    base('a', 'main', 'A'),
    base('b', 'a', 'B', 9),
  ])

  const child = tree.roots[0].children[0]
  assert.equal(child.agent.childId, 'b')
  assert.equal(child.depth, 2)

  const mismatch = tree.issues.find((issue) => issue.kind === 'depth-mismatch')
  assert.ok(mismatch)
  assert.equal(mismatch.childId, 'b')
  assert.match(mismatch.message, /推导/)
})

test('self-parent：断成根并报 self-parent', () => {
  const tree = buildAgentTree([base('s', 's', 'S')])
  assert.equal(tree.roots.length, 1)
  assert.equal(tree.roots[0].agent.childId, 's')
  const issue = tree.issues.find((entry) => entry.kind === 'self-parent')
  assert.ok(issue)
  assert.equal(issue.childId, 's')
})

test('空列表返回空树', () => {
  assert.deepEqual(buildAgentTree([]), { roots: [], issues: [] })
})

// ---- 组件 AgentTree（jsdom） ----

let dom: JSDOM | undefined
let ReactModule: typeof import('react')
let clientModule: typeof import('react-dom/client')
let treeModule: typeof import('../src/agent-tree.tsx')
const mounted: Array<{ root: import('react-dom/client').Root; container: HTMLElement }> = []

before(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
  const globals = globalThis as unknown as Record<string, unknown>
  globals.window = dom.window
  globals.document = dom.window.document
  globals.HTMLElement = dom.window.HTMLElement
  globals.Node = dom.window.Node
  globals.Event = dom.window.Event
  globals.MouseEvent = dom.window.MouseEvent
  globals.IS_REACT_ACT_ENVIRONMENT = true
  ReactModule = await import('react')
  // agent-tree.tsx 在 tsx 的 classic JSX 编译下需要全局 React。
  globals.React = ReactModule
  clientModule = await import('react-dom/client')
  treeModule = await import('../src/agent-tree.tsx')
})

after(async () => {
  for (const { root, container } of mounted) {
    await ReactModule.act(async () => { root.unmount() })
    container.remove()
  }
  mounted.length = 0
  const globals = globalThis as unknown as Record<string, unknown>
  delete globals.window
  delete globals.document
  delete globals.HTMLElement
  delete globals.Node
  delete globals.Event
  delete globals.MouseEvent
  delete globals.IS_REACT_ACT_ENVIRONMENT
  delete globals.React
  dom?.window.close()
})

async function renderTree(props: Parameters<typeof treeModule.AgentTree>[0]): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = clientModule.createRoot(container)
  mounted.push({ root, container })
  await ReactModule.act(async () => {
    root.render(ReactModule.createElement(treeModule.AgentTree, props))
  })
  return container
}

async function click(element: Element): Promise<void> {
  await ReactModule.act(async () => {
    element.dispatchEvent(new dom!.window.MouseEvent('click', { bubbles: true }))
  })
}

const componentAgents: Agent[] = [
  base('a', 'main', 'Alpha'),
  base('b', 'a', 'Beta', 2),
  base('c', 'a', 'Gamma', 2),
]

test('AgentTree 渲染 role=tree/treeitem、aria-level 与分支展开按钮', async () => {
  const container = await renderTree({ agents: componentAgents })
  const tree = container.querySelector('[role="tree"]')
  assert.ok(tree)

  const items = [...container.querySelectorAll('[role="treeitem"]')]
  assert.equal(items.length, 3)
  assert.deepEqual(items.map((item) => item.getAttribute('aria-level')), ['1', '2', '2'])
  assert.equal(items[0].getAttribute('aria-expanded'), 'true')

  const chevron = items[0].querySelector('button[aria-expanded]')
  assert.ok(chevron)
  assert.equal(chevron.getAttribute('aria-expanded'), 'true')
  assert.equal(chevron.getAttribute('aria-label'), '折叠 Alpha')
})

test('AgentTree 折叠/展开分支', async () => {
  const container = await renderTree({ agents: componentAgents })
  const firstChevron = () => container.querySelector('button[aria-expanded]')

  await click(firstChevron()!)
  assert.equal(container.querySelectorAll('[role="treeitem"]').length, 1)
  assert.equal(firstChevron()!.getAttribute('aria-expanded'), 'false')
  assert.equal(firstChevron()!.getAttribute('aria-label'), '展开 Alpha')

  await click(firstChevron()!)
  assert.equal(container.querySelectorAll('[role="treeitem"]').length, 3)
  assert.equal(firstChevron()!.getAttribute('aria-expanded'), 'true')
  assert.equal(firstChevron()!.getAttribute('aria-label'), '折叠 Alpha')
})

test('AgentTree 空态提示', async () => {
  const container = await renderTree({ agents: [] })
  assert.equal(container.querySelector('[role="tree"]'), null)
  const status = container.querySelector('[role="status"]')
  assert.ok(status)
  assert.match(status.textContent ?? '', /没有活跃子代理/)
})

test('AgentTree 只为严重结构问题打开“结构提示”，孤立根保持安静', async () => {
  const cyclic = await renderTree({
    agents: [base('x', 'y', 'X'), base('y', 'x', 'Y', 2)],
  })
  assert.match(cyclic.textContent ?? '', /结构提示/)
  assert.match(cyclic.textContent ?? '', /检测到环/)

  const orphanOnly = await renderTree({ agents: [base('solo', 'main', 'Solo')] })
  assert.equal(/结构提示/.test(orphanOnly.textContent ?? ''), false)
  assert.match(orphanOnly.textContent ?? '', /Solo/)
})

test('AgentTree 选中态与选择回调', async () => {
  const selected: string[] = []
  const container = await renderTree({
    agents: componentAgents,
    selectedId: 'b',
    onSelect: (childId) => { selected.push(childId) },
  })

  const buttons = [...container.querySelectorAll('button[aria-pressed]')]
  const beta = buttons.find((button) => button.getAttribute('aria-label') === '选择 Beta')
  const alpha = buttons.find((button) => button.getAttribute('aria-label') === '选择 Alpha')
  assert.ok(beta)
  assert.ok(alpha)
  assert.equal(beta.getAttribute('aria-pressed'), 'true')
  assert.equal(alpha.getAttribute('aria-pressed'), 'false')

  await click(beta)
  assert.deepEqual(selected, ['b'])
})
