/**
 * TUI 状态机：键与 harness 事件都压成 {@link TuiAction}，{@link reduce} 只把
 * 旧状态换成新状态；副作用（发送、取消、退出、审批应答）以 {@link TuiEffect}
 * 交回调用方。这样界面行为可以脱离终端与 harness 单测。
 *
 * 渲染在 `render.ts`，终端 I/O 在 `terminal.ts`，组装与生命周期在 `main.ts`。
 *
 * @module @new-harness/tui/app
 */

/** 终端能识别出的按键名；`char` 表示一个可打印字符，正文放在 `text`。 */
export type KeyName =
  | 'char'
  | 'enter'
  | 'backspace'
  | 'escape'
  | 'tab'
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'pageup'
  | 'pagedown'
  | 'ctrl-c'
  | 'ctrl-d'

/** 一次按键；只有 `char` 带输入正文。 */
export interface KeyPress {
  /** 归一化后的键名。 */
  readonly name: KeyName
  /** `char` 的正文（单个码点）。 */
  readonly text?: string
}

/** 正等待用户应答的审批请求。 */
export interface ApprovalPrompt {
  /** 请求 id；应答时带回，避免迟到的应答作用到下一次请求。 */
  readonly id: string
  /** 要执行的命令原文。 */
  readonly command: string
  /** 执行目录。 */
  readonly cwd: string
}

/** `assistant/message` 里请求的一次工具调用。 */
export interface ToolCallInfo {
  /** 调用 id；`tool/result` 按它配对。 */
  readonly callId: string
  /** 工具名。 */
  readonly name: string
  /** 模型给出的原始参数 JSON 文本。 */
  readonly arguments: string
}

/** 一条租约结束事实的文本投影；字段照着 host 记录抄，不在这里下判断。 */
export interface CapabilityLeaseEndLine {
  /** 结束方式：kept / cancelled / expired / detached。 */
  readonly outcome: string
  /** 结束时间（毫秒）。 */
  readonly at: number
  /** 谁让它结束的：user / agent / host。 */
  readonly actor: string
  /** 结束原因，host 写的原文。 */
  readonly reason: string
}

/** 一条激活记录在 TUI 里的投影。 */
export interface CapabilityActivationLine {
  /** 激活 id；keep/cancel 的显式请求要用它。 */
  readonly id: string
  /** 能力包 id。 */
  readonly capabilityId: string
  /** 能力标题；能力目录里没有这个 id 时省略。 */
  readonly title?: string
  /** 状态：正在生效，或仍活着的 preview 租约。 */
  readonly status: 'active' | 'preview'
  /** 生效范围。 */
  readonly scope: string
  /** 范围目标。 */
  readonly target: string
  /** preview 的绝对到期时刻（毫秒）；active 记录没有。 */
  readonly expiresAt?: number
  /** 租约结束事实；active 记录带 keep 的归属。 */
  readonly leaseEnd?: CapabilityLeaseEndLine
}

/** 一条结算结果在 TUI 里的投影。 */
export interface CapabilitySettlementLine extends CapabilityLeaseEndLine {
  /** 激活 id。 */
  readonly activationId: string
  /** 能力包 id。 */
  readonly capabilityId: string
  /** 能力标题；找不到时省略。 */
  readonly title?: string
}

/** 能力目录在 TUI 里的一行。 */
export interface CapabilityCatalogLine {
  /** 能力包 id；`/cap preview` 的参数。 */
  readonly id: string
  /** 能力标题，来自 manifest。 */
  readonly title: string
  /** 能力描述，来自 manifest。 */
  readonly description: string
  /** 声明过的动作 id 与标题。 */
  readonly actions: readonly { readonly id: string; readonly title: string }[]
}

/**
 * 一帧要显示的能力事实快照。
 *
 * 它由 `main.ts` 每次向 host 查询后整体替换，壳只读不写：状态、到期、结算都是
 * host 的答案，TUI 不缓存权威状态，也不自己计时。
 */
export interface CapabilityView {
  /** host 时间（毫秒）；租约到期显示按它对齐。 */
  readonly serverTime: number
  /** host 的默认 preview 租期（毫秒）。 */
  readonly leaseMs: number
  /** 当前接入 host 的壳。 */
  readonly attached: readonly string[]
  /** 能力目录。 */
  readonly catalog: readonly CapabilityCatalogLine[]
  /** 正在生效的激活。 */
  readonly active: readonly CapabilityActivationLine[]
  /** 仍活着的 preview 租约。 */
  readonly previews: readonly CapabilityActivationLine[]
  /** 全部结算结果。 */
  readonly settlements: readonly CapabilitySettlementLine[]
}

/** 一条能力命令输出；成功路径是 info，host 拒绝或请求形状错误是 error。 */
export interface CapabilityNote {
  /** 输出正文。 */
  readonly text: string
  /** 输出分类。 */
  readonly severity: 'info' | 'error'
}

/** 输入行里的一条能力命令；解析在 {@link parseCapabilityInput}。 */
export type CapabilityCommand =
  | {
    /** 列出能力目录与当前激活/租约/结算。 */
    readonly kind: 'list'
  }
  | {
    /** 在会话范围发起一条 preview 租约。 */
    readonly kind: 'preview'
    /** 能力包 id。 */
    readonly capabilityId: string
  }
  | {
    /** 显式保留一条 live preview。 */
    readonly kind: 'keep'
    /** 激活 id；省略时用当前会话里唯一的一条 preview。 */
    readonly activationId?: string
  }
  | {
    /** 取消一条 live preview。 */
    readonly kind: 'cancel'
    /** 激活 id；省略时用当前会话里唯一的一条 preview。 */
    readonly activationId?: string
  }
  | {
    /** 列出结算结果（含到期结束）。 */
    readonly kind: 'settled'
  }
  | {
    /** 打印命令用法。 */
    readonly kind: 'help'
  }

/** {@link parseCapabilityInput} 的结果：要么是一条命令，要么是形状错误。 */
export type CapabilityInput =
  | {
    /** 解析出的命令。 */
    readonly kind: 'command'
    /** 命令。 */
    readonly command: CapabilityCommand
  }
  | {
    /** 请求形状不对。 */
    readonly kind: 'invalid'
    /** 给人读的说明。 */
    readonly message: string
  }

/** 能力命令的用法正文；错误提示与 `/cap help` 共用。 */
export const CAPABILITY_USAGE: readonly string[] = Object.freeze([
  '/cap                 list catalog, active activations, live previews and settlements',
  '/cap preview <id>    start a preview lease for this conversation',
  '/cap keep [id]       keep the live preview of this conversation',
  '/cap cancel [id]     cancel the live preview of this conversation',
  '/cap settled         list settled leases (expired / cancelled / detached / kept)',
])

/** 对话区的一条；工具卡按 `callId` 更新同一条。 */
export type Entry =
  | {
    /** 用户输入。 */
    readonly kind: 'user'
    /** 稳定序号，渲染与测试用来避免重复。 */
    readonly id: number
    /** 正文。 */
    readonly text: string
  }
  | {
    /** assistant 的流式或最终正文。 */
    readonly kind: 'assistant'
    /** 稳定序号。 */
    readonly id: number
    /** 已收到的正文。 */
    readonly text: string
    /** 流还没结束时，在每个增量后为 true。 */
    readonly streaming: boolean
  }
  | {
    /** 一张工具卡。 */
    readonly kind: 'tool'
    /** 稳定序号。 */
    readonly id: number
    /** 调用 id，`tool/result` 靠它找到这张卡。 */
    readonly callId: string
    /** 工具名。 */
    readonly name: string
    /** 参数 JSON 文本。 */
    readonly arguments: string
    /** 执行状态：运行中 / 成功 / 失败。 */
    readonly status: 'running' | 'ok' | 'error'
    /** 工具返回的正文；运行中时省略。 */
    readonly result?: string
  }
  | {
    /** 一轮或一次调用失败。 */
    readonly kind: 'error'
    /** 稳定序号。 */
    readonly id: number
    /** 错误正文。 */
    readonly text: string
  }
  | {
    /** 组装诊断、取消提示一类的非对话文本。 */
    readonly kind: 'notice'
    /** 稳定序号。 */
    readonly id: number
    /** 正文。 */
    readonly text: string
  }
  | {
    /** 一条能力命令的输出。 */
    readonly kind: 'capability'
    /** 稳定序号。 */
    readonly id: number
    /** 正文。 */
    readonly text: string
    /** 成功路径是 info，拒绝/失败是 error。 */
    readonly severity: 'info' | 'error'
  }

/** 一帧需要展示的全部状态；`main.ts` 从 harness 与会话信息建出初始值。 */
export interface TuiState {
  /** 当前会话 id。 */
  readonly sessionId: string
  /** harness home；只在状态里保留，不展示。 */
  readonly home: string
  /** 工具工作目录。 */
  readonly cwd: string
  /** 生效的 provider 名。 */
  readonly provider: string
  /** 生效的模型名。 */
  readonly model: string
  /** 会话的 Agent 模式 id；harness 没给出时省略（不显示假占位）。 */
  readonly mode?: string
  /** 当前（或最近一轮）已开始的 step 数；还没收到 `step/start` 时是 0。 */
  readonly step: number
  /** 对话区条目，按发生顺序。 */
  readonly entries: readonly Entry[]
  /** 尚未发送的输入。 */
  readonly input: string
  /** 是否有一轮在跑（含等待审批）。 */
  readonly busy: boolean
  /** 正在等待应答的审批；没有时省略。 */
  readonly approval?: ApprovalPrompt
  /** 最近一次从 host 读到的能力事实；没有接 host 时省略。 */
  readonly capability?: CapabilityView
  /** 有一条能力命令还没等到 host 回答。 */
  readonly capabilityBusy: boolean
  /** 对话区是否贴底跟随新内容。 */
  readonly follow: boolean
  /** 用户上滚的行数；`follow` 为 true 时忽略。 */
  readonly scroll: number
  /** 终端列数。 */
  readonly cols: number
  /** 终端行数。 */
  readonly rows: number
  /** 下一条 entry 的序号。 */
  readonly nextId: number
  /** 已请求退出。 */
  readonly exiting: boolean
}

/** 建初始状态要的会话信息与终端尺寸。 */
export interface TuiIdentity {
  /** 当前会话 id。 */
  readonly sessionId: string
  /** harness home。 */
  readonly home: string
  /** 工具工作目录。 */
  readonly cwd: string
  /** 生效的 provider。 */
  readonly provider: string
  /** 生效的模型。 */
  readonly model: string
  /** 会话的 Agent 模式 id；缺省时不显示模式段。 */
  readonly mode?: string
  /** 终端列数。 */
  readonly cols: number
  /** 终端行数。 */
  readonly rows: number
}

/** 一次 PgUp/PgDn 滚动的行数。 */
export const PAGE_LINES = 10

/** 状态机接受的动作：按键、harness 事件、终端尺寸变化。 */
export type TuiAction =
  | {
    /** 一次按键。 */
    readonly type: 'key'
    /** 归一化后的按键。 */
    readonly key: KeyPress
  }
  | {
    /** 模型流式吐出的一段正文。 */
    readonly type: 'delta'
    /** 增量文本。 */
    readonly text: string
  }
  | {
    /** 一条 assistant/message 落盘。 */
    readonly type: 'message'
    /** 完整正文；流式过时用它校正。 */
    readonly text: string
    /** 这条消息请求的工具调用。 */
    readonly toolCalls?: readonly ToolCallInfo[]
  }
  | {
    /** 一次工具调用开始。 */
    readonly type: 'tool-start'
    /** 调用 id。 */
    readonly callId: string
    /** 工具名。 */
    readonly name: string
    /** 参数 JSON 文本。 */
    readonly arguments: string
  }
  | {
    /** 一次工具调用结束。 */
    readonly type: 'tool-result'
    /** 调用 id。 */
    readonly callId: string
    /** 返回给模型的正文。 */
    readonly content: string
    /** 是否失败结果。 */
    readonly isError: boolean
  }
  | {
    /** 一个 step 开始（record 的 `step/start`）。 */
    readonly type: 'step-start'
    /** 事件声明的 1-based 步号；缺省或非法时在上一值上加一。 */
    readonly index?: number
  }
  | {
    /** 审批回调要求用户应答。 */
    readonly type: 'approval-request'
    /** 要展示并等待应答的请求。 */
    readonly request: ApprovalPrompt
  }
  | {
    /** 审批已有结果（应答或取消）。 */
    readonly type: 'approval-resolved'
    /** 请求 id。 */
    readonly id: string
    /** 是否放行。 */
    readonly allow: boolean
  }
  | {
    /** 终端尺寸变化。 */
    readonly type: 'resize'
    /** 新列数。 */
    readonly cols: number
    /** 新行数。 */
    readonly rows: number
  }
  | {
    /** 一轮/一次调用失败。 */
    readonly type: 'error'
    /** 错误正文。 */
    readonly message: string
  }
  | {
    /** 一轮结束（正常或取消）。 */
    readonly type: 'done'
  }
  | {
    /** 组装诊断一类的提示。 */
    readonly type: 'notice'
    /** 提示正文。 */
    readonly text: string
  }
  | {
    /** host 回答了一次能力查询/写入；整体替换能力快照。 */
    readonly type: 'capability-view'
    /** 新的能力事实快照。 */
    readonly view: CapabilityView
    /** 这次查询/写入要追加的输出行。 */
    readonly notes?: readonly CapabilityNote[]
  }
  | {
    /** 能力命令失败，没有新快照可换。 */
    readonly type: 'capability-error'
    /** 失败说明。 */
    readonly message: string
  }

/** 状态机要求调用方执行的一次副作用。 */
export type TuiEffect =
  | {
    /** 发送一条用户消息。 */
    readonly type: 'send'
    /** 要发送的正文。 */
    readonly text: string
  }
  | {
    /** 取消当前这一轮。 */
    readonly type: 'cancel'
  }
  | {
    /** 退出界面。 */
    readonly type: 'exit'
  }
  | {
    /** 应答一次审批。 */
    readonly type: 'approval'
    /** 对应的请求 id。 */
    readonly id: string
    /** 是否放行。 */
    readonly allow: boolean
  }
  | {
    /** 向 capability host 发一条文本命令。 */
    readonly type: 'capability'
    /** 已解析的命令。 */
    readonly command: CapabilityCommand
  }

/** {@link reduce} 的结果：新状态与需要执行的副作用。 */
export interface ReduceResult {
  /** 迁移后的状态；没有变化时是同一个对象。 */
  readonly state: TuiState
  /** 需要调用方执行的副作用；纯迁移时省略。 */
  readonly effect?: TuiEffect
}

/**
 * 建初始状态：空对话、空输入、贴底跟随。
 * @param identity - 会话信息与终端尺寸。
 * @returns 初始状态。
 */
export function initialState(identity: TuiIdentity): TuiState {
  return {
    sessionId: identity.sessionId,
    home: identity.home,
    cwd: identity.cwd,
    provider: identity.provider,
    model: identity.model,
    ...(identity.mode === undefined ? {} : { mode: identity.mode }),
    step: 0,
    entries: [],
    input: '',
    busy: false,
    capabilityBusy: false,
    follow: true,
    scroll: 0,
    cols: identity.cols,
    rows: identity.rows,
    nextId: 1,
    exiting: false,
  }
}

/**
 * 追加一条 entry 并把序号加一。
 * @param state - 当前状态。
 * @param build - 用分配到的序号造 entry。
 * @returns 新状态。
 */
function push(state: TuiState, build: (id: number) => Entry): TuiState {
  const id = state.nextId
  return { ...state, entries: [...state.entries, build(id)], nextId: id + 1 }
}

/**
 * 追加一条 notice；notice 不改变 busy 与跟随状态。
 * @param state - 当前状态。
 * @param text - 提示正文。
 * @returns 新状态。
 */
function withNotice(state: TuiState, text: string): TuiState {
  return push(state, (id) => ({ kind: 'notice', id, text }))
}

/**
 * 追加一条能力命令输出；能力输出与对话分开，不改变 busy。
 * @param state - 当前状态。
 * @param text - 输出正文。
 * @param severity - 成功路径还是失败路径。
 * @returns 新状态。
 */
function withCapabilityNote(state: TuiState, text: string, severity: 'info' | 'error'): TuiState {
  return push(state, (id) => ({ kind: 'capability', id, text, severity }))
}

/**
 * 把毫秒时间点压成 `HH:MM`。
 *
 * 只显示绝对时间，不显示倒计时：TUI 没有按秒重绘，倒计时会冻成一个假事实。
 * @param ms - 毫秒时间戳。
 * @returns 本地时钟的 `HH:MM`。
 */
export function clockText(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * 一条激活在能力行里的标签：能力 id，加上目录给出的标题。
 * @param row - 至少带 capabilityId 的投影；标题可缺。
 * @returns 例如 `harness.notes (笔记)`。
 */
export function capabilityLabel(row: { readonly capabilityId: string; readonly title?: string }): string {
  return row.title === undefined ? row.capabilityId : `${row.capabilityId} (${row.title})`
}

/**
 * preview 的到期片段；host 记录没有给到期时刻时整段省略，不编造时间。
 * @param row - 带可选 expiresAt 的投影。
 * @returns 例如 ` expires 15:04`，或空串。
 */
export function capabilityExpiry(row: { readonly expiresAt?: number }): string {
  return row.expiresAt === undefined ? '' : ` expires ${clockText(row.expiresAt)}`
}

/**
 * 把输入行解析成能力命令。
 *
 * 只在文本等于 `/cap` 或以 `/cap ` 开头时接管；其余文本原样交回对话。命令形状
 * 不合法时返回说明，不猜用户的意图。
 * @param text - 已 trim 的输入行正文。
 * @returns 命令、形状错误，或 undefined（不是能力命令）。
 */
export function parseCapabilityInput(text: string): CapabilityInput | undefined {
  if (text !== '/cap' && !text.startsWith('/cap ')) return undefined
  const parts = text.split(/\s+/).filter((part) => part !== '')
  const [, verb, argument, ...extra] = parts
  if (verb === undefined) return { kind: 'command', command: { kind: 'list' } }
  if (extra.length > 0) {
    return { kind: 'invalid', message: `too many arguments for /cap ${verb}; try /cap help` }
  }
  if (verb === 'list') return { kind: 'command', command: { kind: 'list' } }
  if (verb === 'help') return { kind: 'command', command: { kind: 'help' } }
  if (verb === 'settled') return { kind: 'command', command: { kind: 'settled' } }
  if (verb === 'preview') {
    if (argument === undefined) {
      return { kind: 'invalid', message: '/cap preview needs a capability id; try /cap list' }
    }
    return { kind: 'command', command: { kind: 'preview', capabilityId: argument } }
  }
  if (verb === 'keep') {
    return {
      kind: 'command',
      command: argument === undefined ? { kind: 'keep' } : { kind: 'keep', activationId: argument },
    }
  }
  if (verb === 'cancel') {
    return {
      kind: 'command',
      command: argument === undefined ? { kind: 'cancel' } : { kind: 'cancel', activationId: argument },
    }
  }
  return { kind: 'invalid', message: `unknown command "/cap ${verb}"; try /cap help` }
}

/**
 * 把最后一条仍在流式的 assistant 标记为结束。
 * @param state - 当前状态。
 * @returns 已结束时的状态；最后一条不是流式 assistant 时原样返回。
 */
function closeStreaming(state: TuiState): TuiState {
  const last = state.entries[state.entries.length - 1]
  if (last === undefined || last.kind !== 'assistant' || !last.streaming) return state
  return {
    ...state,
    entries: [...state.entries.slice(0, -1), { ...last, streaming: false }],
  }
}

/**
 * 清掉上一轮的步数进度（步号归零）。
 *
 * 发送新消息时用：进度描述的是“当前这一轮跑到第几步”，留着上一轮的最终计数
 * 会让新一轮在 `step/start` 到达前显示过期步号。已结束的一轮显示最终计数由
 * `done` 保证——只有新输入才清。
 * @param state - 当前状态。
 * @returns `step` 为 0 的新状态。
 */
function withoutStepProgress(state: TuiState): TuiState {
  return { ...state, step: 0 }
}

/**
 * 按 `callId` 更新一张工具卡；找不到时补一张。
 * @param state - 当前状态。
 * @param callId - 调用 id。
 * @param patch - 要覆盖的字段。
 * @param fallback - 找不到时用来造卡的名字。
 * @returns 新状态。
 */
function patchTool(
  state: TuiState,
  callId: string,
  patch: { readonly status: 'running' | 'ok' | 'error'; readonly result?: string },
  fallback: { readonly name: string; readonly arguments: string } | undefined,
): TuiState {
  const index = state.entries.findIndex((entry) => entry.kind === 'tool' && entry.callId === callId)
  if (index < 0) {
    if (fallback === undefined) return state
    return push(state, (id) => ({
      kind: 'tool',
      id,
      callId,
      name: fallback.name,
      arguments: fallback.arguments,
      status: patch.status,
      ...(patch.result === undefined ? {} : { result: patch.result }),
    }))
  }
  const entry = state.entries[index]
  if (entry === undefined || entry.kind !== 'tool') return state
  const next: Entry = {
    ...entry,
    status: patch.status,
    ...(patch.result === undefined ? {} : { result: patch.result }),
  }
  const entries = [...state.entries]
  entries[index] = next
  return { ...state, entries }
}

/**
 * 处理一次按键。
 * @param state - 当前状态。
 * @param key - 归一化后的按键。
 * @returns 迁移结果。
 */
function reduceKey(state: TuiState, key: KeyPress): ReduceResult {
  if (state.exiting) return { state }

  // 审批优先：此时只接受 y / n / Enter（拒绝）/ Ctrl-C（拒绝并取消）。
  const approval = state.approval
  if (approval !== undefined) {
    if (key.name === 'char' && (key.text === 'y' || key.text === 'Y')) {
      return { state: { ...state, approval: undefined }, effect: { type: 'approval', id: approval.id, allow: true } }
    }
    if (key.name === 'char' && (key.text === 'n' || key.text === 'N')) {
      return { state: { ...state, approval: undefined }, effect: { type: 'approval', id: approval.id, allow: false } }
    }
    if (key.name === 'enter') {
      return { state: { ...state, approval: undefined }, effect: { type: 'approval', id: approval.id, allow: false } }
    }
    if (key.name === 'ctrl-c') {
      return {
        state: withNotice({ ...state, approval: undefined }, '[approval denied]'),
        effect: { type: 'cancel' },
      }
    }
    return { state }
  }

  switch (key.name) {
    case 'char': {
      const text = key.text ?? ''
      if (text === '') return { state }
      // 无输入、空闲时 `q` 退出；否则 `q` 和其它字符一样进入输入行。
      if (text === 'q' && state.input === '' && !state.busy) {
        return { state: { ...state, exiting: true }, effect: { type: 'exit' } }
      }
      return { state: { ...state, input: state.input + text } }
    }
    case 'enter': {
      if (state.busy) {
        if (state.input.trim() === '') return { state }
        return { state: withNotice(state, 'a turn is still running; wait for it or press Ctrl-C') }
      }
      const text = state.input.trim()
      if (text === '') return { state }
      // `/cap` 是壳的文本命令：它直接问 host，不变成给模型看的用户消息。
      const parsed = parseCapabilityInput(text)
      if (parsed !== undefined) {
        if (state.capabilityBusy) {
          return { state: withNotice(state, 'a capability request is still running; wait for it') }
        }
        if (parsed.kind === 'invalid') {
          return { state: withCapabilityNote({ ...state, input: '' }, parsed.message, 'error') }
        }
        return {
          state: { ...state, input: '', capabilityBusy: true },
          effect: { type: 'capability', command: parsed.command },
        }
      }
      const next = push({ ...withoutStepProgress(state), input: '', busy: true }, (id) => ({ kind: 'user', id, text }))
      return { state: next, effect: { type: 'send', text } }
    }
    case 'backspace': {
      if (state.input === '') return { state }
      return { state: { ...state, input: [...state.input].slice(0, -1).join('') } }
    }
    case 'escape': {
      if (state.input === '') return { state }
      return { state: { ...state, input: '' } }
    }
    case 'pageup': {
      return { state: { ...state, follow: false, scroll: state.scroll + PAGE_LINES } }
    }
    case 'pagedown': {
      return scrollDown(state, PAGE_LINES)
    }
    case 'up': {
      return { state: { ...state, follow: false, scroll: state.scroll + 1 } }
    }
    case 'down': {
      return scrollDown(state, 1)
    }
    case 'ctrl-c': {
      if (state.busy) {
        return { state: withNotice(state, '[cancelled]'), effect: { type: 'cancel' } }
      }
      return { state: { ...state, exiting: true }, effect: { type: 'exit' } }
    }
    case 'ctrl-d': {
      if (state.busy || state.input !== '') return { state }
      return { state: { ...state, exiting: true }, effect: { type: 'exit' } }
    }
    default:
      return { state }
  }
}

/**
 * 向下滚动，滚到底时恢复贴底跟随。
 * @param state - 当前状态。
 * @param lines - 本次滚动的行数。
 * @returns 迁移结果。
 */
function scrollDown(state: TuiState, lines: number): ReduceResult {
  const scroll = Math.max(0, state.scroll - lines)
  return { state: { ...state, scroll, follow: scroll === 0 } }
}

/**
 * 把一个动作应用到状态上；纯函数，不碰终端与 harness。
 * @param state - 当前状态。
 * @param action - 要处理的动作。
 * @returns 新状态与可选的副作用。
 */
export function reduce(state: TuiState, action: TuiAction): ReduceResult {
  if (state.exiting && action.type !== 'resize') return { state }

  switch (action.type) {
    case 'key':
      return reduceKey(state, action.key)
    case 'delta': {
      if (action.text === '') return { state }
      const last = state.entries[state.entries.length - 1]
      if (last !== undefined && last.kind === 'assistant' && last.streaming) {
        const entries = [...state.entries.slice(0, -1), { ...last, text: last.text + action.text }]
        return { state: { ...state, entries, busy: true } }
      }
      return {
        state: push({ ...state, busy: true }, (id) => ({ kind: 'assistant', id, text: action.text, streaming: true })),
      }
    }
    case 'message': {
      const toolCalls = action.toolCalls ?? []
      if (action.text === '' && toolCalls.length === 0) return { state }
      let entries = [...state.entries]
      let nextId = state.nextId
      const last = entries[entries.length - 1]
      if (last !== undefined && last.kind === 'assistant' && last.streaming) {
        // 落盘正文是权威版本；流式拼出来的可能少了首尾空白。
        entries[entries.length - 1] = {
          ...last,
          text: action.text === '' ? last.text : action.text,
          streaming: false,
        }
      } else if (action.text !== '') {
        entries.push({ kind: 'assistant', id: nextId, text: action.text, streaming: false })
        nextId += 1
      }
      for (const call of toolCalls) {
        if (entries.some((entry) => entry.kind === 'tool' && entry.callId === call.callId)) continue
        entries.push({
          kind: 'tool',
          id: nextId,
          callId: call.callId,
          name: call.name,
          arguments: call.arguments,
          status: 'running',
        })
        nextId += 1
      }
      return { state: { ...state, entries, nextId, busy: true } }
    }
    case 'tool-start': {
      return {
        state: patchTool(
          state,
          action.callId,
          { status: 'running' },
          { name: action.name, arguments: action.arguments },
        ),
      }
    }
    case 'tool-result': {
      return {
        state: patchTool(
          state,
          action.callId,
          { status: action.isError ? 'error' : 'ok', result: action.content },
          undefined,
        ),
      }
    }
    case 'step-start': {
      // 步号用事件声明的值；只有坏日志才会缺，缺了就数已收到的 step/start。
      const step = action.index !== undefined && Number.isInteger(action.index) && action.index > 0
        ? action.index
        : state.step + 1
      return { state: { ...state, step } }
    }
    case 'approval-request': {
      return { state: { ...state, approval: action.request, busy: true } }
    }
    case 'approval-resolved': {
      if (state.approval === undefined || state.approval.id !== action.id) return { state }
      return { state: { ...state, approval: undefined } }
    }
    case 'resize': {
      if (state.cols === action.cols && state.rows === action.rows) return { state }
      return { state: { ...state, cols: action.cols, rows: action.rows } }
    }
    case 'error': {
      return { state: withNotice(closeStreaming(state), `[error] ${action.message}`) }
    }
    case 'done': {
      return { state: closeStreaming({ ...state, busy: false, approval: undefined }) }
    }
    case 'notice': {
      return { state: withNotice(state, action.text) }
    }
    case 'capability-view': {
      let next = state
      for (const note of action.notes ?? []) {
        next = withCapabilityNote(next, note.text, note.severity)
      }
      return { state: { ...next, capability: action.view, capabilityBusy: false } }
    }
    case 'capability-error': {
      return {
        state: withCapabilityNote({ ...state, capabilityBusy: false }, action.message, 'error'),
      }
    }
  }
}

/**
 * 把动作列表依次应用，并收集每一步返回的副作用；测试与调用方都能用它回放一串事件。
 * @param state - 起始状态。
 * @param actions - 要依次应用的动作。
 * @returns 最终状态与按顺序收集到的全部副作用。
 */
export function reduceAll(state: TuiState, actions: readonly TuiAction[]): { readonly state: TuiState; readonly effects: readonly TuiEffect[] } {
  const effects: TuiEffect[] = []
  let current = state
  for (const action of actions) {
    const result = reduce(current, action)
    current = result.state
    if (result.effect !== undefined) effects.push(result.effect)
  }
  return { state: current, effects }
}
