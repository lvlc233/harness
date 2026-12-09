/**
 * `refreshFiles()` 的契约：store.files 只来自宿主 `/api/tree`。
 *
 * 用 mock 的 fetch 喂一棵小目录树，断言：深度/数量有界、隐藏目录与
 * node_modules 等不递归、结果为单根 FileNode 树、palette 的 flattenFiles 能
 * 拿到真实文件路径；失败与未绑定工作区时只留空态与 errors，不塞假数据。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

// store.ts 初始化时会读 localStorage、注册 beforeunload，harness-runtime 会读
// location.search；Node 里没有这些浏览器全局，这里只补加载期需要的最小替身。
const scope = globalThis as unknown as Record<string, unknown>
scope.location ??= { search: '' }
scope.window ??= { addEventListener() {}, innerWidth: 1280, setTimeout, clearTimeout }
scope.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} }

const { useUIStore, findProjectWorkspace } = await import('@new-harness/client-ui-core/store')
const { flattenFiles } = await import('@new-harness/client-ui-core/format')

type Entry = { name: string; path: string; directory: boolean; link: boolean }

const TREE: Record<string, Entry[]> = {
  '': [
    { name: 'packages', path: 'packages', directory: true, link: false },
    { name: 'README.md', path: 'README.md', directory: false, link: false },
    { name: 'node_modules', path: 'node_modules', directory: true, link: false },
    { name: '.git', path: '.git', directory: true, link: false },
    { name: 'vendor', path: 'vendor', directory: true, link: false },
  ],
  packages: [{ name: 'core', path: 'packages/core', directory: true, link: false }],
  'packages/core': [{ name: 'src', path: 'packages/core/src', directory: true, link: false }],
  'packages/core/src': [{ name: 'index.ts', path: 'packages/core/src/index.ts', directory: false, link: false }],
}

/** 记录测试期间请求过的目录路径。 */
const requested: string[] = []

/**
 * 安装一个按 TREE 返回 `/api/tree` 的 fetch 替身。
 * @param override - 可选的整体覆盖；返回 undefined 时走 TREE。
 * @returns 还原函数。
 */
function installFetch(override?: (path: string) => Response | undefined): () => void {
  const previous = globalThis.fetch
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = String(input)
    if (!url.startsWith('/api/tree?')) throw new Error('unexpected request: ' + url)
    const path = new URLSearchParams(url.slice(url.indexOf('?') + 1)).get('path') ?? ''
    const custom = override?.(path)
    if (custom !== undefined) return custom
    const entries = TREE[path] ?? []
    requested.push(path)
    return new Response(JSON.stringify({ entries, truncated: false }), {
      headers: { 'content-type': 'application/json' },
      status: 200,
    })
  }
  return () => {
    globalThis.fetch = previous
  }
}

test('refreshFiles 从 /api/tree 读回真实文件树，跳过依赖/隐藏目录并限制深度', async () => {
  requested.length = 0
  const restoreFetch = installFetch()
  try {
    useUIStore.setState({
      projects: [
        { id: 'local', name: 'local', path: 'G:\\work\\demo', branch: 'main', color: '#000', description: '', addedAt: 1 },
      ],
      workspaces: [{ id: 'local', path: 'G:\\work\\demo' }],
      activeProjectId: 'local',
      files: [],
      filesLoaded: false,
      filesError: undefined,
    })

    await useUIStore.getState().refreshFiles()

    const state = useUIStore.getState()
    assert.equal(state.filesLoaded, true)
    assert.equal(state.filesError, undefined)
    assert.equal(state.files.length, 1)
    assert.equal(state.files[0]!.type, 'dir')
    assert.equal(state.files[0]!.path, '')

    const paths = flattenFiles(state.files).map((node) => node.path)
    assert.ok(paths.includes('README.md'))
    assert.ok(paths.includes('packages/core/src/index.ts'))
    // 不进入隐藏目录、依赖目录或跳过目录：只请求真实源码目录。
    assert.deepEqual(requested.sort(), ['', 'packages', 'packages/core', 'packages/core/src'].sort())
    const nodeModules = flattenFiles(state.files).find((node) => node.name === 'node_modules')
    assert.ok(nodeModules)
    assert.equal(nodeModules!.children, undefined)
    const git = flattenFiles(state.files).find((node) => node.name === '.git')
    assert.equal(git!.children, undefined)
    // palette 的文件组正是按 flattenFiles(...).filter(type === 'file') 组装的。
    const paletteFiles = flattenFiles(state.files).filter((node) => node.type === 'file').map((node) => node.path)
    assert.deepEqual(paletteFiles.sort(), ['README.md', 'packages/core/src/index.ts'].sort())
  } finally {
    restoreFetch()
  }
})

test('refreshFiles 失败时只留空态与错误，不保留旧文件也不塞假数据', async () => {
  const restoreFetch = installFetch(() =>
    new Response(JSON.stringify({ error: 'tree unavailable' }), {
      headers: { 'content-type': 'application/json' },
      status: 500,
    }),
  )
  try {
    useUIStore.setState({
      projects: [
        { id: 'local', name: 'local', path: 'G:\\work\\demo', branch: 'main', color: '#000', description: '', addedAt: 1 },
      ],
      workspaces: [{ id: 'local', path: 'G:\\work\\demo' }],
      activeProjectId: 'local',
      files: [{ id: 'old', name: 'old.ts', path: 'old.ts', type: 'file' }],
      filesLoaded: false,
      filesError: undefined,
    })

    await useUIStore.getState().refreshFiles()

    const state = useUIStore.getState()
    assert.deepEqual(state.files, [])
    assert.equal(state.filesLoaded, true)
    assert.match(state.filesError ?? '', /tree unavailable/)
  } finally {
    restoreFetch()
  }
})

test('没有绑定工作区时 refreshFiles 置空并记录原因，不造目录', async () => {
  useUIStore.setState({
    projects: [],
    workspaces: [],
    activeProjectId: '',
    files: [{ id: 'old', name: 'old.ts', path: 'old.ts', type: 'file' }],
    filesLoaded: false,
    filesError: undefined,
  })

  await useUIStore.getState().refreshFiles()

  const state = useUIStore.getState()
  assert.deepEqual(state.files, [])
  assert.equal(state.filesLoaded, true)
  assert.equal(state.filesError, '尚未绑定工作区')
  // findProjectWorkspace 仍按真实 path/id 匹配：接回真实工作区后无需改数据形状。
  assert.equal(
    findProjectWorkspace(
      { id: 'local', name: 'local', path: 'G:\\work\\demo', branch: 'main', color: '#000', description: '', addedAt: 1 },
      [{ id: 'x', path: 'G:\\work\\demo' }],
    )?.id,
    'x',
  )
})
