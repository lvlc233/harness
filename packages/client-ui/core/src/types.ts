export interface Preferences {
  restoreSession: boolean
  confirmPlan: boolean
  inAppNotifications: boolean
  showUsage: boolean
  askOutsideWrite: boolean
  askNetwork: boolean
}

export type ThemeMode = 'dark' | 'light'
export type AccentName = 'ember' | 'moss' | 'tide'
export type Density = 'compact' | 'comfortable'
export type ViewId = 'chat' | 'files' | 'tasks' | 'insights' | 'extensions'
export type InspectorTab = 'activity' | 'files' | 'changes' | 'context'
export type SettingsTab =
  | 'general'
  | 'appearance'
  | 'models'
  | 'permissions'
  | 'mcp'
  | 'skills'
  | 'hooks'
  | 'shortcuts'
  | 'data'
export type PermissionMode = 'ask' | 'auto' | 'full'
export type Effort = 'low' | 'medium' | 'high'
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
export type ToolStatus = 'running' | 'done' | 'error' | 'waiting' | 'stopped'

export interface Project {
  id: string
  name: string
  path: string
  branch: string
  color: string
  description: string
  addedAt: number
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

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'always'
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
  createdAt: number
  updatedAt: number
  pinned: boolean
  status: SessionStatus
  messages: ChatItem[]
  plan?: Plan
  changes: FileChange[]
  model: string
  effort: Effort
  permission: PermissionMode
  tokens: { input: number; output: number }
  contextUsed: number
  contextWindow: number
  checkpoint?: string
  lastEvent?: string
  runStartedAt?: number
  unread?: boolean
  autoApproved?: string[]
  /** Latest Harness run bound to this session; absent for a draft session. */
  runId?: string
  /** Run ids from the session's first run to runId; events live in each run. */
  runChain?: string[]
  /** Soft-deleted on the service; only present when archived sessions are loaded. */
  archived?: boolean
}

export interface ServiceState {
  status: 'connecting' | 'connected' | 'offline'
  model: string
  error?: string
  /** The service accepts live permission updates during an active run. */
  permissionUpdates?: boolean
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

export interface UsageDay {
  day: string
  input: number
  output: number
  cache: number
  sessions: number
}

export interface ModelInfo {
  id: string
  name: string
  provider: string
  context: number
  priceIn: number
  priceOut: number
  enabled: boolean
  isDefault?: boolean
  latency?: string
  note?: string
}

export interface McpServer {
  id: string
  name: string
  transport: 'stdio' | 'http' | 'sse'
  status: 'connected' | 'error' | 'disabled' | 'connecting'
  tools: string[]
  resources: number
  prompts: number
  version: string
  description: string
  lastError?: string
  command?: string
}

export interface Skill {
  id: string
  name: string
  description: string
  command: string
  enabled: boolean
  source: string
  updatedAt: string
  category: string
  uses: number
}

export interface Hook {
  id: string
  name: string
  event: string
  action: string
  enabled: boolean
  lastRun?: string
  description: string
}

export interface Automation {
  id: string
  name: string
  schedule: string
  description: string
  enabled: boolean
  lastRun: string
  nextRun: string
  runs: number
  tone: 'info' | 'success' | 'warning' | 'danger'
}

export interface Job {
  id: string
  title: string
  kind: 'background' | 'subagent' | 'automation'
  status: 'running' | 'done' | 'failed' | 'queued'
  agent: string
  startedAt: number
  durationSec: number
  tokens: number
  progress: number
  detail: string
  sessionId?: string
  startedLabel: string
}

export interface SubAgentRun {
  id: string
  name: string
  role: string
  model: string
  status: 'running' | 'done' | 'failed' | 'queued'
  progress: number
  tokens: number
  task: string
  startedAt: number
  step: string
  parentId?: string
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
