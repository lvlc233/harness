import type { ChatItem, ChatToolItem, SessionStatus } from '@new-harness/client-ui-core/types'
import { openablePathOf } from '../conversation/tools'

/** 文件类 claim 使用的表面 id；与内容表面注册表里的 `files` 一致。 */
export const FILES_SURFACE_ID = 'files'

/** 子代理类 claim 使用的表面 id；与内容表面注册表里的 `subagents` 一致。 */
export const SUBAGENTS_SURFACE_ID = 'subagents'

/** 运行结束后，每个由运行打开的面板继续保留的时长。 */
export const RUN_CLOSE_DELAY_MS = 2_000

/**
 * 一次工具调用对某个表面的 claim。
 *
 * `key` 是同一 id 下的复用键：同 id 同 key 表示同一件事又出现了，直接复用；
 * 同 id 不同 key 表示面板该换内容（更新参数并提到最后）。
 */
export interface SurfaceClaim {
  readonly id: string
  readonly params: Readonly<Record<string, unknown>>
  readonly key: string
}

/** 一条投影规则：从一次工具调用得出表面 claim；不认识的调用返回 undefined。 */
export interface SurfaceRule {
  claimOf(item: ChatToolItem): SurfaceClaim | undefined
}

/**
 * 文件类规则：工具结果指着一个可以打开的文件。
 *
 * 判定复用工具卡的 `openablePathOf`：`read_file`、`write_file` 与编辑类工具带
 * 路径参数，`list_dir`/`find_files`/`search_text` 不算。
 * @param item - 对话里的工具卡。
 * @returns 文件面 claim；不是文件类调用时 undefined。
 */
function fileClaimOf(item: ChatToolItem): SurfaceClaim | undefined {
  const path = openablePathOf(item)
  if (path === undefined) return undefined
  return { id: FILES_SURFACE_ID, params: { path }, key: path }
}

/**
 * 子代理类规则：工具卡的种类是子代理，或工具名是 delegate/team/subagent_*。
 * @param item - 对话里的工具卡。
 * @returns 子代理面 claim；不是子代理类调用时 undefined。
 */
function subagentClaimOf(item: ChatToolItem): SurfaceClaim | undefined {
  const label = item.tool.label.toLowerCase()
  if (item.tool.kind !== 'subagent' && !/^(delegate|team|subagent_)/.test(label)) return undefined
  return { id: SUBAGENTS_SURFACE_ID, params: {}, key: SUBAGENTS_SURFACE_ID }
}

/**
 * 内置投影规则表。新增一类“工具调用 → 表面”的对应关系只需要在这里加一项，
 * 投影引擎与表面栈都不认识具体工具名。
 */
export const SURFACE_RULES: readonly SurfaceRule[] = [
  { claimOf: fileClaimOf },
  { claimOf: subagentClaimOf },
]

/** 当前打开的面板：只保留投影判断需要的最小形状。 */
export interface OpenSurface {
  readonly id: string
  readonly params: Readonly<Record<string, unknown>>
}

/** 一个面板的投影结算：来源、钉住与收起计划。 */
export interface PanelProjection {
  /** 最近一次 claim 的复用键；手动打开的面板没有 claim，记空串。 */
  readonly key: string
  /** 面板由谁打开：运行触发，还是用户自己打开。 */
  readonly origin: 'run' | 'manual'
  /** 是否被钉住；钉住的面板运行结束后不自动收起。 */
  readonly pinned: boolean
  /** 计划自动收起的时间；不需要收起时不存在。 */
  readonly closeAt?: number
}

/** 运行投影的状态：按面板 id 结算的投影事实。 */
export interface ProjectionState {
  /** 正在跟随的会话。 */
  readonly sessionId?: string
  /** 正在跟随的运行。 */
  readonly runId?: string
  /** 已经扫描到的消息条数；之前的消息属于历史，不触发投影。 */
  readonly seen: number
  /** 运行结束的时间；取消钉住时按它重排收起。 */
  readonly endedAt?: number
  /** 各面板的投影结算，按面板 id 索引。 */
  readonly panels: Readonly<Record<string, PanelProjection>>
}

/** 一次会话快照：run 事件归约出来的消息、状态与当前 dock 里的面板。 */
export interface ProjectionInput {
  readonly sessionId: string
  /** 当前 run id；草稿/没有运行记录的会话没有。 */
  readonly runId?: string
  readonly status: SessionStatus
  /** 会话消息（run 事件序列归约后的 items）。 */
  readonly messages: readonly ChatItem[]
  /** 当前 dock 里打开的面板；投影据此识别用户手动打开与关掉的面板。 */
  readonly panels: readonly OpenSurface[]
  readonly now: number
}

/** 投影动作：打开面板、更新面板参数并提到最后、或收起面板。 */
export type ProjectionAction =
  | { readonly kind: 'open'; readonly id: string; readonly params: Readonly<Record<string, unknown>> }
  | { readonly kind: 'update'; readonly id: string; readonly params: Readonly<Record<string, unknown>> }
  | { readonly kind: 'close'; readonly id: string }

/** 投影结果：下一份状态与要执行的界面动作。 */
export interface ProjectionResult {
  readonly state: ProjectionState
  readonly actions: readonly ProjectionAction[]
}

/** 投影的初始状态：没有跟随任何会话，dock 为空。 */
export const INITIAL_PROJECTION: ProjectionState = { seen: 0, panels: {} }

/** 复制面板表并去掉一个 id；对象键序就是 dock 顺序。 */
function withoutPanel(
  panels: Readonly<Record<string, PanelProjection>>,
  id: string,
): Record<string, PanelProjection> {
  const next: Record<string, PanelProjection> = {}
  for (const [key, value] of Object.entries(panels)) {
    if (key !== id) next[key] = value
  }
  return next
}

/** 把面板放到最后；同一 id 再次打开时提到 dock 末尾。 */
function movedToEnd(
  panels: Readonly<Record<string, PanelProjection>>,
  id: string,
  panel: PanelProjection,
): Record<string, PanelProjection> {
  const next = withoutPanel(panels, id)
  next[id] = panel
  return next
}

/**
 * 从消息区间里收集规则产出的 claim。
 *
 * 同一 id 在区间内出现多次时只留最后一次：投影只关心这一轮最终指向哪个目标，
 * 中途的路径不逐个打开。返回顺序按每个 id 首次出现的消息顺序。
 * @param messages - 会话消息。
 * @param from - 起始下标（含）。
 * @returns 本次要结算的 claim。
 */
function claimsOf(messages: readonly ChatItem[], from: number): SurfaceClaim[] {
  const claims = new Map<string, SurfaceClaim>()
  for (let index = from; index < messages.length; index += 1) {
    const item = messages[index]
    if (item.kind !== 'tool') continue
    for (const rule of SURFACE_RULES) {
      const claim = rule.claimOf(item)
      if (claim !== undefined) claims.set(claim.id, claim)
    }
  }
  return [...claims.values()]
}

/** 清掉面板的收起计划。 */
function clearCloseAt(panels: Readonly<Record<string, PanelProjection>>): Record<string, PanelProjection> {
  let next: Record<string, PanelProjection> = {}
  for (const [id, panel] of Object.entries(panels)) {
    next[id] = panel.closeAt === undefined ? panel : { ...panel, closeAt: undefined }
  }
  return next
}

/**
 * 把一次会话快照投影成一组面板动作。
 *
 * 引擎不认识任何具体工具：它只按规则表把新到达的工具调用翻译成 claim，再按
 * 面板 id 各自结算。运行中出现 claim 就打开对应面板，同 id 换 key 就更新参数并
 * 提到最后；运行结束后每个由运行打开的面板各自 2 秒后收起，钉住的与用户手动
 * 打开的面板不受影响。函数只读输入、返回新状态与动作，计时与渲染由调用方执行。
 * @param state - 上一轮投影状态。
 * @param input - 会话快照与当前 dock 里的面板。
 * @returns 下一份状态与要执行的动作。
 */
export function projectPanels(state: ProjectionState, input: ProjectionInput): ProjectionResult {
  const actions: ProjectionAction[] = []
  const openIds = new Set(input.panels.map((panel) => panel.id))
  // 这一轮已经发出 close 的 id：它们还在退场动画里，但不能再被登记成手动面板。
  const dismissed = new Set<string>()
  let next = state

  // 换会话：只收由运行打开的面板；用户自己打开的面板留下。
  if (next.sessionId !== input.sessionId) {
    let kept: Record<string, PanelProjection> = {}
    for (const [id, panel] of Object.entries(next.panels)) {
      if (panel.origin === 'manual') {
        kept[id] = panel
        continue
      }
      if (!openIds.has(id)) continue
      dismissed.add(id)
      actions.push({ kind: 'close', id })
    }
    next = { sessionId: input.sessionId, seen: input.messages.length, panels: kept }
  }

  // 与当前 dock 对账：用户关掉的面板从投影里消失，投影没见过的是用户手动打开的。
  let panels = next.panels
  for (const id of Object.keys(panels)) {
    if (!openIds.has(id)) panels = withoutPanel(panels, id)
  }
  for (const surface of input.panels) {
    if (dismissed.has(surface.id)) continue
    if (panels[surface.id] !== undefined) continue
    panels = { ...panels, [surface.id]: { key: '', origin: 'manual', pinned: false } }
  }
  next = { ...next, panels }

  // 没有运行记录：不投影，也不再排收起；用户打开的面板原样保留。
  if (input.runId === undefined) {
    return {
      state: {
        ...next,
        runId: undefined,
        seen: input.messages.length,
        endedAt: undefined,
        panels: clearCloseAt(next.panels),
      },
      actions,
    }
  }

  // 新的一轮：只看这一刻之后的消息，上一轮留下的收起计划作废。
  if (next.runId !== input.runId) {
    next = {
      ...next,
      runId: input.runId,
      seen: input.messages.length,
      endedAt: undefined,
      panels: clearCloseAt(next.panels),
    }
    // 上一轮留下的收起计划作废：下面的结算与收尾都按这份新表算。
    panels = next.panels
  }

  const running = input.status === 'running' || input.status === 'waiting'
  if (running) {
    const from = Math.min(next.seen, input.messages.length)
    let settled = next.panels
    for (const claim of claimsOf(input.messages, from)) {
      const current = settled[claim.id]
      // 用户自己打开的面板不被接管：运行既不换它的参数，也不替它收起。
      if (current !== undefined && current.origin === 'manual') continue
      // 同 id 同 key：同一件事又出现了，面板原样复用，不重开也不提到最后。
      if (current !== undefined && current.key === claim.key) continue
      settled = movedToEnd(settled, claim.id, {
        key: claim.key,
        origin: 'run',
        pinned: current?.pinned ?? false,
        closeAt: undefined,
      })
      actions.push({ kind: current === undefined ? 'open' : 'update', id: claim.id, params: claim.params })
    }
    return { state: { ...next, seen: input.messages.length, panels: settled }, actions }
  }

  // 运行结束：每个由运行打开、未钉住的面板各自排一次收起；到点的各自收。
  let endedAt = next.endedAt
  if (endedAt === undefined) {
    endedAt = input.now
    for (const [id, panel] of Object.entries(next.panels)) {
      if (panel.origin !== 'run' || panel.pinned || panel.closeAt !== undefined) continue
      panels = { ...panels, [id]: { ...panel, closeAt: input.now + RUN_CLOSE_DELAY_MS } }
    }
  }
  for (const [id, panel] of Object.entries(panels)) {
    if (panel.closeAt === undefined || input.now < panel.closeAt) continue
    panels = withoutPanel(panels, id)
    actions.push({ kind: 'close', id })
  }
  return { state: { ...next, endedAt, panels }, actions }
}

/**
 * 切换一个面板的钉住状态。
 *
 * 钉住时撤销该面板待执行的收起计划；取消钉住时，若运行已经结束就按结束时间
 * 重新排一次收起（已过期时下一次投影立即收起）。投影没登记过的面板是用户手动
 * 打开的，钉住只记钉住状态，不改来源。
 * @param state - 当前投影状态。
 * @param id - 面板 id。
 * @param pinned - 目标钉住状态。
 * @param now - 当前时间。
 * @returns 下一份状态。
 */
export function setPinned(state: ProjectionState, id: string, pinned: boolean, now: number): ProjectionState {
  const panel = state.panels[id]
  if (panel === undefined) {
    if (!pinned) return state
    return { ...state, panels: { ...state.panels, [id]: { key: '', origin: 'manual', pinned: true } } }
  }
  if (pinned) {
    return { ...state, panels: { ...state.panels, [id]: { ...panel, pinned: true, closeAt: undefined } } }
  }
  const closeAt = panel.origin === 'run' && state.endedAt !== undefined
    ? Math.max(now, state.endedAt + RUN_CLOSE_DELAY_MS)
    : undefined
  return { ...state, panels: { ...state.panels, [id]: { ...panel, pinned: false, closeAt } } }
}
