/**
 * 构成模式的结构化编辑模型：把 `presets/<name>.md` 的 front matter（skeleton）与
 * 正文拆成可编辑草稿，提供序列化、图分析，以及增删/排序/kind 切换等纯函数。
 *
 * 这一层不碰 DOM，也不调网络：设置面板用它生成两份表示（结构化草稿与源码文本），
 * 保存前统一序列化成服务端 `parsePresetText()` 接受的完整文件。
 *
 * 校验以服务端为准；这里的 `analyzeModeDraft()` 只做同一组规则的前置检查，让
 * 图预览能高亮不可达、回跳、未知目标，并在明显错误时不发保存请求。
 *
 * @module @new-harness/client-ui-core/mode-editor
 */

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'

/** 骨架节点类型。 */
export type ModeNodeKind = 'think' | 'react' | 'gate' | 'stop'

/** 合法节点类型，按 UI 顺序排列。 */
export const MODE_NODE_KINDS: readonly ModeNodeKind[] = Object.freeze(['think', 'react', 'gate', 'stop'])

/** gate 的一条决策路由。 */
export interface ModeRouteDraft {
  /** 模型输出命中的取值。 */
  readonly decision: string
  /** 目标节点 id。 */
  readonly target: string
}

/** 编辑中的一个骨架节点；输入框里的值保持字符串，序列化时再转成数字。 */
export interface ModeNodeDraft {
  /** 节点 id；模式内唯一。 */
  readonly id: string
  /** 节点类型。 */
  readonly kind: ModeNodeKind
  /** think/gate 的提示词；其他类型为空串。 */
  readonly prompt: string
  /** gate 的路由；其他类型为空数组。 */
  readonly routes: readonly ModeRouteDraft[]
  /** 显式 next；空串表示走数组顺序。 */
  readonly next: string
  /** 该节点覆盖的 provider；空串表示继承。 */
  readonly provider: string
  /** 该节点覆盖的 model；空串表示继承。 */
  readonly model: string
  /** 该节点的工具 allow 列表。 */
  readonly toolsAllow: readonly string[]
  /** 该节点的工具 deny 列表。 */
  readonly toolsDeny: readonly string[]
  /** 该节点内的 step 上限；空串表示不设。 */
  readonly maxSteps: string
  /** 解析时遇到的未知字段；原样带回，分析时报错而不是静默丢弃。 */
  readonly extra?: Readonly<Record<string, unknown>>
}

/** 编辑中的一份模式。 */
export interface ModeDraft {
  /** 模式名。 */
  readonly name: string
  /** 一句话说明。 */
  readonly description: string
  /** system prompt 正文。 */
  readonly prompt: string
  /** 节点顺序。 */
  readonly nodes: readonly ModeNodeDraft[]
  /** front matter 里其余字段（provider、tools、readOnlyTools、approval 等），原样保留。 */
  readonly extra: Readonly<Record<string, unknown>>
}

/** 一条校验问题；`field` 是点分字段路径（如 `nodes[1].next`）。 */
export interface ModeIssue {
  /** 错误阻断保存；警告只提示。 */
  readonly level: 'error' | 'warning'
  /** 字段路径。 */
  readonly field: string
  /** 人类可读说明。 */
  readonly message: string
}

/** 图里的一条边。 */
export interface ModeGraphEdge {
  /** 源节点下标。 */
  readonly from: number
  /** 目标节点下标；目标未知时省略。 */
  readonly to?: number
  /** 边上的标签：`next`、`fallthrough` 或决策名。 */
  readonly label: string
  /** 边的来源。 */
  readonly kind: 'next' | 'fallthrough' | 'route'
  /** 这条边的问题说明（未知目标、回跳等）。 */
  readonly problem?: string
}

/** 一份模式的分析结果。 */
export interface ModeAnalysis {
  /** 全部问题，按字段顺序。 */
  readonly issues: readonly ModeIssue[]
  /** 全部边（含坏边，便于高亮）。 */
  readonly edges: readonly ModeGraphEdge[]
  /** 每个节点是否从第一个节点可达。 */
  readonly reachable: readonly boolean[]
  /** 是否可以在本地放行保存（没有 error 级问题）。 */
  readonly ok: boolean
}

/** front matter 起点。 */
const FRONT_MATTER_START = '---\n'

/**
 * 判断值是否为非数组的普通对象。
 * @param value - 待判断的值。
 * @returns 是普通对象时为 true。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 把未知值读成字符串数组；非法时返回空数组。
 * @param value - 原始值。
 * @returns 字符串数组。
 */
function readStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string')
}

/**
 * 读一个可选字符串。
 * @param value - 原始值。
 * @returns 字符串；非字符串时为空串。
 */
function readString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * 读一个可选数字为输入框字符串。
 * @param value - 原始值。
 * @returns 数字字符串；非数字时为空串。
 */
function readNumber(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : ''
}

/**
 * 解析节点数组。
 * @param raw - front matter 里的 skeleton。
 * @returns 节点草稿。
 */
function readNodes(raw: unknown): ModeNodeDraft[] {
  if (!Array.isArray(raw)) throw new Error('字段 "skeleton" 必须是节点数组')
  return raw.map((item, index) => readNode(item, index))
}

/**
 * 解析单个节点。
 * @param item - skeleton 里的一项。
 * @param index - 下标，用于缺省 id 与报错。
 * @returns 节点草稿。
 */
function readNode(item: unknown, index: number): ModeNodeDraft {
  const where = `skeleton[${index}]`
  if (!isRecord(item)) throw new Error(`字段 "${where}" 必须是 mapping`)
  const kinds = MODE_NODE_KINDS.filter((kind) => item[kind] !== undefined)
  if (kinds.length !== 1) {
    throw new Error(`字段 "${where}" 必须恰好包含 think/react/gate/stop 之一`)
  }
  const kind = kinds[0]!
  const id = typeof item.id === 'string' && item.id.trim() !== '' ? item.id : `step${index + 1}`
  const known = new Set<string>(['id', 'next', 'provider', 'model', 'tools', 'maxSteps', kind])
  const extra: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(item)) {
    if (!known.has(key)) extra[key] = value
  }
  const payload = item[kind]
  let prompt = ''
  let routes: ModeRouteDraft[] = []
  if (kind === 'think') {
    if (typeof payload !== 'string') throw new Error(`字段 "${where}.think" 必须是字符串`)
    prompt = payload.trim()
  } else if (kind === 'gate') {
    if (!isRecord(payload)) throw new Error(`字段 "${where}.gate" 必须是包含 prompt/routes 的 mapping`)
    prompt = readString(payload.prompt).trim()
    if (payload.routes !== undefined) {
      if (!isRecord(payload.routes)) throw new Error(`字段 "${where}.gate.routes" 必须是 mapping`)
      routes = Object.entries(payload.routes).map(([decision, target]) => ({
        decision,
        target: typeof target === 'string' ? target : '',
      }))
    }
    const unknownGate = Object.keys(payload).filter((key) => key !== 'prompt' && key !== 'routes')
    for (const key of unknownGate) extra[`gate.${key}`] = payload[key]
  } else if (payload !== null && payload !== undefined) {
    if (!isRecord(payload) || Object.keys(payload).length > 0) {
      throw new Error(`字段 "${where}.${kind}" 不接受选项`)
    }
  }
  let toolsAllow: string[] = []
  let toolsDeny: string[] = []
  if (item.tools !== undefined) {
    if (!isRecord(item.tools)) throw new Error(`字段 "${where}.tools" 必须是 mapping`)
    toolsAllow = readStringList(item.tools.allow)
    toolsDeny = readStringList(item.tools.deny)
    for (const key of Object.keys(item.tools)) {
      if (key !== 'allow' && key !== 'deny') extra[`tools.${key}`] = (item.tools as Record<string, unknown>)[key]
    }
  }
  return {
    id,
    kind,
    prompt,
    routes,
    next: readString(item.next),
    provider: readString(item.provider),
    model: readString(item.model),
    toolsAllow,
    toolsDeny,
    maxSteps: readNumber(item.maxSteps),
    ...(Object.keys(extra).length === 0 ? {} : { extra }),
  }
}

/**
 * 切分 front matter 与正文。
 * @param text - 完整文件内容。
 * @returns 前置 mapping 与正文。
 */
function splitDocument(text: string): { readonly meta: Record<string, unknown>; readonly body: string } {
  const normalized = text.replace(/\r\n/g, '\n')
  if (!normalized.startsWith(FRONT_MATTER_START)) return { meta: {}, body: normalized.trim() }
  const end = normalized.indexOf('\n---\n', 4)
  if (end < 0) throw new Error('front matter 没有闭合的 "---"')
  let parsed: unknown
  try {
    parsed = parseYaml(normalized.slice(4, end))
  } catch (error) {
    throw new Error(`front matter YAML 解析失败：${error instanceof Error ? error.message : String(error)}`)
  }
  if (parsed !== null && parsed !== undefined && !isRecord(parsed)) {
    throw new Error('front matter 必须是 mapping')
  }
  return { meta: (parsed ?? {}) as Record<string, unknown>, body: normalized.slice(end + 5).trim() }
}

/**
 * 解析一份模式文本为结构化草稿。
 *
 * 只做形状解析；未知目标、回跳、不可达等交给 `analyzeModeDraft()`。结构不是合法
 * 模式（例如 skeleton 不是数组）时抛错，调用方保留源码视图并展示错误。
 * @param name - 模式名。
 * @param text - 完整文件内容。
 * @returns 编辑草稿。
 */
export function parseModeDraft(name: string, text: string): ModeDraft {
  const { meta, body } = splitDocument(text)
  const nodes = meta.skeleton === undefined ? [] : readNodes(meta.skeleton)
  const extra: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(meta)) {
    if (key === 'skeleton' || key === 'description') continue
    extra[key] = value
  }
  return {
    name,
    description: readString(meta.description),
    prompt: body,
    nodes,
    extra,
  }
}

/**
 * 把一个节点草稿转成 front matter 的 mapping。
 * @param node - 节点草稿。
 * @returns YAML mapping。
 */
function nodeToMeta(node: ModeNodeDraft): Record<string, unknown> {
  const out: Record<string, unknown> = { ...node.extra, id: node.id.trim() }
  if (node.kind === 'think') out.think = node.prompt.trim()
  else if (node.kind === 'gate') {
    const routes: Record<string, string> = {}
    for (const route of node.routes) {
      const decision = route.decision.trim()
      if (decision === '') continue
      routes[decision] = route.target.trim()
    }
    out.gate = { prompt: node.prompt.trim(), routes }
  } else out[node.kind] = {}
  const next = node.next.trim()
  if (next !== '') out.next = next
  if (node.kind !== 'stop') {
    if (node.provider.trim() !== '') out.provider = node.provider.trim()
    if (node.model.trim() !== '') out.model = node.model.trim()
    const maxSteps = node.maxSteps.trim()
    if (maxSteps !== '') out.maxSteps = Number(maxSteps)
    const tools = {
      ...(node.toolsAllow.length === 0 ? {} : { allow: [...node.toolsAllow] }),
      ...(node.toolsDeny.length === 0 ? {} : { deny: [...node.toolsDeny] }),
    }
    if (Object.keys(tools).length > 0) out.tools = tools
  }
  return out
}

/**
 * 把结构化草稿序列化成服务端接受的完整模式文件。
 *
 * 没有节点时不写 skeleton（运行时等价于单 react）；正文为空时仍写出，交给分析/服务端
 * 报错。最终文本以 `---\n` 开头、以换行结尾。
 * @param draft - 编辑草稿。
 * @returns 完整文件内容。
 */
export function serializeModeDraft(draft: ModeDraft): string {
  const meta: Record<string, unknown> = { ...draft.extra }
  if (draft.description.trim() !== '') meta.description = draft.description.trim()
  else delete meta.description
  if (draft.nodes.length > 0) meta.skeleton = draft.nodes.map(nodeToMeta)
  else delete meta.skeleton
  const yaml = stringifyYaml(meta, { lineWidth: 0 })
  const body = draft.prompt.trim()
  return `${FRONT_MATTER_START}${yaml}---\n${body}\n`
}

/**
 * 造一份新模式的草稿：一个 react 节点与一句起手 prompt。
 * @param name - 模式名。
 * @returns 草稿。
 */
export function createModeDraft(name: string): ModeDraft {
  return {
    name,
    description: '我的构成模式',
    prompt: 'You solve the task. Call tools when needed, then answer.',
    nodes: [{ ...blankNode('react', 1) }],
    extra: {},
  }
}

/**
 * 造一个空节点。
 * @param kind - 节点类型。
 * @param index - 1-based 序号，用于默认 id。
 * @returns 节点草稿。
 */
export function blankNode(kind: ModeNodeKind, index: number): ModeNodeDraft {
  return {
    id: `step${index}`,
    kind,
    prompt: '',
    routes: [],
    next: '',
    provider: '',
    model: '',
    toolsAllow: [],
    toolsDeny: [],
    maxSteps: '',
  }
}

/**
 * 解析工具列表输入（逗号/空白分隔）。
 * @param text - 输入框内容。
 * @returns 去重后的工具名。
 */
export function parseToolsText(text: string): string[] {
  const seen = new Set<string>()
  for (const entry of text.split(/[,，\s]+/)) {
    const name = entry.trim()
    if (name !== '') seen.add(name)
  }
  return [...seen]
}

/**
 * 把工具列表渲染成输入框文本。
 * @param entries - 工具名。
 * @returns 逗号分隔文本。
 */
export function formatToolsText(entries: readonly string[]): string {
  return entries.join(', ')
}

/**
 * 检查一个输入是否非空。
 * @param value - 输入值。
 * @returns 去空白后是否非空。
 */
function filled(value: string): boolean {
  return value.trim() !== ''
}

/**
 * 分析草稿：节点字段、跳转目标、回跳、可达性与 gate 路由。
 *
 * 规则与 `@new-harness/preset` 的加载期校验一致（本构建只允许向前跳）；图预览直接
 * 消费这里返回的边与 reachable。
 * @param draft - 编辑草稿。
 * @returns 分析结果。
 */
export function analyzeModeDraft(draft: ModeDraft): ModeAnalysis {
  const issues: ModeIssue[] = []
  const edges: ModeGraphEdge[] = []
  const nodes = draft.nodes
  if (draft.prompt.trim() === '') {
    issues.push({ level: 'error', field: 'prompt', message: '模式正文（system prompt）不能为空' })
  }
  if (nodes.length === 0) {
    issues.push({ level: 'warning', field: 'nodes', message: '没有骨架节点：运行时按单个 react 节点处理' })
  }
  const indexOf = new Map<string, number>()
  nodes.forEach((node, index) => {
    const id = node.id.trim()
    if (id === '') {
      issues.push({ level: 'error', field: `nodes[${index}].id`, message: '节点 id 不能为空' })
      return
    }
    if (indexOf.has(id)) {
      issues.push({ level: 'error', field: `nodes[${index}].id`, message: `节点 id "${id}" 重复` })
      return
    }
    indexOf.set(id, index)
  })
  const assertTarget = (from: number, target: string, field: string): number | undefined => {
    const to = indexOf.get(target)
    if (to === undefined) {
      issues.push({ level: 'error', field, message: `跳转到未知节点 "${target}"` })
      return undefined
    }
    if (to <= from) {
      issues.push({ level: 'error', field, message: `回跳到 "${target}"：本构建只允许向前跳` })
    }
    return to
  }
  nodes.forEach((node, index) => {
    const field = `nodes[${index}]`
    if (node.kind === 'think' && !filled(node.prompt)) {
      issues.push({ level: 'error', field: `${field}.prompt`, message: 'think 节点的 prompt 不能为空' })
    }
    if (node.kind === 'gate') {
      if (!filled(node.prompt)) {
        issues.push({ level: 'error', field: `${field}.prompt`, message: 'gate 节点的 prompt 不能为空' })
      }
      if (node.routes.length === 0) {
        issues.push({ level: 'error', field: `${field}.routes`, message: 'gate 节点至少需要一条路由' })
      }
      const decisions = new Set<string>()
      node.routes.forEach((route, routeIndex) => {
        const decision = route.decision.trim()
        if (decision === '') {
          issues.push({ level: 'error', field: `${field}.routes[${routeIndex}].decision`, message: '决策名不能为空' })
        } else if (decisions.has(decision)) {
          issues.push({ level: 'error', field: `${field}.routes[${routeIndex}].decision`, message: `决策名 "${decision}" 重复` })
        }
        decisions.add(decision)
        const target = route.target.trim()
        if (target === '') {
          issues.push({ level: 'error', field: `${field}.routes[${routeIndex}].target`, message: '路由目标不能为空' })
          edges.push({ from: index, label: decision === '' ? 'route' : decision, kind: 'route', problem: '未知目标' })
          return
        }
        const to = assertTarget(index, target, `${field}.routes[${routeIndex}].target`)
        edges.push({
          from: index,
          ...(to === undefined ? {} : { to }),
          label: decision === '' ? 'route' : decision,
          kind: 'route',
          ...(to === undefined ? { problem: '未知目标' } : to <= index ? { problem: '回跳' } : {}),
        })
      })
    }
    if (node.kind === 'stop') {
      const forbidden: Array<[string, string]> = [
        ['next', node.next],
        ['provider', node.provider],
        ['model', node.model],
        ['maxSteps', node.maxSteps],
      ]
      for (const [key, value] of forbidden) {
        if (filled(value)) issues.push({ level: 'error', field: `${field}.${key}`, message: `stop 节点不能设置 ${key}` })
      }
      if (node.toolsAllow.length > 0 || node.toolsDeny.length > 0) {
        issues.push({ level: 'error', field: `${field}.tools`, message: 'stop 节点不能设置 tools' })
      }
      return
    }
    if (node.toolsAllow.length > 0 && node.toolsDeny.length > 0) {
      issues.push({ level: 'warning', field: `${field}.tools`, message: 'allow 与 deny 同时设置时 deny 优先' })
    }
    if (filled(node.maxSteps)) {
      const value = Number(node.maxSteps)
      if (!Number.isInteger(value) || value < 1) {
        issues.push({ level: 'error', field: `${field}.maxSteps`, message: 'maxSteps 必须是正整数' })
      }
    }
    if (node.kind === 'gate') {
      if (filled(node.next)) {
        const to = assertTarget(index, node.next.trim(), `${field}.next`)
        edges.push({
          from: index,
          ...(to === undefined ? {} : { to }),
          label: 'next',
          kind: 'next',
          ...(to === undefined ? { problem: '未知目标' } : to <= index ? { problem: '回跳' } : {}),
        })
      }
      return
    }
    if (filled(node.next)) {
      const to = assertTarget(index, node.next.trim(), `${field}.next`)
      edges.push({
        from: index,
        ...(to === undefined ? {} : { to }),
        label: 'next',
        kind: 'next',
        ...(to === undefined ? { problem: '未知目标' } : to <= index ? { problem: '回跳' } : {}),
      })
    } else if (index + 1 < nodes.length) {
      edges.push({ from: index, to: index + 1, label: 'fallthrough', kind: 'fallthrough' })
    }
  })

  const successors = nodes.map(() => [] as number[])
  for (const edge of edges) {
    if (edge.to === undefined) continue
    if (edge.to <= edge.from) continue
    successors[edge.from]?.push(edge.to)
  }
  const reachable = nodes.map(() => false)
  if (nodes.length > 0) {
    reachable[0] = true
    const queue = [0]
    while (queue.length > 0) {
      const current = queue.shift()!
      for (const to of successors[current] ?? []) {
        if (reachable[to] === true) continue
        reachable[to] = true
        queue.push(to)
      }
    }
    nodes.forEach((node, index) => {
      if (reachable[index] === true) return
      issues.push({
        level: 'error',
        field: `nodes[${index}].id`,
        message: `节点 "${node.id.trim() || `#${index + 1}`}" 从第一个节点不可达`,
      })
    })
  }
  return {
    issues: Object.freeze(issues),
    edges: Object.freeze(edges),
    reachable: Object.freeze(reachable),
    ok: issues.every((issue) => issue.level !== 'error'),
  }
}

/**
 * 取某个字段路径上的错误。
 * @param analysis - 分析结果。
 * @param field - 字段路径。
 * @returns 该字段的问题。
 */
export function issuesFor(analysis: ModeAnalysis, field: string): readonly ModeIssue[] {
  return analysis.issues.filter((issue) => issue.field === field || issue.field.startsWith(`${field}.`))
}

/**
 * 追加一个节点。
 * @param draft - 草稿。
 * @param kind - 新节点类型。
 * @param index - 插入到该下标之前；省略时追加到末尾。
 * @returns 新草稿。
 */
export function addNode(draft: ModeDraft, kind: ModeNodeKind, index?: number): ModeDraft {
  const node = blankNode(kind, draft.nodes.length + 1)
  const nodes = [...draft.nodes]
  nodes.splice(index ?? nodes.length, 0, node)
  return { ...draft, nodes }
}

/**
 * 删除一个节点。
 * @param draft - 草稿。
 * @param index - 节点下标。
 * @returns 新草稿。
 */
export function removeNode(draft: ModeDraft, index: number): ModeDraft {
  return { ...draft, nodes: draft.nodes.filter((_node, at) => at !== index) }
}

/**
 * 上移/下移一个节点。
 * @param draft - 草稿。
 * @param index - 节点下标。
 * @param delta - `-1` 上移，`1` 下移。
 * @returns 新草稿；越界时原样返回。
 */
export function moveNode(draft: ModeDraft, index: number, delta: -1 | 1): ModeDraft {
  const target = index + delta
  if (index < 0 || index >= draft.nodes.length || target < 0 || target >= draft.nodes.length) return draft
  const nodes = [...draft.nodes]
  const [node] = nodes.splice(index, 1)
  nodes.splice(target, 0, node!)
  return { ...draft, nodes }
}

/**
 * 局部更新一个节点。
 * @param draft - 草稿。
 * @param index - 节点下标。
 * @param patch - 要覆盖的字段。
 * @returns 新草稿。
 */
export function updateNode(draft: ModeDraft, index: number, patch: Partial<ModeNodeDraft>): ModeDraft {
  return {
    ...draft,
    nodes: draft.nodes.map((node, at) => (at === index ? { ...node, ...patch } : node)),
  }
}

/**
 * 切换节点类型，并清掉该类型不接受的字段。
 * @param draft - 草稿。
 * @param index - 节点下标。
 * @param kind - 新类型。
 * @returns 新草稿。
 */
export function setNodeKind(draft: ModeDraft, index: number, kind: ModeNodeKind): ModeDraft {
  const node = draft.nodes[index]
  if (node === undefined) return draft
  const next: ModeNodeDraft = {
    ...node,
    kind,
    prompt: kind === 'think' || kind === 'gate' ? node.prompt : '',
    routes: kind === 'gate'
      ? (node.routes.length > 0 ? node.routes : [{ decision: '', target: '' }])
      : [],
    next: kind === 'stop' ? '' : node.next,
    provider: kind === 'stop' ? '' : node.provider,
    model: kind === 'stop' ? '' : node.model,
    toolsAllow: kind === 'stop' ? [] : node.toolsAllow,
    toolsDeny: kind === 'stop' ? [] : node.toolsDeny,
    maxSteps: kind === 'stop' ? '' : node.maxSteps,
  }
  return updateNode(draft, index, next)
}

/**
 * 给 gate 节点追加一条空路由。
 * @param draft - 草稿。
 * @param index - 节点下标。
 * @returns 新草稿。
 */
export function addRoute(draft: ModeDraft, index: number): ModeDraft {
  const node = draft.nodes[index]
  if (node === undefined) return draft
  return updateNode(draft, index, { routes: [...node.routes, { decision: '', target: '' }] })
}

/**
 * 更新 gate 的一条路由。
 * @param draft - 草稿。
 * @param index - 节点下标。
 * @param routeIndex - 路由下标。
 * @param patch - 决策名或目标。
 * @returns 新草稿。
 */
export function updateRoute(
  draft: ModeDraft,
  index: number,
  routeIndex: number,
  patch: Partial<ModeRouteDraft>,
): ModeDraft {
  const node = draft.nodes[index]
  if (node === undefined) return draft
  return updateNode(draft, index, {
    routes: node.routes.map((route, at) => (at === routeIndex ? { ...route, ...patch } : route)),
  })
}

/**
 * 删除 gate 的一条路由。
 * @param draft - 草稿。
 * @param index - 节点下标。
 * @param routeIndex - 路由下标。
 * @returns 新草稿。
 */
export function removeRoute(draft: ModeDraft, index: number, routeIndex: number): ModeDraft {
  const node = draft.nodes[index]
  if (node === undefined) return draft
  return updateNode(draft, index, { routes: node.routes.filter((_route, at) => at !== routeIndex) })
}

/**
 * 更新节点的工具列表。
 * @param draft - 草稿。
 * @param index - 节点下标。
 * @param side - allow 或 deny。
 * @param entries - 工具名。
 * @returns 新草稿。
 */
export function setNodeTools(
  draft: ModeDraft,
  index: number,
  side: 'allow' | 'deny',
  entries: readonly string[],
): ModeDraft {
  return updateNode(draft, index, side === 'allow' ? { toolsAllow: [...entries] } : { toolsDeny: [...entries] })
}

/**
 * 更新模式说明。
 * @param draft - 草稿。
 * @param description - 说明。
 * @returns 新草稿。
 */
export function setDescription(draft: ModeDraft, description: string): ModeDraft {
  return { ...draft, description }
}

/**
 * 更新模式正文（system prompt）。
 * @param draft - 草稿。
 * @param prompt - 正文。
 * @returns 新草稿。
 */
export function setModePrompt(draft: ModeDraft, prompt: string): ModeDraft {
  return { ...draft, prompt }
}
