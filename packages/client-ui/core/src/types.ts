export interface Preferences {
  restoreSession: boolean
  confirmPlan: boolean
  inAppNotifications: boolean
  showUsage: boolean
  askOutsideWrite: boolean
  askNetwork: boolean
}

export type Appearance = 'dark' | 'light'
export type AccentName = 'ember' | 'moss' | 'tide'
export type Density = 'compact' | 'comfortable'
export type SettingsTab =
  | 'general'
  | 'appearance'
  | 'models'
  | 'modes'
  | 'budget'
  | 'permissions'
  | 'shortcuts'
  | 'data'
export type ApprovalPolicy = 'ask' | 'auto' | 'full'
/**
 * 会话级推理档位。
 *
 * 值是端点声明的档位 id（`low` / `medium` / `high` / `max`，或端点自定义的），
 * 不是一个写死的枚举：Anthropic 会声明四档，网关也可能只声明一档。客户端不猜
 * 哪些值是合法的，只负责把用户选的那一档原样带回去。
 */
export type Effort = string
export type SessionStatus = 'idle' | 'running' | 'waiting' | 'error'
export type ToolKind =
  | 'read'
  | 'grep'
  | 'glob'
  | 'edit'
  | 'write'
  | 'bash'
  | 'web'
  | 'subagent'
  | 'mcp'
  | 'todo'
  | 'think'
  | 'artifact'
  | 'plan'
export type ToolStatus = 'running' | 'done' | 'error' | 'waiting' | 'stopped'

/**
 * 工作台里的一个工作区投影。
 *
 * 只包含 UI 渲染需要的信息：`id`/`name`/`path` 来自宿主 `/api/status` 的 cwd，
 * `color` 是本地配色。仓库分支、描述这类宿主没有提供的字段一律省略，不编默认值。
 */
export interface Project {
  id: string
  name: string
  path: string
  /** 宿主没有报告分支时为 undefined；界面不得显示猜出来的分支名。 */
  branch?: string
  color: string
  /** 工作区说明；宿主没有提供时为 undefined。 */
  description?: string
  /** 本项目在本地工作台里第一次出现的时间；不是服务端字段。 */
  addedAt?: number
}

/** 一张已上传图片的引用；与后端 attachment seam 的 `ImageAttachmentRef` 同形。 */
export interface ImageAttachmentRef {
  /** 稳定标识；当前实现里等于 sha256，可当作内容地址。 */
  id: string
  /** 图片 MIME 类型。 */
  mediaType: string
  /** 解码后的字节数。 */
  size: number
  /** 字节的 sha256 十六进制摘要。 */
  sha256: string
  /** 可选的展示名。 */
  name?: string
  /** 像素宽；后端写入时解析出来才有。 */
  width?: number
  /** 像素高；与 `width` 同来源。 */
  height?: number
}

/** 一份已上传文件的引用；与后端 attachment seam 的 `FileAttachmentRef` 同形。 */
export interface FileAttachmentRef {
  /** 稳定标识；当前实现里等于 sha256，可当作内容地址。 */
  id: string
  /** 文件 MIME 类型，形如 `type/subtype`。 */
  mediaType: string
  /** 解码后的字节数。 */
  size: number
  /** 字节的 sha256 十六进制摘要。 */
  sha256: string
  /** 展示名；文件 chip 与下载文件名用它。 */
  name: string
}

export interface Attachment {
  id: string
  name: string
  kind: 'file' | 'image' | 'folder'
  size?: string
  path?: string
  /** 已上传图片的引用；有它才能发图片块并取缩略图。 */
  ref?: ImageAttachmentRef
  /** 已上传文件的引用；有它才能发文件块并下载。 */
  fileRef?: FileAttachmentRef
}

export interface Mention {
  id: string
  label: string
  path: string
  kind: 'file' | 'folder' | 'mcp' | 'skill'
}

export interface Source {
  title: string
  url: string
  domain: string
}

export interface DiffLine {
  type: 'ctx' | 'add' | 'del' | 'hunk' | 'meta'
  text: string
  oldNo?: number
  newNo?: number
}

export interface ToolRun {
  id: string
  kind: ToolKind
  label: string
  target?: string
  status: ToolStatus
  startedAt: number
  endedAt?: number
  input?: string
  output?: string
  diff?: DiffLine[]
  sources?: Source[]
  agentName?: string
  progress?: number
  meta?: string
  detail?: string
  /** 工具返回的图片附件；工具结果带图片引用时才有，工具卡据此渲染缩略图。 */
  attachments?: Attachment[]
}

export interface PlanStep {
  id: string
  text: string
  status: 'pending' | 'active' | 'done'
}

export interface Plan {
  id: string
  title: string
  stopped?: boolean
  steps: PlanStep[]
}

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'always' | 'cancelled'
export interface Approval {
  id: string
  title: string
  toolKind: ToolKind
  reason: string
  detail?: string
  command?: string
  risk: 'low' | 'medium' | 'high'
  status: ApprovalStatus
  resolvedAt?: number
}

export interface AskOption {
  label: string
  description?: string
}
export interface AskQuestion {
  id: string
  question: string
  hint?: string
  options: AskOption[]
  multi?: boolean
  status: 'pending' | 'answered'
  answer?: string[]
  /** Service request field id; answers are posted back keyed by it. */
  fieldId?: string
}

export interface ChatUserItem {
  kind: 'user'
  id: string
  ts: number
  text: string
  attachments?: Attachment[]
  mentions?: Mention[]
}
export interface ChatAssistantItem {
  kind: 'assistant'
  id: string
  ts: number
  text: string
  streaming?: boolean
  model?: string
  citations?: Source[]
  /** 模型回复里带回的图片；实时与历史回放都还原成同一附件形状。 */
  attachments?: Attachment[]
}
export interface ChatReasoningItem {
  kind: 'reasoning'
  id: string
  ts: number
  text: string
  durationSec?: number
  streaming?: boolean
  stopped?: boolean
  collapsed?: boolean
}
export interface ChatToolItem {
  kind: 'tool'
  id: string
  ts: number
  tool: ToolRun
}
export interface ChatPlanItem {
  kind: 'plan'
  id: string
  ts: number
  plan: Plan
}
export interface ChatApprovalItem {
  kind: 'approval'
  id: string
  ts: number
  approval: Approval
}
export interface ChatQuestionItem {
  kind: 'question'
  id: string
  ts: number
  question: AskQuestion
}
export interface ChatNoticeItem {
  kind: 'notice'
  id: string
  ts: number
  text: string
  tone: 'info' | 'success' | 'warning' | 'error'
}
export interface ChatArtifactItem {
  kind: 'artifact'
  id: string
  ts: number
  title: string
  subtitle: string
  path: string
  artifactKind: 'page' | 'component' | 'report'
  meta: string
}
/** 投影在屏幕上占空间的方式：内联、聚焦、环境。 */
export type PresentForm = 'inline' | 'focused' | 'ambient'
/** 一次 present 里的一块状态；与 record 的 `present/action` 块同形。 */
export interface PresentBlock {
  /** 状态 id，同时也是表面 id；壳按它取要画的东西。 */
  state: string
  /** 渲染参数。 */
  params: Record<string, unknown>
  /** 状态寿命：`task` 结束就走，`session` 会话在就在。 */
  lifetime: 'task' | 'session'
  /** 呈现这一刻状态有没有内容；空态块不跟随状态结束自动收。 */
  hadContent: boolean
  /** 环境形态的一行文本；只有 ambient 形态有。 */
  text?: string
}
/**
 * 一次 present 在对话里留下的记录：打开的什么、谁触发的、一句理由。
 *
 * 它是不可编辑的一行，不参与输入；`form` 决定块出现在哪里（对话里 / 整屏 /
 * 边上），块本身不在这里，也不占模型可见历史。
 */
export interface ChatPresentItem {
  kind: 'present'
  id: string
  ts: number
  present: {
    /** 谁触发的：用户说要看，还是 agent 自己判断值得看。 */
    by: 'user' | 'agent'
    /** 一句理由。 */
    reason: string
    /** 形态。 */
    form: PresentForm
    /** 一组状态。 */
    blocks: PresentBlock[]
  }
}
/** 一次动作在对话里留下的执行记录：哪个动作、成功还是失败、结果。 */
export interface ChatActionItem {
  kind: 'action'
  id: string
  ts: number
  action: {
    /** 动作 id。 */
    action: string
    /** 动作标题；协议失败时可能没有。 */
    title: string
    /** 模型给出的参数；协议失败时没有。 */
    args?: Record<string, unknown>
    /** 执行结果：成功或失败。 */
    status: 'done' | 'failed'
    /** 成功时的回执正文。 */
    receipt?: string
    /** 成功时的动作结果。 */
    result?: unknown
    /** 失败原因。 */
    error?: string
  }
}
export type ChatItem =
  | ChatUserItem
  | ChatAssistantItem
  | ChatReasoningItem
  | ChatToolItem
  | ChatPlanItem
  | ChatApprovalItem
  | ChatQuestionItem
  | ChatNoticeItem
  | ChatArtifactItem
  | ChatPresentItem
  | ChatActionItem

export interface FileChange {
  path: string
  status: 'M' | 'A' | 'D'
  additions: number
  deletions: number
  diff: DiffLine[]
}

export interface Session {
  id: string
  projectId: string
  title: string
  /** 创建时间；宿主没有报告时省略，不拿更新时间冒充。 */
  createdAt?: number
  updatedAt: number
  pinned: boolean
  status: SessionStatus
  messages: ChatItem[]
  plan?: Plan
  changes: FileChange[]
  model: string
  /** 会话在用的端点；宿主没报告时省略（模型名相同也不能跨端点混用）。 */
  provider?: string
  /** 会话显式选择的推理档位；没选过时省略，不拿某一档冒充选择。 */
  effort?: Effort
  approvalPolicy: ApprovalPolicy
  /**
   * 会话是否处于计划状态。
   *
   * 来自会话头（`/api/sessions` 的 `plan`）；切换经 `POST /api/session/plan`，
   * 从下一次模型请求生效。草稿会话用 store 的 `draftPlan`。
   */
  planning?: boolean
  tokens: { input: number; output: number }
  contextUsed: number
  contextWindow?: number
  checkpoint?: string
  lastEvent?: string
  runStartedAt?: number
  unread?: boolean
  autoApproved?: string[]
  /** 会话创建时使用的模式 id；服务端没报告时省略。 */
  mode?: string
  /**
   * 打开这一行会话失败的原因（切会话或读历史的服务端原文）。
   *
   * 只在打开失败时存在；打开成功即清除。这一行不会因此被选中，主区停在原来
   * 的会话上，所以 `status: 'error'` 配合它只表示“这一行打不开”，不是运行失败。
   */
  loadError?: string
  /** Latest Harness run bound to this session; absent for a draft session. */
  runId?: string
  /** Run ids from the session's first run to runId; events live in each run. */
  runChain?: string[]
  /** Soft-deleted on the service; only present when archived sessions are loaded. */
  archived?: boolean
}

/**
 * 模式能力类型：抽象契约，不是模型或工具实例。
 *
 * 顺序就是设置页能力行的展示顺序。
 */
export const MODE_CAPABILITY_IDS = [
  'model',
  'tools',
  'approval',
  'sandbox',
  'memory',
  'skills',
  'mcp',
  'attachments',
] as const

/** 模式能力类型 id。 */
export type ModeCapabilityId = (typeof MODE_CAPABILITY_IDS)[number]

/** 一项能力需求；键存在表示模式声明该能力，`required` 表示运行时必须提供。 */
export interface ModeCapabilityRequirement {
  required: boolean
}

/** 模式声明的能力需求表；没列出的能力视为不需要。 */
export type ModeCapabilities = Partial<Record<ModeCapabilityId, ModeCapabilityRequirement>>

/** 只组合单次推理与工具循环的组织方式判别值。 */
export type SimpleModeOrganizationKind = 'single' | 'tool-loop'

/** 顺序组织里的一个阶段。 */
export interface ModeSequencePhase {
  /** 阶段 id；同一模式内唯一。 */
  id: string
  /** 阶段自己的组织方式。 */
  organization: { kind: SimpleModeOrganizationKind }
}

/** 模式的组织方式：能力推进的语义，不含实现。 */
export type ModeOrganization =
  | { kind: SimpleModeOrganizationKind }
  | { kind: 'sequence'; phases: readonly ModeSequencePhase[] }

/** 模式默认策略；策略不是组织方式。 */
export interface ModePolicies {
  /** 新会话默认是否进入计划。 */
  planning?: boolean
}

/** 模式文件的本体：能力组织契约，不含文件来源信息。 */
export interface ModeContract {
  /** 模式 id，也是 `<home>/modes/<id>.md` 的文件名。 */
  id: string
  /** 一句话说明。 */
  description?: string
  /** 追加到系统提示词的正文。 */
  prompt?: string
  /** 声明的能力需求；没列出的能力视为不需要。 */
  capabilities: ModeCapabilities
  /** 能力按什么方式组织。 */
  organization: ModeOrganization
  /** 默认策略。 */
  policies?: ModePolicies
}

/** `GET /api/modes` 里的一条模式摘要；列表行带 id、说明、是否内置与能否路由。 */
export interface ModeSummary {
  /** 模式 id。 */
  id: string
  /** 一句话说明。 */
  description?: string
  /** 是否仓库内置；内置模式只读。 */
  builtin: boolean
  /**
   * 当前宿主能力下这个模式能否被路由到；列表接口一定带它，其它来源的摘要
   * （例如设置面板刚保存的模式）不知道时不写，界面不拿缺省值顶替。
   *
   * 宿主按 harness 的运行时能力算：挂不上工具面时，需要工具的模式这里是 false。
   */
  routable?: boolean
}

/** `GET /api/modes/:id` 的模式详情，多出文件原文。 */
export interface ModeDetail extends ModeContract {
  /** 是否仓库内置；同名文件覆盖内置时为 false。 */
  builtin: boolean
  /** 服务端返回的文件原文；校验与另存都以它为准。 */
  content: string
}

/** 一条字段级校验问题；`field` 是点分字段路径。 */
export interface ModeIssue {
  /** 字段路径，例如 `organization.phases[0]`；服务端只给整段错误时为空串。 */
  field: string
  /** 人类可读说明。 */
  message: string
}

/** `POST /api/modes/validate` 的校验结论；服务端为权威。 */
export interface ModeValidation {
  /** 是否通过。 */
  ok: boolean
  /** 服务不可达/超时，结论未知；不是“校验未通过”。 */
  unavailable?: boolean
  /** 通过时服务端解析出的模式；失败时省略。 */
  mode?: ModeContract
  /** 字段级问题；失败时至少一条。 */
  issues: readonly ModeIssue[]
}

export interface ServiceState {
  status: 'connecting' | 'connected' | 'offline'
  model: string
  error?: string
}

export interface FileNode {
  id: string
  name: string
  path: string
  type: 'file' | 'dir'
  children?: FileNode[]
  content?: string
  language?: string
  modified?: boolean
  added?: boolean
  deleted?: boolean
}

export interface ModelInfo {
  id: string
  name: string
  provider: string
  context?: number
  priceIn?: number
  priceOut?: number
  enabled: boolean
  isDefault?: boolean
  latency?: string
  note?: string
}

/** 后台任务的状态；`unknown` 表示日志里只有 job/start、没有 job/end。 */
export type JobStatus = 'running' | 'stopping' | 'completed' | 'killed' | 'failed' | 'unknown'

/** 任务页里的一行后台任务（`/api/jobs` 的投影）。 */
export interface Job {
  /** 稳定任务 id。 */
  id: string
  /** 任务类型，例如 shell。 */
  kind: string
  /** 一行可读标签。 */
  label: string
  /** 状态。 */
  status: JobStatus
  /** 退出码；没有进程或历史缺失时省略。 */
  exitCode?: number | null
  /** 启动时间（epoch 毫秒）。 */
  startedAt: number
  /** 结算时间（epoch 毫秒）。 */
  endedAt?: number
  /** 结算说明。 */
  detail?: string
  /** 拥有任务的会话 id；无主任务省略。 */
  owner?: string
  /** 是否仍由宿主进程跟踪（有输出环、可停止）。 */
  live: boolean
  /** 累计输出字节数。 */
  outputBytes?: number
  /** 有界环里保留的输出字节数。 */
  retainedBytes?: number
}

/** `GET /api/jobs/:id/output` 的投影。 */
export interface JobOutput {
  id: string
  status: JobStatus
  live: boolean
  output: string
  from: number
  nextOffset: number
  lostBytes: number
  outputBytes: number
  unavailable?: boolean
  reason?: string
}

export interface ActivityEvent {
  id: string
  ts: number
  kind: 'run' | 'tool' | 'approval' | 'plan' | 'subagent' | 'system' | 'error'
  label: string
  detail?: string
  durationMs?: number
  status: 'done' | 'running' | 'waiting' | 'error'
}

export interface Notification {
  id: string
  title: string
  detail: string
  ts: number
  read: boolean
  tone: 'info' | 'success' | 'warning' | 'error'
  sessionId?: string
}

export interface Toast {
  id: string
  text: string
  tone: 'info' | 'success' | 'warning' | 'error'
}

export interface TerminalLine {
  id: string
  kind: 'input' | 'output' | 'error' | 'success' | 'meta'
  text: string
}

export interface ContextSegment {
  id: string
  label: string
  tokens: number
  color: string
  description: string
}
