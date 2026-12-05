/**
 * 预设：`<home>/presets/<name>.md` 是一个人可读的“agent 模式”定义。
 *
 * 正文是 system prompt；可选 front matter 选择 provider/model、工具 allow/deny、
 * 只读策略与最大步数。没有 front matter 的旧文件仍然只作为 prompt。
 *
 * @module @new-harness/preset
 */

import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'

/** 预设里的工具策略。 */
export interface PresetTools {
  /** 只允许的工具名。 */
  readonly allow?: readonly string[]
  /** 拒绝的工具名；优先于 allow。 */
  readonly deny?: readonly string[]
  /** 未命中时的默认决定；默认 `deny`。 */
  readonly fallback?: 'allow' | 'deny'
}

/** 预设里的审批规则。 */
export interface PresetApproval {
  /** 允许的命令正则。 */
  readonly allow?: readonly string[]
  /** 拒绝的命令正则；优先于 allow。 */
  readonly deny?: readonly string[]
}

/**
 * 模式级能力行覆盖。
 *
 * 只覆盖已加载 bundle 里真实存在的行：`disabled` 删除、`config` 整行替换；
 * 未知 id 由 compose 记 warning。顺序上 profile 的 `rows`/`compose` 先应用，
 * 这里的覆盖后应用（模式更具体，最后胜）。
 */
export interface PresetRow {
  /** 目标能力行 id。 */
  readonly id: string
  /** 整行替换的配置；不深合并。 */
  readonly config?: Readonly<Record<string, unknown>>
  /** 为真时删除该行。 */
  readonly disabled?: boolean
}

/**
 * 所有可执行节点共有的配置；`stop` 不接受这些字段。
 */
export interface PresetNodeBase {
  /** 节点 id，模式内唯一。 */
  readonly id: string
  /** 下一个节点 id；省略时走数组里的下一个。 */
  readonly next?: string
  /** 覆盖本轮默认 provider；省略时继承模式/入口路由。 */
  readonly provider?: string
  /** 覆盖本轮默认模型；省略时继承模式/入口路由。 */
  readonly model?: string
  /** 该节点的工具可见面；省略时沿用模式的工具策略。 */
  readonly tools?: {
    /** 只允许的工具名。 */
    readonly allow?: readonly string[]
    /** 拒绝的工具名；优先于 allow。 */
    readonly deny?: readonly string[]
  }
  /** 该节点内最多跑几个 step；省略时只受本轮总预算约束。 */
  readonly maxSteps?: number
}

/**
 * 构成模式骨架里的一个节点。
 *
 * 节点按数组顺序推进，`next` 或 gate 的 `routes` 可以跳到后面的节点；数组末尾
 * 即本轮结束。`think`/`gate` 都不向模型提供工具，`react` 是工具循环，`stop`
 * 是显式结束。节点 id 在模式内唯一。
 */
export type PresetNode =
  | (PresetNodeBase & {
    readonly kind: 'think'
    readonly prompt: string
  })
  | (PresetNodeBase & {
    readonly kind: 'react'
  })
  | (PresetNodeBase & {
    readonly kind: 'gate'
    /** 决策提示词；实际 system 文本还会追加合法取值列表。 */
    readonly prompt: string
    /** 模型输出命中哪个取值就走哪个节点 id。 */
    readonly routes: Readonly<Record<string, string>>
  })
  | {
    readonly id: string
    readonly kind: 'stop'
  }

/** 一份 agent 模式预设。 */
export interface Preset {
  /** 预设名，即文件名去掉 `.md`。 */
  readonly name: string
  /** system prompt 正文。 */
  readonly content: string
  /** 文件绝对路径；内置模式没有文件，为空串。 */
  readonly path: string
  /** 是否来自仓库内置模式；用户同名文件覆盖后为 false。 */
  readonly builtin?: boolean
  /** 一句话说明；用于列表。 */
  readonly description?: string
  /** 覆盖默认模型 provider。 */
  readonly provider?: string
  /** 覆盖默认模型名。 */
  readonly model?: string
  /** 工具 allow/deny。 */
  readonly tools?: PresetTools
  /** 是否只读工具：只允许读取类与无副作用工具。 */
  readonly readOnlyTools?: boolean
  /** 单轮最大步数。 */
  readonly maxSteps?: number
  /**
   * 模式级能力行覆盖。
   *
   * 在 profile 的 `rows`/`compose` 之后应用；用于让一个模式禁用/改写某些能力行。
   */
  readonly rows?: readonly PresetRow[]
  /**
   * 构成模式骨架：节点的有序序列。
   *
   * 省略时等价于只有 `react` 一段，行为与只有 prompt/config 的旧预设完全一致。
   * 旧的简写（不带 `id` 的 `think` / `react` 项）仍然可用，按数组顺序生成 id。
   */
  readonly skeleton?: readonly PresetNode[]
  /** 本地 sandbox 拒绝的命令子串。 */
  readonly sandboxDeny?: readonly string[]
  /** OS 级 subprocess sandbox；目前只支持 windows-low。 */
  readonly sandbox?: 'windows-low'
  /** 该模式的命令审批规则。 */
  readonly approval?: PresetApproval
}

/** 合法名字：字母、数字、点、下划线、短横线，且不以点开头。 */
const NAME_PATTERN = /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/

/**
 * 校验预设名。
 * @param name - 用户给的名字。
 */
function assertName(name: string): void {
  if (!NAME_PATTERN.test(name) || name.includes('..')) {
    throw new Error(`invalid preset name "${name}"`)
  }
}

/** 骨架允许的节点键。 */
const NODE_KINDS = ['think', 'react', 'gate', 'stop'] as const

/**
 * 判断值是否为非数组的普通对象。
 * @param value - 待判断的值。
 * @returns 是普通对象时为 true。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 解析构成模式骨架。
 *
 * 每个节点是一个 mapping：`id`（可省，省了按 `step1`、`step2` 生成）、一个
 * 节点键（`think`/`react`/`gate`/`stop`）与可选的 `next`。`think` 的值是非空
 * prompt；`gate` 的值是 `{ prompt, routes }`；`react` 与 `stop` 不接受选项。
 * 解析后校验 id 唯一、跳转目标存在、所有跳转只能向前、所有节点可达。
 *
 * @param name - 预设名，用于错误消息。
 * @param value - front matter 里的 `skeleton`。
 * @returns 冻结的节点序列。
 */
function readSkeleton(name: string, value: unknown): readonly PresetNode[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`preset "${name}" field "skeleton" must be a non-empty array of nodes`)
  }
  const nodes: PresetNode[] = []
  const ids: string[] = []
  for (const [index, item] of value.entries()) {
    const where = `skeleton[${index}]`
    if (!isRecord(item)) {
      throw new Error(`preset "${name}" field "${where}" must be a mapping with one node key`)
    }
    const kinds = NODE_KINDS.filter((kind) => item[kind] !== undefined)
    if (kinds.length !== 1) {
      throw new Error(`preset "${name}" field "${where}" must have exactly one of think/react/gate/stop`)
    }
    const kind = kinds[0]!
    const commonKeys = ['id', 'next', 'provider', 'model', 'tools', 'maxSteps']
    const unknown = Object.keys(item).filter((key) => key !== kind && !commonKeys.includes(key))
    if (unknown.length > 0) {
      throw new Error(`preset "${name}" field "${where}" has unknown field "${unknown[0]}"`)
    }
    const id = item.id === undefined ? `step${index + 1}` : item.id
    if (typeof id !== 'string' || id.trim() === '') {
      throw new Error(`preset "${name}" field "${where}.id" must be a non-empty string`)
    }
    const next = item.next
    if (next !== undefined && (typeof next !== 'string' || next.trim() === '')) {
      throw new Error(`preset "${name}" field "${where}.next" must be a non-empty string`)
    }
    const provider = item.provider
    if (provider !== undefined && (typeof provider !== 'string' || provider.trim() === '')) {
      throw new Error(`preset "${name}" field "${where}.provider" must be a non-empty string`)
    }
    const model = item.model
    if (model !== undefined && (typeof model !== 'string' || model.trim() === '')) {
      throw new Error(`preset "${name}" field "${where}.model" must be a non-empty string`)
    }
    const maxSteps = item.maxSteps
    if (maxSteps !== undefined && (typeof maxSteps !== 'number' || !Number.isInteger(maxSteps) || maxSteps < 1)) {
      throw new Error(`preset "${name}" field "${where}.maxSteps" must be a positive integer`)
    }
    let tools: PresetNodeBase['tools']
    if (item.tools !== undefined) {
      const raw = item.tools
      if (!isRecord(raw)) {
        throw new Error(`preset "${name}" field "${where}.tools" must be a mapping`)
      }
      const unknownTool = Object.keys(raw).filter((key) => key !== 'allow' && key !== 'deny')
      if (unknownTool.length > 0) {
        throw new Error(`preset "${name}" field "${where}.tools" has unknown field "${unknownTool[0]}"`)
      }
      const readList = (value: unknown, field: string): readonly string[] => {
        if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
          throw new Error(`preset "${name}" field "${field}" must be an array of non-empty strings`)
        }
        return Object.freeze(value as string[])
      }
      const allow = raw.allow === undefined ? undefined : readList(raw.allow, `${where}.tools.allow`)
      const deny = raw.deny === undefined ? undefined : readList(raw.deny, `${where}.tools.deny`)
      if (allow === undefined && deny === undefined) {
        throw new Error(`preset "${name}" field "${where}.tools" must set allow or deny`)
      }
      tools = Object.freeze({
        ...(allow === undefined ? {} : { allow }),
        ...(deny === undefined ? {} : { deny }),
      })
    }
    const common = {
      id,
      ...(next === undefined ? {} : { next }),
      ...(provider === undefined ? {} : { provider: provider.trim() }),
      ...(model === undefined ? {} : { model: model.trim() }),
      ...(tools === undefined ? {} : { tools }),
      ...(maxSteps === undefined ? {} : { maxSteps }),
    }
    const payload = item[kind]
    if (kind === 'think') {
      if (typeof payload !== 'string' || payload.trim() === '') {
        throw new Error(`preset "${name}" field "${where}.think" must be a non-empty string`)
      }
      nodes.push(Object.freeze({ ...common, kind: 'think', prompt: payload.trim() }))
    } else if (kind === 'react') {
      if (payload !== null && payload !== undefined) {
        if (!isRecord(payload) || Object.keys(payload).length > 0) {
          throw new Error(`preset "${name}" field "${where}.react" does not take options in this build`)
        }
      }
      nodes.push(Object.freeze({ ...common, kind: 'react' }))
    } else if (kind === 'stop') {
      if (payload !== null && payload !== undefined) {
        if (!isRecord(payload) || Object.keys(payload).length > 0) {
          throw new Error(`preset "${name}" field "${where}.stop" does not take options`)
        }
      }
      const extra = ['next', 'provider', 'model', 'tools', 'maxSteps'].filter((key) => item[key] !== undefined)
      if (extra.length > 0) {
        throw new Error(`preset "${name}" field "${where}.stop" cannot set "${extra[0]}"`)
      }
      nodes.push(Object.freeze({ id, kind: 'stop' }))
    } else {
      if (!isRecord(payload)) {
        throw new Error(`preset "${name}" field "${where}.gate" must be a mapping with prompt and routes`)
      }
      const prompt = payload.prompt
      if (typeof prompt !== 'string' || prompt.trim() === '') {
        throw new Error(`preset "${name}" field "${where}.gate.prompt" must be a non-empty string`)
      }
      if (!isRecord(payload.routes) || Object.keys(payload.routes).length === 0) {
        throw new Error(`preset "${name}" field "${where}.gate.routes" must be a non-empty mapping`)
      }
      const routes: Record<string, string> = {}
      for (const [decision, target] of Object.entries(payload.routes)) {
        if (decision.trim() === '') {
          throw new Error(`preset "${name}" field "${where}.gate.routes" has an empty decision`)
        }
        if (typeof target !== 'string' || target.trim() === '') {
          throw new Error(`preset "${name}" field "${where}.gate.routes.${decision}" must be a node id`)
        }
        routes[decision] = target
      }
      const unknownGate = Object.keys(payload).filter((key) => key !== 'prompt' && key !== 'routes')
      if (unknownGate.length > 0) {
        throw new Error(`preset "${name}" field "${where}.gate" has unknown field "${unknownGate[0]}"`)
      }
      nodes.push(Object.freeze({
        ...common,
        kind: 'gate',
        prompt: prompt.trim(),
        routes: Object.freeze(routes),
      }))
    }
    ids.push(id)
  }

  const indexOf = new Map<string, number>()
  for (const [index, id] of ids.entries()) {
    if (indexOf.has(id)) {
      throw new Error(`preset "${name}" field "skeleton" has duplicate node id "${id}"`)
    }
    indexOf.set(id, index)
  }
  /** 校验一个跳转目标：必须存在、且在数组里更靠后（本构建不允许成环）。 */
  const assertTarget = (from: number, target: string, field: string): number => {
    const to = indexOf.get(target)
    if (to === undefined) {
      throw new Error(`preset "${name}" field "${field}" jumps to unknown node "${target}"`)
    }
    if (to <= from) {
      throw new Error(`preset "${name}" field "${field}" jumps backward to "${target}"; this build only runs forward`)
    }
    return to
  }
  const successors: number[][] = []
  for (const [index, node] of nodes.entries()) {
    const next: number[] = []
    if (node.kind === 'gate') {
      for (const [decision, target] of Object.entries(node.routes)) {
        next.push(assertTarget(index, target, `skeleton[${index}].gate.routes.${decision}`))
      }
    }
    if (node.kind !== 'stop') {
      if (node.next !== undefined) {
        next.push(assertTarget(index, node.next, `skeleton[${index}].next`))
      } else if (node.kind !== 'gate' && index + 1 < nodes.length) {
        // gate 的分支只由 routes（与可选 fallback next）决定，不默认落到下一项。
        next.push(index + 1)
      }
    }
    successors.push(next)
  }
  // 所有节点都必须从第一个节点可达；被 gate 跳过的死节点在加载期就被拒绝。
  const seen = new Set<number>([0])
  const queue = [0]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const to of successors[current] ?? []) {
      if (seen.has(to)) continue
      seen.add(to)
      queue.push(to)
    }
  }
  for (const [index, id] of ids.entries()) {
    if (!seen.has(index)) {
      throw new Error(`preset "${name}" field "skeleton" node "${id}" is unreachable from the first node`)
    }
  }
  return Object.freeze(nodes)
}

/**
 * 把未知值读成字符串数组。
 * @param value - front matter 里的值。
 * @param field - 字段名，用于报错。
 * @returns 字符串数组。
 */
function stringList(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0)) {
    throw new Error(`preset field "${field}" must be an array of non-empty strings`)
  }
  return Object.freeze(value as string[])
}

/**
 * 解析模式级能力行覆盖。
 * @param name - 预设名，用于错误消息。
 * @param value - front matter 里的 `rows`。
 * @returns 冻结的行覆盖；空数组保持空数组。
 */
function readRows(name: string, value: unknown): readonly PresetRow[] {
  if (!Array.isArray(value)) {
    throw new Error(`preset "${name}" field "rows" must be an array of row overrides`)
  }
  const rows: PresetRow[] = []
  for (const [index, item] of value.entries()) {
    const where = `rows[${index}]`
    if (!isRecord(item)) {
      throw new Error(`preset "${name}" field "${where}" must be a mapping with "id"`)
    }
    const unknown = Object.keys(item).filter((key) => key !== 'id' && key !== 'config' && key !== 'disabled')
    if (unknown.length > 0) {
      throw new Error(`preset "${name}" field "${where}" has unknown field "${unknown[0]}"`)
    }
    const id = item.id
    if (typeof id !== 'string' || id.trim() === '') {
      throw new Error(`preset "${name}" field "${where}.id" must be a non-empty string`)
    }
    if (item.disabled !== undefined && typeof item.disabled !== 'boolean') {
      throw new Error(`preset "${name}" field "${where}.disabled" must be a boolean`)
    }
    if (item.config !== undefined && !isRecord(item.config)) {
      throw new Error(`preset "${name}" field "${where}.config" must be a mapping`)
    }
    if (item.disabled === undefined && item.config === undefined) {
      throw new Error(`preset "${name}" field "${where}" must set "disabled" or "config"`)
    }
    rows.push(Object.freeze({
      id,
      ...(item.config === undefined ? {} : { config: Object.freeze({ ...item.config }) }),
      ...(item.disabled === undefined ? {} : { disabled: item.disabled }),
    }))
  }
  return Object.freeze(rows)
}

/**
 * 解析一份预设文件。
 * @param name - 预设名。
 * @param path - 文件路径。
 * @param raw - 文件内容。
 * @returns 预设。
 */
function parsePreset(name: string, path: string, raw: string): Preset {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/^\uFEFF/, '')
  let meta: Record<string, unknown> = {}
  let body = normalized
  if (normalized.startsWith('---\n')) {
    const end = normalized.indexOf('\n---\n', 4)
    if (end < 0) throw new Error(`preset "${name}" has an unclosed front matter block`)
    const parsed: unknown = parseYaml(normalized.slice(4, end))
    if (parsed !== null && parsed !== undefined) {
      if (typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`preset "${name}" front matter must be a mapping`)
      }
      meta = parsed as Record<string, unknown>
    }
    body = normalized.slice(end + 5)
  }
  const content = body.trim()
  if (content.length === 0) throw new Error(`preset "${name}" is empty`)

  const description = meta.description === undefined ? undefined : String(meta.description)
  if (meta.provider !== undefined && (typeof meta.provider !== 'string' || meta.provider.length === 0)) {
    throw new Error(`preset "${name}" field "provider" must be a non-empty string`)
  }
  if (meta.model !== undefined && (typeof meta.model !== 'string' || meta.model.length === 0)) {
    throw new Error(`preset "${name}" field "model" must be a non-empty string`)
  }
  if (meta.readOnlyTools !== undefined && typeof meta.readOnlyTools !== 'boolean') {
    throw new Error(`preset "${name}" field "readOnlyTools" must be a boolean`)
  }
  if (
    meta.maxSteps !== undefined
    && (typeof meta.maxSteps !== 'number' || !Number.isInteger(meta.maxSteps) || meta.maxSteps < 1)
  ) {
    throw new Error(`preset "${name}" field "maxSteps" must be a positive integer`)
  }
  if (meta.sandboxDeny !== undefined) {
    stringList(meta.sandboxDeny, 'sandboxDeny')
  }
  if (meta.sandbox !== undefined && meta.sandbox !== 'windows-low') {
    throw new Error(`preset "${name}" field "sandbox" must be "windows-low"`)
  }
  let approval: PresetApproval | undefined
  if (meta.approval !== undefined) {
    if (typeof meta.approval !== 'object' || meta.approval === null || Array.isArray(meta.approval)) {
      throw new Error(`preset "${name}" field "approval" must be a mapping`)
    }
    const value = meta.approval as Record<string, unknown>
    const compile = (patterns: readonly string[], field: string): readonly string[] => {
      for (const pattern of patterns) {
        try {
          new RegExp(pattern)
        } catch {
          throw new Error(`preset "${name}" field "${field}" contains an invalid regular expression: ${pattern}`)
        }
      }
      return patterns
    }
    approval = Object.freeze({
      ...(value.allow === undefined
        ? {}
        : { allow: compile(stringList(value.allow, 'approval.allow'), 'approval.allow') }),
      ...(value.deny === undefined
        ? {}
        : { deny: compile(stringList(value.deny, 'approval.deny'), 'approval.deny') }),
    })
  }
  let tools: PresetTools | undefined
  if (meta.tools !== undefined) {
    if (typeof meta.tools !== 'object' || meta.tools === null || Array.isArray(meta.tools)) {
      throw new Error(`preset "${name}" field "tools" must be a mapping`)
    }
    const value = meta.tools as Record<string, unknown>
    tools = Object.freeze({
      ...(value.allow === undefined ? {} : { allow: stringList(value.allow, 'tools.allow') }),
      ...(value.deny === undefined ? {} : { deny: stringList(value.deny, 'tools.deny') }),
      ...(value.fallback === undefined
        ? {}
        : value.fallback === 'allow' || value.fallback === 'deny'
          ? { fallback: value.fallback }
          : (() => { throw new Error(`preset "${name}" field "tools.fallback" must be "allow" or "deny"`) })()),
    })
  }
  const skeleton = meta.skeleton === undefined ? undefined : readSkeleton(name, meta.skeleton)
  const rows = meta.rows === undefined ? undefined : readRows(name, meta.rows)

  return {
    name,
    content,
    path,
    ...(description === undefined ? {} : { description }),
    ...(meta.provider === undefined ? {} : { provider: meta.provider as string }),
    ...(meta.model === undefined ? {} : { model: meta.model as string }),
    ...(tools === undefined ? {} : { tools }),
    ...(meta.readOnlyTools === undefined ? {} : { readOnlyTools: meta.readOnlyTools as boolean }),
    ...(meta.maxSteps === undefined ? {} : { maxSteps: meta.maxSteps as number }),
    ...(skeleton === undefined ? {} : { skeleton }),
    ...(rows === undefined ? {} : { rows }),
    ...(meta.sandboxDeny === undefined ? {} : { sandboxDeny: stringList(meta.sandboxDeny, 'sandboxDeny') }),
    ...(meta.sandbox === undefined ? {} : { sandbox: meta.sandbox as 'windows-low' }),
    ...(approval === undefined ? {} : { approval }),
  }
}

/** 仓库自带模式：用户文件同名时覆盖。 */
interface BuiltinMode {
  /** 模式名，也是文件名。 */
  readonly name: string
  /** 完整文件内容（front matter + 正文）。 */
  readonly content: string
}

/**
 * 内置模式。产品自带四种真实控制流，用户可以在 `<home>/presets/<name>.md`
 * 写同名文件覆盖，也可以另存一个新名字。
 */
const BUILTIN_MODES: readonly BuiltinMode[] = Object.freeze([
  {
    name: 'react',
    content: `---
description: 基础 ReAct：调模型、按需执行工具，直到模型不再请求工具
---
You solve the task with tools. Call tools when needed, then answer.
`,
  },
  {
    name: 'think-gate',
    content: `---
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
`,
  },
  {
    name: 'plan-execute',
    content: `---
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
`,
  },
  {
    name: 'review-critic',
    content: `---
description: 先做，再审查，最多返工一次
skeleton:
  - id: work
    react: {}
  - id: review
    gate:
      prompt: Review the work. Answer pass if it is correct, revise if it needs one more pass.
      routes:
        pass: done
        revise: revise
  - id: revise
    react: {}
  - id: done
    stop: {}
---
You solve the task, then review and revise once when needed.
`,
  },
])

/**
 * 取内置模式原文。
 * @param name - 模式名。
 * @returns 完整文件内容；没有这个内置模式时为 undefined。
 */
function builtinContent(name: string): string | undefined {
  return BUILTIN_MODES.find((mode) => mode.name === name)?.content
}

/**
 * 列出一个 home 下的预设；没有同名文件的内置模式也包含在内。
 * @param home - harness home。
 * @returns 按名字排序的预设。
 */
export async function loadPresets(home: string): Promise<readonly Preset[]> {
  const dir = join(home, 'presets')
  let names: string[] = []
  try {
    names = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const presets: Preset[] = []
  for (const file of names.sort()) {
    if (!file.endsWith('.md')) continue
    const name = file.slice(0, -'.md'.length)
    const path = join(dir, file)
    let raw: string
    try {
      raw = await readFile(path, 'utf8')
    } catch {
      continue
    }
    try {
      presets.push(parsePreset(name, path, raw))
    } catch (error) {
      // 列表跳过空文件；读取指定预设时仍然报错。
      if (error instanceof Error && / is empty$/.test(error.message)) continue
      throw error
    }
  }
  const seen = new Set(presets.map((preset) => preset.name))
  for (const mode of BUILTIN_MODES) {
    if (seen.has(mode.name)) continue
    presets.push(Object.freeze({ ...parsePreset(mode.name, '', mode.content), builtin: true }))
  }
  presets.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  return Object.freeze(presets)
}

/**
 * 读取一份预设；文件不存在时回落到内置模式。
 * @param home - harness home。
 * @param name - 预设名。
 * @returns 预设。
 */
export async function getPreset(home: string, name: string): Promise<Preset> {
  assertName(name)
  const path = join(home, 'presets', `${name}.md`)
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const builtin = builtinContent(name)
      if (builtin !== undefined) return Object.freeze({ ...parsePreset(name, '', builtin), builtin: true })
      const available = (await loadPresets(home)).map((preset) => preset.name)
      throw new Error(
        available.length === 0
          ? `preset "${name}" not found; no presets in ${join(home, 'presets')}`
          : `preset "${name}" not found; available: ${available.join(', ')}`,
      )
    }
    throw error
  }
  return parsePreset(name, path, raw)
}

/**
 * 读取一份预设的原始文本，供编辑器使用；内置模式没有文件时返回内置原文。
 * @param home - harness home。
 * @param name - 预设名。
 * @returns 文件原文。
 */
export async function readPresetFile(home: string, name: string): Promise<string> {
  assertName(name)
  try {
    return await readFile(join(home, 'presets', `${name}.md`), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const builtin = builtinContent(name)
    if (builtin === undefined) throw error
    return builtin
  }
}

/**
 * 校验一段模式文本并返回解析结果；不落盘、不读目录。
 *
 * 编辑器与 `modes validate` 用它在保存前拿到字段级错误；`path` 为空串。
 * @param name - 模式名；非法名字直接抛错。
 * @param content - 完整文件内容（front matter + 正文）。
 * @returns 解析后的模式。
 */
export function parsePresetText(name: string, content: string): Preset {
  assertName(name)
  return parsePreset(name, '', content)
}

/**
 * 写入或覆盖一份预设。
 * @param home - harness home。
 * @param name - 预设名。
 * @param content - 完整文件内容（含可选 front matter）。
 * @returns 解析后的预设。
 */
export async function writePreset(home: string, name: string, content: string): Promise<Preset> {
  assertName(name)
  const path = join(home, 'presets', `${name}.md`)
  const preset = parsePreset(name, path, content)
  await mkdir(join(home, 'presets'), { recursive: true })
  await writeFile(path, content, 'utf8')
  return preset
}

/**
 * 删除一份预设。
 * @param home - harness home。
 * @param name - 预设名。
 * @returns 是否删除了文件。
 */
export async function deletePreset(home: string, name: string): Promise<boolean> {
  assertName(name)
  try {
    await rm(join(home, 'presets', `${name}.md`))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}