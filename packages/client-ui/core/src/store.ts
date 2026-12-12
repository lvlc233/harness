import { create } from 'zustand'
import type {
  AccentName,
  ActivityEvent,
  Attachment,
  ChatItem,
  Density,
  Effort,
  Job,
  JobOutput,
  Mention,
  ModelInfo,
  ModeSummary,
  Notification,
  ApprovalPolicy,
  Project,
  Session,
  SettingsTab,
  Appearance,
  Toast,
  FileNode,
  Preferences,
  ServiceState,
} from './types'
import { downloadText, uid } from './format'
import { draftSelectionOf, modelEndpointsOf, pickerModelOf } from './model-picker'
import {
  bindHarnessWorkspace,
  cancelRun,
  createHarnessSession,
  deleteHarnessSession,
  forkRun,
  killHarnessJob,
  listHarnessJobs,
  listHarnessModels,
  listHarnessSessions,
  listHarnessWorkspaces,
  listModes,
  queueHarnessMessage,
  readHarnessDirectory,
  readHarnessJobOutput,
  readHarnessServiceStatus,
  readHarnessSession,
  readHarnessSessionHeader,
  readRun,
  resolveRunApproval,
  respondToHarnessRequest,
  retryRun as requestRetryRun,
  selectHarnessModel,
  setHarnessPlanning,
  startRun,
  steerHarnessMessage,
  streamRunUpdates,
  updateHarnessSession,
  type ModelCatalog,
  type SessionSummary,
  type Workspace,
} from './harness-runtime'
import {
  activityFromItems,
  displayModelName,
  lastEventOf,
  sessionFromChain,
  sessionStatusOf,
} from './harness-session'
import type { RunView } from './harness-session'

const STORAGE_KEY = 'harness.workspace.v1'

interface Persisted {
  version: number
  theme: Appearance
  accent: AccentName
  density: Density
  motion: boolean
  activeSessionId: string
  preferences: Preferences
}

interface UIState {
  theme: Appearance
  accent: AccentName
  density: Density
  motion: boolean
  preferences: Preferences
  activeProjectId: string
  activeSessionId: string
  sidebarOpen: boolean
  terminalOpen: boolean
  paletteOpen: boolean
  settingsOpen: boolean
  settingsTab: SettingsTab
  notificationsOpen: boolean
  toasts: Toast[]
  projects: Project[]
  sessions: Session[]
  /** 至少完成过一次会话列表拉取（成功或失败）；失败原因看 `sessionsError`。 */
  sessionsLoaded: boolean
  /** 最近一次会话列表拉取失败的原因；成功后清空。 */
  sessionsError?: string
  models: ModelInfo[]
  /** 至少完成过一次模型目录拉取（成功或失败）；失败原因看 `modelsError`。 */
  modelsLoaded: boolean
  /** 最近一次模型目录读取失败的原因；成功后清空。 */
  modelsError?: string
  /**
   * 最近一次 `/api/models` 载荷，模型选择器按端点分组时用它。
   *
   * 它和 `models` 是同一次拉取的两个投影：`models` 是旧的扁平列表，选择器需要
   * 端点状态与模型能力。两者都只活在内存里，没有第二份持久化的事实。
   */
  modelCatalog?: ModelCatalog
  /** 模式列表（`GET /api/modes`）；新建会话与聊天页的模式选择器用它。 */
  modes: ModeSummary[]
  /** 至少完成过一次模式列表拉取（成功或失败）；失败原因看 `modesError`。 */
  modesLoaded: boolean
  /** 最近一次模式列表读取失败的原因；成功后清空。 */
  modesError?: string
  /**
   * 任务页的数据：后台任务的实时投影（当前会话自己的 + 无主任务）。
   *
   * 只来自 `/api/jobs`，不再有种子数据；`jobsError` 记录最近一次刷新失败，
   * `jobsLoaded` 区分“还没拉取”与“拉到了空列表”。
   */
  jobs: Job[]
  /** 最近一次任务刷新失败的原因；成功后清空。 */
  jobsError?: string
  /** 至少完成过一次任务列表拉取（成功或失败）；失败原因看 `jobsError`。 */
  jobsLoaded: boolean
  notifications: Notification[]
  activityBySession: Record<string, ActivityEvent[]>
  /**
   * 工作区文件树快照：从宿主 `/api/tree` 递归读取并截断，只读。
   *
   * 没有兜底数据：`filesLoaded` 区分“还没拉取”与“读到了空目录”，`filesError`
   * 记录最近一次读取失败的原因。完整目录仍由 FilesView 逐层读。
   */
  files: FileNode[]
  /** 至少完成过一次工作区目录拉取（成功或失败）；失败原因看 `filesError`。 */
  filesLoaded: boolean
  /** 文件树快照达到节点上限；palette 只覆盖了部分文件。 */
  filesTruncated: boolean
  /** 最近一次工作区目录读取失败的原因；成功后清空。 */
  filesError?: string
  openFiles: string[]
  activeFile: string | null
  fileProjectId: string | null
  fileQuery: string
  composerDraft: string
  composerAttachments: Attachment[]
  composerMentions: Mention[]
  /** Hero composer settings; a real session owns its own model/effort/approval policy. */
  draftModel: string
  /** 草稿选择的端点；模型名相同但端点不同的两个目标不能混。 */
  draftProvider: string
  /** 草稿的推理档位；没选过时省略（不拿某一档冒充选择）。 */
  draftEffort?: Effort
  draftApprovalPolicy: ApprovalPolicy
  /** 首条消息建会话时用的模式 id；空串表示服务端默认。 */
  draftMode: string
  /**
   * Hero 首屏的计划草稿：没有会话时 `/plan` 只能记住它，等首条消息建好
   * 会话后再写进会话头。
   */
  draftPlan: boolean
  service: ServiceState
  workspaces: Workspace[]

  connectHarness: () => Promise<void>
  setTheme: (theme: Appearance) => void
  setAccent: (accent: AccentName) => void
  setDensity: (density: Density) => void
  toggleMotion: () => void
  setPreference: <K extends keyof Preferences>(key: K, value: Preferences[K]) => void
  setActiveProject: (projectId: string) => void
  setActiveSession: (sessionId: string) => void
  setSidebarOpen: (open: boolean) => void
  toggleSidebar: () => void
  setTerminalOpen: (open: boolean) => void
  toggleTerminal: () => void
  setPaletteOpen: (open: boolean) => void
  setSettingsOpen: (open: boolean, tab?: SettingsTab) => void
  setSettingsTab: (tab: SettingsTab) => void
  setNotificationsOpen: (open: boolean) => void
  markAllRead: () => void
  markNotificationRead: (id: string) => void
  setComposerDraft: (value: string) => void
  addAttachment: (attachment: Attachment) => void
  removeAttachment: (id: string) => void
  addMention: (mention: Mention) => void
  removeMention: (id: string) => void
  createSession: (projectId?: string, mode?: string) => void
  deleteSession: (sessionId: string) => void
  renameSession: (sessionId: string, title: string) => void
  togglePin: (sessionId: string) => void
  forkSession: (sessionId: string, prompt: string) => void
  forkAtMessage: (sessionId: string, itemId: string, prompt: string) => void
  exportSession: (sessionId: string) => void
  sendMessage: (text?: string) => void
  retryRun: (sessionId?: string) => void
  stopRun: (sessionId?: string) => void
  respondApproval: (approvalId: string, decision: 'approved' | 'denied' | 'always') => Promise<void>
  answerQuestion: (questionId: string, answers: string[]) => void
  /** 拉取当前会话可见的后台任务（`/api/jobs`）。 */
  refreshJobs: () => Promise<void>
  /**
   * 重新读取当前工作区的文件树快照（`/api/tree`，递归有界、只读）。
   *
   * 供 palette 文件组、Composer @ 提及与 Inspector 工作区根目录使用；没有
   * 工作区或读取失败时只置空并记录 `filesError`，不回落任何种子文件。
   */
  refreshFiles: () => Promise<void>
  /** 停止一个运行中的任务；历史任务会被宿主拒绝。 */
  killJob: (id: string) => Promise<void>
  /** 读一个任务的保留输出（绝对偏移，不消耗模型游标）。 */
  readJobOutput: (id: string, offset?: number) => Promise<JobOutput>
  /**
   * 切换这一轮用的模型。
   *
   * 草稿态只记下选择，返回即完成；会话态要等宿主接受（`POST /api/session/model`），
   * 失败时回滚本地显示、报出原因并抛错——调用方据此决定要不要说"已切换"。
   */
  setModel: (provider: string, model: string) => Promise<void>
  /** 选推理档位；传 undefined 表示清除，回到端点默认。 */
  setEffort: (effort: Effort | undefined) => void
  /**
   * 重新读取模型目录（`GET /api/models`）。
   *
   * 目录是宿主侧的事实：刚存完端点、或端点自己恢复了，界面上的旧目录就是错的。
   * 失败时保留现有目录并把原因写进 `modelsError`，由界面显示与重试。
   */
  refreshModels: () => Promise<void>
  /** 选首条消息建会话时用的模式；空串表示服务端默认。 */
  setDraftMode: (mode: string) => void
  /**
   * 切换计划：有活跃会话时走 `POST /api/session/plan` 并同步会话头，没有会话
   * 时只记草稿。失败抛错，由调用方显示。
   */
  setPlanning: (active: boolean) => Promise<void>
  /** 重新读取模式列表（`GET /api/modes`）；失败时保留旧列表。 */
  refreshModes: () => Promise<void>
  openFile: (path: string) => void
  closeFile: (path: string) => void
  setActiveFile: (path: string) => void
  setFileQuery: (query: string) => void
  pushToast: (text: string, tone?: Toast['tone']) => void
  dismissToast: (id: string) => void
  clearLocalData: () => void
}

const notifiedRequests = new Set<string>()
/** 被用户停止的运行；最终 flush 与 finalize 后再收尾一次，防止快照把停止状态盖回去。 */
const stoppedRuns = new Set<string>()

// The hero state has no session yet; a second Enter while the first message is
// still creating one must not boot a second server session.
let creatingSession = false

function readSaved(): Partial<Persisted> | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Persisted
    if (!parsed || parsed.version !== 1) return null
    return parsed
  } catch {
    return null
  }
}

const saved = readSaved()

const defaultPreferences: Preferences = {
  restoreSession: true,
  confirmPlan: true,
  inAppNotifications: true,
  showUsage: true,
  askOutsideWrite: true,
  askNetwork: true,
}

const savedPreferences: Preferences = { ...defaultPreferences, ...(saved?.preferences ?? {}) }

const initialActiveSession =
  savedPreferences.restoreSession && saved?.activeSessionId ? saved.activeSessionId : ''
// 项目列表只来自宿主的 `/api/status`：刷新后由 connectHarness 重新拉取并选中
// 真实工作区，不把上一次浏览器的项目快照（历史上还混着种子项目）当初始状态。
const initialActiveProject = ''

function deriveTitle(text: string) {
  const cleaned = text
    .replace(/[#*`>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return '新任务'
  return cleaned.length > 24 ? `${cleaned.slice(0, 23).trimEnd()}…` : cleaned
}

function sessionToMarkdown(session: Session, project: Project | undefined): string {
  const lines: string[] = []
  lines.push(`# ${session.title}`)
  lines.push('')
  const created = session.createdAt === undefined ? '创建时间未知' : new Date(session.createdAt).toLocaleString('zh-CN')
  lines.push(`> ${project?.name ?? 'workspace'} · ${session.model}${session.mode === undefined ? '' : ` · 模式 ${session.mode}`} · ${created}`)
  lines.push('')
  for (const item of session.messages) {
    if (item.kind === 'user') {
      lines.push('## 你')
      lines.push('')
      lines.push(item.text)
    } else if (item.kind === 'assistant') {
      lines.push('## Harness')
      lines.push('')
      lines.push(item.text)
    } else if (item.kind === 'reasoning') {
      lines.push('## 思考')
      lines.push('')
      lines.push(item.text)
    } else if (item.kind === 'tool') {
      lines.push(`## 工具 · ${item.tool.label}`)
      lines.push('')
      if (item.tool.target) lines.push(`\`${item.tool.target}\``)
      if (item.tool.input) {
        lines.push('')
        lines.push('```')
        lines.push(item.tool.input)
        lines.push('```')
      }
      if (item.tool.output) {
        lines.push('')
        lines.push('```')
        lines.push(item.tool.output)
        lines.push('```')
      }
      if (item.tool.diff) {
        lines.push('')
        lines.push('```diff')
        for (const line of item.tool.diff) {
          const prefix = line.type === 'add' ? '+' : line.type === 'del' ? '-' : line.type === 'hunk' ? '@@ ' : ' '
          lines.push(`${prefix}${line.text}`)
        }
        lines.push('```')
      }
    } else if (item.kind === 'notice') {
      lines.push(`> ${item.text}`)
    } else if (item.kind === 'artifact') {
      lines.push(`## 产物 · ${item.title}`)
      lines.push('')
      lines.push(`\`${item.path}\` · ${item.meta}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

function normalizePath(path: string) {
  return path.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

export function findProjectWorkspace(project: Project, workspaces: Workspace[]) {
  return workspaces.find((entry) => entry.id === project.id) ??
    workspaces.find((entry) => normalizePath(entry.path) === normalizePath(project.path))
}

function mergeActivities(events: ActivityEvent[], extra: ActivityEvent[]) {
  return [...events, ...extra].sort((a, b) => a.ts - b.ts)
}

const projectPalette = ['#E8A46B', '#8FB2E8', '#9FC49A', '#B8A2E8', '#E0AF68']

/**
 * 把宿主报告的工作区投影成工作台里的项目。
 *
 * 只补 UI 自己的配色；分支、说明这类服务端没有提供的字段不编默认值，保持省略。
 * @param workspace - 宿主工作区。
 * @param projects - 已有项目（按 id/path 复用）。
 * @returns 项目。
 */
function projectForWorkspace(workspace: Workspace, projects: Project[]): Project {
  const normalized = normalizePath(workspace.path)
  return (
    projects.find((project) => project.id === workspace.id || normalizePath(project.path) === normalized) ?? {
      id: workspace.id,
      name: workspace.id,
      path: workspace.path,
      color: projectPalette[projects.length % projectPalette.length],
    }
  )
}

/**
 * store.files 的目录快照上限。
 *
 * 这棵树只服务快速导航（palette、@ 提及、Inspector 根目录），不是完整索引：
 * 深度 4 覆盖 `packages/<pkg>/src/*` 与常见 `apps/<app>/src/*`，超过上限先
 * 截断；完整目录仍由 FilesView 逐层读 `/api/tree`。数量上限同时限制请求数
 * 与内存（本仓库在跳过生成目录后约 1.2k 节点）。
 */
const FILE_TREE_MAX_NODES = 20_000

/** 不进入的目录：隐藏目录、依赖/构建产物与临时目录，避免把快照撑爆。 */
const FILE_TREE_SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', 'vendor', 'tmp'])

function skipFileTreeDirectory(name: string) {
  return name.startsWith('.') || FILE_TREE_SKIPPED_DIRS.has(name)
}

/**
 * 从宿主 `/api/tree` 读一棵有界、只读的文件树。
 *
 * 每个目录一次请求，按 `/api/tree` 的顺序深度优先；不跟随符号链接，避免读到
 * 工作区之外。返回单根节点（`path` 为空串），子节点顺序与宿主一致。
 * @param workspaceId - 宿主工作区 id。
 * @param signal - 取消信号。
 * @returns 真实目录树；空目录返回 `children: []`。
 */
async function readWorkspaceFileTree(workspaceId: string, signal: AbortSignal): Promise<{ nodes: FileNode[]; truncated: boolean }> {
  let count = 0
  let truncated = false
  const walk = async (dir: string): Promise<FileNode[]> => {
    const listing = await readHarnessDirectory(workspaceId, dir, signal)
    const children: FileNode[] = []
    for (const entry of listing.entries) {
      if (count >= FILE_TREE_MAX_NODES) {
        truncated = true
        break
      }
      count += 1
      const node: FileNode = {
        id: entry.path,
        name: entry.name,
        path: entry.path,
        type: entry.directory ? 'dir' : 'file',
      }
      if (entry.directory && !entry.link && !skipFileTreeDirectory(entry.name)) {
        node.children = await walk(entry.path)
      }
      children.push(node)
    }
    return children
  }
  const nodes: FileNode[] = [{ id: '', name: '工作区', path: '', type: 'dir', children: await walk('') }]
  return { nodes, truncated }
}

/** provider 目录里展开出来的模型；`name` 已经算好，重复 id 先到先得。 */
type ProviderModelEntry = { provider: string; name: string; contextWindow?: number }

/** 用 provider label 与 model label 拼展示名；label 缺省时退回模型 id 的格式化结果。 */
function providerModelName(providerLabel: string | undefined, modelLabel: string | undefined, id: string): string {
  const label = modelLabel?.trim()
  if (!label) return displayModelName(id)
  const provider = providerLabel?.trim()
  // 注册表的 model label 常常自带厂商名（例如 DeepSeek Chat），别再叠一次。
  if (!provider || label.toLowerCase().startsWith(provider.toLowerCase())) return label
  return `${provider} ${label}`
}

/**
 * 把 `/api/models` 展开成模型下拉的条目：default 与 primaryRoutes 保持原来的
 * 顺序和标记，providers 目录里的其余模型按 provider 顺序追加，按模型 id 去重。
 */
export function modelsFromCatalog(
  catalog: Pick<ModelCatalog, 'default' | 'primaryRoutes' | 'providers'>,
): ModelInfo[] {
  const fromProviders = new Map<string, ProviderModelEntry>()
  for (const provider of catalog.providers ?? []) {
    for (const model of provider.models ?? []) {
      if (!model?.id || fromProviders.has(model.id)) continue
      fromProviders.set(model.id, {
        provider: provider.id,
        name: providerModelName(provider.label, model.label, model.id),
        ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
      })
    }
  }

  const seen = new Set<string>()
  const models: ModelInfo[] = []
  const entries = [catalog.default, ...(catalog.primaryRoutes ?? [])]
  for (const entry of entries) {
    if (!entry?.model || seen.has(entry.model)) continue
    seen.add(entry.model)
    models.push({
      id: entry.model,
      name: displayModelName(entry.model),
      provider: entry.provider ?? '',
      enabled: true,
      isDefault: entry === catalog.default,
    })
  }
  for (const [id, entry] of fromProviders) {
    if (seen.has(id)) continue
    seen.add(id)
    models.push({
      id,
      name: entry.name,
      provider: entry.provider,
      ...(entry.contextWindow === undefined ? {} : { context: entry.contextWindow }),
      enabled: true,
    })
  }
  return models
}

/**
 * 把会话头里记录的推理档位原样带回界面。
 *
 * 不认识的 id 也照样保留：档位是端点声明的，客户端没有资格把 `max` 判成
 * “不认识所以丢掉”。空串才当没选。
 * @param value - 会话头里的 `reasoningEffort`。
 * @returns 档位 id；没有记录时 undefined。
 */
function effortOf(value: string | undefined): Effort | undefined {
  return value === undefined || value.trim() === '' ? undefined : value
}

/**
 * Composer 里的 `/plan` 命令。
 *
 * 与 CLI 的规则一致：`/plan` 进入，`/plan off` 退出，`/plan <message>` 进入并把
 * 剩余正文当普通消息发出去；命令本身永远不发给模型。
 */
export type PlanCommand =
  | { readonly kind: 'on' | 'off' }
  | { readonly kind: 'message'; readonly message: string }

/**
 * 解析输入框内容里的 `/plan` 前缀。
 * @param text - 输入框文本（已 trim）。
 * @returns 解析出的命令；不是 `/plan` 命令时为 undefined。
 */
export function planCommandOf(text: string): PlanCommand | undefined {
  const match = /^\/plan(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (match === null) return undefined
  const rest = (match[1] ?? '').trim()
  if (rest === '') return { kind: 'on' }
  if (rest === 'off') return { kind: 'off' }
  return { kind: 'message', message: rest }
}

export const useUIStore = create<UIState>()((set, get) => {
  const patchSession = (sessionId: string, patch: Partial<Session>) => {
    set((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === sessionId ? { ...session, ...patch, updatedAt: Date.now() } : session,
      ),
    }))
  }

  const pushNotification = (notification: Omit<Notification, 'id' | 'ts' | 'read'>) => {
    if (!get().preferences.inAppNotifications) return
    set((state) => ({
      notifications: [
        {
          ...notification,
          id: uid('n'),
          ts: Date.now(),
          read: false,
        },
        ...state.notifications,
      ].slice(0, 24),
    }))
  }

  const addActivity = (sessionId: string, event: ActivityEvent) => {
    set((state) => ({
      activityBySession: {
        ...state.activityBySession,
        [sessionId]: [...(state.activityBySession[sessionId] ?? []), event].slice(-80),
      },
    }))
  }

  const updateSession = (sessionId: string, updater: (session: Session) => Session) => {
    set((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === sessionId ? { ...updater(session), updatedAt: Date.now() } : session,
      ),
    }))
  }

  // Composer clears visible toasts right after a submit; queue the message so a
  // rejected send stays readable instead of being dismissed in the same tick.
  const notify = (text: string, tone: Toast['tone'] = 'info') => {
    setTimeout(() => get().pushToast(text, tone), 30)
  }

  /**
   * 应用一次计划切换：有会话时走后端 API，没有会话时只记草稿。
   *
   * `/plan` 命令本身不发给模型；这里只负责把状态写进会话头（下一次请求生效）
   * 并更新本地显示。失败时抛错，由调用方提示。
   * @param session - 当前活跃会话；Hero 首屏为 undefined。
   * @param active - 是否激活计划。
   */
  const applyPlanning = async (session: Session | undefined, active: boolean): Promise<void> => {
    if (session === undefined) {
      set({ draftPlan: active })
      notify(
        active ? '计划将在会话创建后开启' : '计划将在会话创建后保持关闭',
        'info',
      )
      return
    }
    const applied = await setHarnessPlanning(session.id, active)
    patchSession(session.id, { planning: applied })
    notify(applied ? '计划已开启：先计划，批准后执行' : '计划已关闭', 'info')
  }

  const setActivity = (sessionId: string, events: ActivityEvent[]) => {
    set((state) => ({ activityBySession: { ...state.activityBySession, [sessionId]: events.slice(-120) } }))
  }

  const chainIdsOf = (session: Session) =>
    session.runChain?.length ? session.runChain : session.runId ? [session.runId] : []

  const loadRunChain = async (
    session: Session,
  ): Promise<{ session: Session; activities: ActivityEvent[] } | null> => {
    const ids = chainIdsOf(session)
    if (ids.length === 0) return null
    try {
      const records: RunView[] = []
      for (const id of ids) records.push(await readRun(id))
      const chain = sessionFromChain(records)
      if (!chain) return null
      const next: Session = {
        ...session,
        title: session.title && session.title !== '新会话' ? session.title : chain.title,
        messages: chain.messages,
        status: chain.status,
        tokens: chain.tokens,
        contextUsed: chain.contextUsed,
        contextWindow: chain.contextWindow,
        createdAt: chain.createdAt,
        updatedAt: Math.max(session.updatedAt, chain.updatedAt),
        lastEvent: chain.lastEvent,
        approvalPolicy: chain.approvalPolicy,
        runChain: chain.runChain,
        runId: chain.latestRunId,
        runStartedAt: chain.status === 'running' ? (session.runStartedAt ?? Date.now()) : undefined,
      }
      return {
        session: next,
        activities: mergeActivities(activityFromItems(session.id, chain.messages), chain.activities),
      }
    } catch (error) {
      // 读不到运行链时不能把空对话当成“没有历史”：把服务端原因显示出来。
      notify(
        `会话历史读取失败：${error instanceof Error ? error.message : String(error)}`,
        'error',
      )
      return null
    }
  }

  const applyLoadedChain = (session: Session, activities: ActivityEvent[]) => {
    set((state) => ({
      sessions: state.sessions.map((entry) => (entry.id === session.id ? { ...session, id: entry.id } : entry)),
      activityBySession: { ...state.activityBySession, [session.id]: activities.slice(-120) },
    }))
  }

  /**
   * 把一条会话设为当前打开的会话（选中、切项目）。
   * @param session - 目标会话。
   */
  const activateSession = (session: Session) => {
    const projectChanged = get().activeProjectId !== session.projectId
    set((state) => ({
      activeSessionId: session.id,
      activeProjectId: session.projectId,
      paletteOpen: false,
      sessions: state.sessions.map((entry) =>
        entry.id === session.id ? { ...entry, unread: false } : entry,
      ),
    }))
    if (projectChanged) {
      set({ files: [], filesLoaded: false, filesTruncated: false, filesError: undefined })
      void get().refreshFiles()
    }
  }

  /**
   * 打开一个会话并读它的轮次历史。
   *
   * 这是读历史的唯一入口：首屏只拿 `/api/sessions` 的摘要，用户点开某条会话
   * （或刷新后恢复上次会话）时才按 id 读一次。切会话与读历史都钉在同一个 id
   * 上，读到的永远是这一条会话的轮次。
   *
   * 失败只落在这一行：写入 `loadError` 与 `status: 'error'`，不改当前会话、
   * 不把视图带到空页；用户还能再点一次（成功会清掉 `loadError`）。
   * @param session - 要打开的会话（store 里已存在的行）。
   * @param activate - 读成功后是否把视图切到这条会话。
   */
  const loadSessionHistory = async (session: Session, activate: boolean): Promise<void> => {
    try {
      const detail = await readHarnessSession(session.id)
      const row = get().sessions.find((entry) => entry.id === session.id) ?? session
      const base = { ...row }
      // 打开成功就清掉上一次的失败原因，标签不再是错误态。
      delete base.loadError
      const loaded = await loadRunChain({ ...base, runChain: detail.runIds })
      if (loaded !== null) applyLoadedChain(loaded.session, loaded.activities)
      if (!activate) return
      const current = get().sessions.find((entry) => entry.id === session.id)
      if (current !== undefined) activateSession(current)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // 宿主已经没有这个会话（常见于 home/release 重建后留下的本地旧行）：
      // 不要只把它标红，直接从列表移除，避免用户反复点开一个不存在的会话。
      if ((error as { status?: unknown }).status === 404) {
        removeSessionLocally(session.id)
        notify('这个会话已经不存在，已从列表移除', 'info')
        return
      }
      // 只标记这一行：不动 activeSessionId、不动视图，也不改 updatedAt 的排序。
      set((state) => ({
        sessions: state.sessions.map((entry) =>
          entry.id === session.id ? { ...entry, status: 'error', loadError: message } : entry,
        ),
      }))
      notify(`会话打开失败：${message}`, 'error')
    }
  }

  /**
   * 停止后的消息收尾：仍 running 的工具标 stopped，pending 审批标 cancelled，
   * 流式消息收口，并保证只有一条“运行已停止”说明。
   * @param items - 当前会话消息。
   * @param now - 收尾时间戳。
   * @returns 收尾后的消息；不改入参。
   */
  const stoppedItems = (items: readonly ChatItem[], now: number): ChatItem[] => {
    const settled = items.map((item): ChatItem => {
      if (item.kind === 'assistant' && item.streaming) return { ...item, streaming: false }
      if (item.kind === 'tool' && item.tool.status === 'running') {
        return { ...item, tool: { ...item.tool, status: 'stopped', meta: '已停止' } }
      }
      if (item.kind === 'approval' && item.approval.status === 'pending') {
        return { ...item, approval: { ...item.approval, status: 'cancelled', resolvedAt: now } }
      }
      if (item.kind === 'reasoning' && item.durationSec === undefined && item.stopped !== true) {
        return { ...item, stopped: true }
      }
      if (item.kind === 'plan') {
        return {
          ...item,
          plan: {
            ...item.plan,
            stopped: true,
            steps: item.plan.steps.map((step) =>
              step.status === 'active' ? { ...step, status: 'pending' as const } : step,
            ),
          },
        }
      }
      return item
    })
    if (settled.some((item) => item.kind === 'notice' && item.text === '运行已停止')) return settled
    return [
      ...settled,
      { kind: 'notice', id: uid('msg'), ts: now, text: '运行已停止', tone: 'warning' },
    ]
  }

  /**
   * 把一次运行在本地收成“已停止”。
   *
   * 只作用于仍是该 run 的会话，避免排队消息已经开始下一轮时被旧收尾覆盖。
   * @param sessionId - 会话 id。
   * @param runId - 被停止的运行 id。
   */
  const settleStoppedRun = (sessionId: string, runId: string): void => {
    const now = Date.now()
    set((current) => ({
      sessions: current.sessions.map((session) => {
        if (session.id !== sessionId || session.runId !== runId) return session
        return {
          ...session,
          status: 'idle' as const,
          runStartedAt: undefined,
          lastEvent: '已停止',
          plan: session.plan === undefined
            ? undefined
            : {
                ...session.plan,
                stopped: true,
                steps: session.plan.steps.map((step) =>
                  step.status === 'active' ? { ...step, status: 'pending' as const } : step,
                ),
              },
          messages: stoppedItems(session.messages, now),
        }
      }),
    }))
  }

  const finalizeRun = async (sessionId: string, runId: string) => {    const session = get().sessions.find((entry) => entry.id === sessionId)
    if (!session) return
    let record: RunView | undefined
    try {
      record = await readRun(runId)
    } catch {
      record = undefined
    }
    const refreshed = await loadRunChain(session)
    if (refreshed) applyLoadedChain(refreshed.session, refreshed.activities)
    if (!record) return
    const status = sessionStatusOf(record.status)
    updateSession(sessionId, (entry) => ({
      ...entry,
      status,
      runStartedAt: status === 'running' ? entry.runStartedAt : undefined,
      lastEvent: lastEventOf(record.status),
    }))
    // token 统计来自运行链（history 轮次带 usage）；这里不再覆盖成单轮数值。
    try {
      const detail = await readHarnessSession(sessionId)
      updateSession(sessionId, (entry) => ({
        ...entry,
        title: detail.title || entry.title,
        pinned: detail.pinned,
        archived: detail.archived,
        updatedAt: Math.max(entry.updatedAt, detail.updatedAt),
      }))
    } catch {
      // The local title stays; the next connect refreshes it from the service.
    }
  }

  const streamRun = async (
    sessionId: string,
    runId: string,
    baseMessages: ChatItem[],
    baseTokens: Session['tokens'],
    baseContextUsed: number,
  ) => {
    const controller = new AbortController()
    // 运行时已经按页面事件归约好 RunView；这里只把它贴到会话状态上。
    const applyView = (view: RunView) => {
      if (view.status === 'stopped') stoppedRuns.add(runId)
      const rawItems = [...baseMessages, ...view.items]
      const items = view.status === 'stopped' ? stoppedItems(rawItems, Date.now()) : rawItems
      const waiting = items.some(
        (item) =>
          (item.kind === 'approval' && item.approval.status === 'pending') ||
          (item.kind === 'question' && item.question.status === 'pending'),
      )
      updateSession(sessionId, (session) => ({
        ...session,
        // 判定换过做法时，这一轮实际在用的方式来自视图；没有判定的轮次保留原值。
        ...(view.mode === undefined ? {} : { mode: view.mode }),
        status: waiting ? 'waiting' : session.status,
        lastEvent: waiting ? '等待你的响应' : session.lastEvent,
        messages: items,
        tokens: {
          input: baseTokens.input + (view.usage?.input ?? 0),
          output: baseTokens.output + (view.usage?.output ?? 0),
        },
        contextUsed: (view.contextUsed ?? 0) > 0 ? (view.contextUsed ?? 0) : baseContextUsed,
      }))
      setActivity(sessionId, mergeActivities(activityFromItems(sessionId, items), view.activities))
      for (const item of items) {
        if (item.kind === 'approval' && item.approval.status === 'pending' && !notifiedRequests.has(item.approval.id)) {
          notifiedRequests.add(item.approval.id)
          pushNotification({
            title: '等待批准',
            detail: item.approval.command ?? item.approval.title,
            tone: 'warning',
            sessionId,
          })
        } else if (
          item.kind === 'question' &&
          item.question.status === 'pending' &&
          !notifiedRequests.has(item.question.id)
        ) {
          notifiedRequests.add(item.question.id)
          pushNotification({
            title: 'Harness 在等你',
            detail: item.question.question,
            tone: 'info',
            sessionId,
          })
        }
      }
    }
    // SSE 的每个增量事件都会产生一次新快照；这里按帧合并，只把最新一份写进 store。
    // 工具卡/审批/正文最终态由结束前的同步 flush 保证，不会因为合并而丢失。
    let pendingView: RunView | undefined
    let flushTimer: ReturnType<typeof setTimeout> | undefined
    const flushPending = (): void => {
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer)
        flushTimer = undefined
      }
      const view = pendingView
      pendingView = undefined
      if (view !== undefined) applyView(view)
    }
    const schedule = (view: RunView): void => {
      pendingView = view
      if (flushTimer !== undefined) return
      flushTimer = setTimeout(() => {
        flushTimer = undefined
        const latest = pendingView
        pendingView = undefined
        if (latest !== undefined) applyView(latest)
      }, 50)
    }
    try {
      await streamRunUpdates(runId, 0, controller.signal, schedule)
    } catch (error) {
      if (!controller.signal.aborted) {
        flushPending()
        updateSession(sessionId, (session) => ({
          ...session,
          status: 'error',
          runStartedAt: undefined,
          lastEvent: '无法读取运行事件',
          messages: [
            ...session.messages,
            {
              kind: 'notice',
              id: uid('msg'),
              ts: Date.now(),
              text: `无法读取运行事件：${error instanceof Error ? error.message : String(error)}`,
              tone: 'error',
            },
          ],
        }))
      }
    } finally {
      flushPending()
      await finalizeRun(sessionId, runId)
      // 最终快照与 runChain 重放都可能把本地停止收尾盖回去；再收一次。
      if (stoppedRuns.delete(runId)) settleStoppedRun(sessionId, runId)
    }
  }

  const resolveWorkspace = async (project: Project): Promise<Workspace> => {
    let workspace = findProjectWorkspace(project, get().workspaces)
    if (!workspace) {
      const bound = await bindHarnessWorkspace(project.id, project.path)
      set((current) => ({
        workspaces: [...current.workspaces.filter((entry) => entry.id !== bound.id), bound],
      }))
      workspace = bound
    }
    return workspace
  }

  // The hero page has no session to own model/effort/approval policy, so those
  // choices live here until the first message creates one.
  const resetDraftSettings = () => {
    const draft = draftSelectionOf(get().modelCatalog)
    set({
      draftModel: draft.model,
      draftProvider: draft.provider,
      draftEffort: undefined,
      draftApprovalPolicy: 'ask',
      draftMode: '',
      draftPlan: false,
    })
  }

  // Dispatching a run always goes through here: the caller has already written
  // the optimistic user message and running state, so a creation or start
  // failure only appends a readable error notice and never a fabricated reply.
  const launchRun = async (
    sessionId: string,
    project: Project,
    prompt: string,
    settings: {
      baseMessages: ChatItem[]
      baseTokens: Session['tokens']
      baseContextUsed: number
      approvalPolicy: 'ask' | 'workspace' | 'full'
      effort?: Effort
      model?: string
      /** 随消息发送的附件；图片引用会组装成 chat blocks。 */
      attachments?: readonly Attachment[]
    },
  ) => {
    try {
      const workspace = await resolveWorkspace(project)
      const current = get().sessions.find((entry) => entry.id === sessionId)
      if (!current) throw new Error('会话已不存在')
      const previousRunId = current.runId
      // 当前后端以会话承载多轮：继续对话直接发 /api/chat，不再为每次追加
      // 单独创建/续跑一个服务端运行。runChain 仍记录本页面追加的本地运行。
      const created = await startRun(workspace, prompt, {
        approvalPolicy: settings.approvalPolicy,
        reasoningEffort: settings.effort,
        sessionId: current.id,
        model: settings.model ?? (current.model || undefined),
        ...(settings.attachments === undefined ? {} : { attachments: settings.attachments }),
      })
      const chain = [...(current.runChain ?? (previousRunId ? [previousRunId] : [])), created.id]
      updateSession(sessionId, (entry) => ({ ...entry, runId: created.id, runChain: chain }))
      await streamRun(
        sessionId,
        created.id,
        // 最后一条是刚写进会话的乐观用户消息；本次运行的 RunView 自带同一条，
        // 传进去会重复，所以从快照里排除。
        settings.baseMessages.slice(0, -1),
        settings.baseTokens,
        settings.baseContextUsed,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      updateSession(sessionId, (entry) => ({
        ...entry,
        status: 'error',
        runStartedAt: undefined,
        lastEvent: '运行没有启动',
        messages: [
          ...entry.messages,
          {
            kind: 'notice',
            id: uid('msg'),
            ts: Date.now(),
            text: `运行没有启动：${message}`,
            tone: 'error',
          },
        ],
      }))
      notify('无法启动 Harness 运行', 'error')
    }
  }

  const removeSessionLocally = (sessionId: string) => {
    const state = get()
    const remaining = state.sessions.filter((session) => session.id !== sessionId)
    const next = remaining
      .filter((session) => session.projectId === state.activeProjectId)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? remaining[0]
    set({
      sessions: remaining,
      activeSessionId: state.activeSessionId === sessionId ? (next?.id ?? '') : state.activeSessionId,
      activeProjectId:
        state.activeSessionId === sessionId && next ? next.projectId : state.activeProjectId,
      activityBySession: Object.fromEntries(
        Object.entries(state.activityBySession).filter(([id]) => id !== sessionId),
      ),
    })
    if (state.activeSessionId === sessionId && !next) resetDraftSettings()
  }

  // 每次 refreshFiles 递增：项目切换后，旧请求回来时只丢弃，不覆盖新工作区。
  let filesRequest = 0
  // 当前在飞的目录请求；下一次 refresh 先取消它，避免继续扫旧工作区。
  let filesAbort: AbortController | undefined

  return {
    theme: saved?.theme ?? 'dark',
    accent: saved?.accent ?? 'ember',
    density: saved?.density ?? 'compact',
    motion: saved?.motion ?? true,
    preferences: savedPreferences,
    activeProjectId: initialActiveProject,
    activeSessionId: initialActiveSession,
    sidebarOpen: true,
    terminalOpen: false,
    paletteOpen: false,
    settingsOpen: false,
    settingsTab: 'general',
    notificationsOpen: false,
    toasts: [],
    // 项目来自宿主：`connectHarness` 拉 `/api/status` 的 cwd 后填充，之前为空。
    projects: [],
    sessions: [],
    sessionsLoaded: false,
    models: [],
    modelsLoaded: false,
    modes: [],
    modesLoaded: false,
    // 任务只来自 `/api/jobs`；初始为空，任务页自己拉取。
    jobs: [],
    jobsLoaded: false,
    // 通知只来自真实运行事件（审批、提问、任务完成等）；没有后端通知源，
    // 初始为空，通知浮层显示“没有通知”。
    notifications: [],
    activityBySession: {},
    // 文件树由 `refreshFiles` 从 `/api/tree` 读取；初始空数组 = 空态。
    files: [],
    filesLoaded: false,
    filesTruncated: false,
    openFiles: [],
    activeFile: null,
    fileProjectId: null,
    fileQuery: '',
    composerDraft: '',
    composerAttachments: [],
    composerMentions: [],
    draftModel: '',
    draftProvider: '',
    draftEffort: undefined,
    draftApprovalPolicy: 'ask',
    draftMode: '',
    draftPlan: false,
    service: { status: 'connecting', model: '' },
    workspaces: [],

    connectHarness: async () => {
      const status = await readHarnessServiceStatus(new AbortController().signal)
      if (status.kind !== 'connected') {
        set({
          service: {
            status: 'offline',
            model: '',
            error:
              status.kind === 'unauthorized'
                ? '鉴权失败：请通过带 token 的地址打开工作台。'
                : status.kind === 'invalid'
                  ? '当前地址未返回有效的 Harness 服务状态。'
                  : '本地 Harness 服务未启动或无法访问。',
          },
        })
        return
      }
      const modelName = status.model

      try {
        const catalog = await listHarnessModels()
        set({
          models: modelsFromCatalog(catalog),
          modelCatalog: catalog,
          modelsLoaded: true,
          modelsError: undefined,
        })
      } catch (error) {
        // 模型目录读不到时保留空列表并记录原因；后续可重试，不用空目录冒充“没有模型”。
        set({
          modelsLoaded: true,
          modelsError: error instanceof Error ? error.message : String(error),
        })
      }

      try {
        set({ modes: await listModes(), modesLoaded: true, modesError: undefined })
      } catch (error) {
        // 模式列表读不到时保留空列表并记录服务端消息；新建会话仍可用服务端默认模式。
        set({
          modesLoaded: true,
          modesError: error instanceof Error ? error.message : String(error),
        })
      }

      let workspaces: Workspace[] = []
      let workspacesError: string | undefined
      try {
        workspaces = await listHarnessWorkspaces(new AbortController().signal)
      } catch (error) {
        workspaces = []
        workspacesError = error instanceof Error ? error.message : String(error)
      }
      set((state) => {
        let projects = state.projects
        for (const workspace of workspaces) {
          const project = projectForWorkspace(workspace, projects)
          if (!projects.some((entry) => entry.id === project.id)) projects = [...projects, project]
        }
        // 首个真实工作区到达前 activeProjectId 是空串：这里补选，首屏输入框
        // 才不会因为“没有可用工作区”发不出第一条消息。
        const activeProjectId = projects.some((entry) => entry.id === state.activeProjectId)
          ? state.activeProjectId
          : (projects[0]?.id ?? '')
        return { workspaces, projects, activeProjectId }
      })
      // 真实工作区一到就补文件树快照；失败只记 filesError，界面显示空态。
      void get().refreshFiles()

      // 首屏只拿摘要：历史在打开某个会话时才读（loadSessionHistory）。以前这里
      // 对每条会话并行「切会话 + 读历史」，几百条会话互相踩宿主的当前会话，
      // 结果就是列表出现了、每条会话的内容却读成了空的。
      const loaded: Session[] = []
      const failures: string[] = []
      if (workspacesError !== undefined) failures.push(`无法读取工作区：${workspacesError}`)
      const fallbackModel = get().models.find((entry) => entry.isDefault) ?? get().models[0]
      for (const workspace of workspaces) {
        const project = get().projects.find((entry) => entry.id === workspace.id) ??
          get().projects.find((entry) => normalizePath(entry.path) === normalizePath(workspace.path))
        if (!project) continue
        let summaries: SessionSummary[] = []
        try {
          summaries = await listHarnessSessions(workspace.id)
        } catch (error) {
          failures.push(error instanceof Error ? error.message : String(error))
          continue
        }
        for (const summary of summaries) {
          loaded.push({
            id: summary.id,
            projectId: project.id,
            title: summary.title,
            ...(summary.createdAt === undefined ? {} : { createdAt: summary.createdAt }),
            updatedAt: summary.updatedAt,
            pinned: summary.pinned,
            archived: summary.archived,
            // `/api/sessions` 不报告运行状态：这里是“没有在运行”，不是猜出来的。
            status: 'idle',
            messages: [],
            changes: [],
            model: summary.selection?.model ?? fallbackModel?.id ?? '',
            ...(summary.selection?.provider === undefined ? {} : { provider: summary.selection.provider }),
            effort: effortOf(summary.selection?.reasoningEffort),
            approvalPolicy: 'ask',
            planning: summary.plan === true,
            ...(summary.mode === undefined ? {} : { mode: summary.mode }),
            tokens: { input: 0, output: 0 },
            contextUsed: 0,
            lastEvent: '尚无运行',
            runChain: [],
          })
        }
      }

      loaded.sort((a, b) => b.updatedAt - a.updatedAt)
      const current = get().sessions
      const drafts = current.filter((session) => !session.runId && session.id === get().activeSessionId)
      const merged: Session[] = [
        ...drafts,
        ...loaded.filter((session) => !drafts.some((draft) => draft.id === session.id)),
      ]
      // 恢复上次打开的会话；但只恢复摘要里记了模式的会话。没有模式的旧会话进不了
      // activeSessionId：工作台按模式投影，选中它会整页装配失败，刷新后还会回到
      // 同一状态（浏览器档案锁死）。这种会话只在那一行写明原因，界面回到 hero。
      const restoredSessionId = get().activeSessionId
      const restoredRow = merged.find((session) => session.id === restoredSessionId)
      const restorable = restoredRow !== undefined && restoredRow.mode !== undefined
      const activeSessionId = restorable ? restoredSessionId : ''
      const sessions = restoredRow !== undefined && !restorable
        ? merged.map((session) => session.id === restoredRow.id
          ? { ...session, status: 'error' as const, loadError: '旧会话没有记录模式，无法打开' }
          : session)
        : merged
      set({
        sessions,
        sessionsLoaded: true,
        sessionsError: failures.length === 0 ? undefined : failures.join('；'),
        activeSessionId,
        activeProjectId:
          sessions.find((session) => session.id === activeSessionId)?.projectId ?? get().activeProjectId,
        activityBySession: Object.fromEntries(
          sessions.map((session) => [session.id, activityFromItems(session.id, session.messages)]),
        ),
        service: {
          status: 'connected',
          model: modelName,
        },
      })
      resetDraftSettings()
      // 恢复出来的会话内容同样按需读一次：摘要里没有轮次（失败只标记那一行）。
      const restored = sessions.find((session) => session.id === activeSessionId)
      if (restored !== undefined) void loadSessionHistory(restored, false)
    },

    setTheme: (theme) => set({ theme }),
    setAccent: (accent) => set({ accent }),
    setDensity: (density) => set({ density }),
    toggleMotion: () => set((state) => ({ motion: !state.motion })),
    setPreference: (key, value) =>
      set((state) => ({ preferences: { ...state.preferences, [key]: value } })),
    setActiveProject: (projectId) => {
      if (get().activeProjectId !== projectId) {
        // 换工作区先清掉旧快照，避免把上一个项目的文件树当成新的。
        set({ activeProjectId: projectId, files: [], filesLoaded: false, filesTruncated: false, filesError: undefined })
        void get().refreshFiles()
      } else {
        set({ activeProjectId: projectId })
      }
      const sessions = get().sessions.filter((session) => session.projectId === projectId)
      const latest = sessions.sort((a, b) => b.updatedAt - a.updatedAt)[0]
      // Switching workspaces never creates a session; with no history the chat
      // shows the hero page and the first message creates the session.
      if (latest === undefined) {
        set({ activeSessionId: '' })
      } else if (latest.messages.length > 0) {
        set({ activeSessionId: latest.id })
      } else {
        // 摘要里没有轮次：读成功才把这个会话设为当前，读失败只标记那一行。
        void loadSessionHistory(latest, true)
      }
      resetDraftSettings()
    },
    setActiveSession: (sessionId) => {
      if (!sessionId) {
        set({ activeSessionId: '', paletteOpen: false })
        resetDraftSettings()
        return
      }
      const session = get().sessions.find((entry) => entry.id === sessionId)
      if (!session) return
      // 内容按需读：已有消息的会话直接切过去；还没读过的先读历史，读成功才切，
      // 打不开的会话不会把用户带到空页（失败只落在那一行）。
      if (session.messages.length === 0) {
        void loadSessionHistory(session, true)
        return
      }
      activateSession(session)
    },
    setSidebarOpen: (open) => set({ sidebarOpen: open }),
    toggleSidebar: () => set((state) => ({ sidebarOpen: !state.sidebarOpen })),
    setTerminalOpen: (open) => set({ terminalOpen: open }),
    toggleTerminal: () => set((state) => ({ terminalOpen: !state.terminalOpen })),
    setPaletteOpen: (open) => set({ paletteOpen: open }),
    setSettingsOpen: (open, tab) =>
      set((state) => ({ settingsOpen: open, settingsTab: tab ?? state.settingsTab })),
    setSettingsTab: (tab) => set({ settingsTab: tab }),
    setNotificationsOpen: (open) => set({ notificationsOpen: open }),
    markAllRead: () =>
      set((state) => ({
        notifications: state.notifications.map((notification) => ({ ...notification, read: true })),
      })),
    markNotificationRead: (id) =>
      set((state) => ({
        notifications: state.notifications.map((notification) =>
          notification.id === id ? { ...notification, read: true } : notification,
        ),
      })),
    setComposerDraft: (value) => set({ composerDraft: value }),
    addAttachment: (attachment) =>
      set((state) => ({
        composerAttachments: state.composerAttachments.some((entry) => entry.id === attachment.id)
          ? state.composerAttachments
          : [...state.composerAttachments, attachment],
      })),
    removeAttachment: (id) =>
      set((state) => ({
        composerAttachments: state.composerAttachments.filter((entry) => entry.id !== id),
      })),
    addMention: (mention) =>
      set((state) => ({
        composerMentions: state.composerMentions.some((entry) => entry.path === mention.path)
          ? state.composerMentions
          : [...state.composerMentions, mention],
      })),
    removeMention: (id) =>
      set((state) => ({
        composerMentions: state.composerMentions.filter((entry) => entry.id !== id),
      })),

    createSession: (projectId, mode) => {
      const state = get()
      const targetProject = projectId ?? state.activeProjectId
      const project = state.projects.find((entry) => entry.id === targetProject)
      if (!project) return
      // A new session is only a draft selection: no service session exists
      // until sendMessage delivers the first message. Callers (rail, top bar,
      // palette, Cmd+N) all land on the hero page with this workspace active.
      set({
        activeProjectId: project.id,
        activeSessionId: '',
        sidebarOpen: window.innerWidth <= 960 ? false : state.sidebarOpen,
      })
      resetDraftSettings()
      if (mode !== undefined && mode !== '') set({ draftMode: mode })
    },
    deleteSession: (sessionId) => {
      if (!get().sessions.some((session) => session.id === sessionId)) return
      void deleteHarnessSession(sessionId).then(
        () => {
          removeSessionLocally(sessionId)
          get().pushToast('会话已删除', 'info')
        },
        (error: unknown) => {
          get().pushToast(
            `无法删除会话：${error instanceof Error ? error.message : String(error)}`,
            'error',
          )
        },
      )
    },
    renameSession: (sessionId, title) => {
      const clean = title.trim()
      const session = get().sessions.find((entry) => entry.id === sessionId)
      if (!clean || !session) return
      patchSession(sessionId, { title: clean })
      void updateHarnessSession(sessionId, { title: clean }).catch((error: unknown) => {
        patchSession(sessionId, { title: session.title })
        get().pushToast(
          `无法重命名会话：${error instanceof Error ? error.message : String(error)}`,
          'error',
        )
      })
    },
    togglePin: (sessionId) => {
      const session = get().sessions.find((entry) => entry.id === sessionId)
      if (!session) return
      const pinned = !session.pinned
      set((state) => ({
        sessions: state.sessions.map((entry) => (entry.id === sessionId ? { ...entry, pinned } : entry)),
      }))
      void updateHarnessSession(sessionId, { pinned }).catch((error: unknown) => {
        set((state) => ({
          sessions: state.sessions.map((entry) =>
            entry.id === sessionId ? { ...entry, pinned: session.pinned } : entry,
          ),
        }))
        get().pushToast(
          `无法固定会话：${error instanceof Error ? error.message : String(error)}`,
          'error',
        )
      })
    },
    forkSession: (sessionId, prompt) => {
      const session = get().sessions.find((entry) => entry.id === sessionId)
      const instruction = prompt.trim()
      if (!session || !session.runId) {
        notify('当前会话还没有运行，无法分叉', 'warning')
        return
      }
      if (!instruction) return
      const latestRunId = session.runId
      void (async () => {
        try {
          // 当前后端没有分叉路由；调用直接抛“未接入”，不会被当成成功。
          await forkRun(latestRunId, 0, instruction)
        } catch (error) {
          notify(
            `无法创建分支：${error instanceof Error ? error.message : String(error)}`,
            'error',
          )
        }
      })()
    },
    forkAtMessage: (sessionId, itemId, prompt) => {
      const instruction = prompt.trim()
      if (!instruction) {
        notify('分叉需要填写新的指令', 'warning')
        return
      }
      const session = get().sessions.find((entry) => entry.id === sessionId)
      if (!session) {
        notify('会话不存在，无法分支', 'warning')
        return
      }
      if (session.status === 'running' || session.status === 'waiting') {
        notify('当前运行还未结束，不能分支', 'warning')
        return
      }
      const runId = itemId.split(':')[0] ?? ''
      const chain = session.runChain?.length ? session.runChain : session.runId ? [session.runId] : []
      if (!chain.includes(runId)) {
        notify('这条消息不属于当前会话，无法分支', 'warning')
        return
      }
      void (async () => {
        try {
          // 当前后端没有分叉路由；调用直接抛“未接入”，不会被当成成功。
          await forkRun(runId, 0, instruction)
        } catch (error) {
          notify(
            `无法从这条消息分支：${error instanceof Error ? error.message : String(error)}`,
            'error',
          )
        }
      })()
    },
    exportSession: (sessionId) => {
      const state = get()
      const session = state.sessions.find((entry) => entry.id === sessionId)
      if (!session) return
      const project = state.projects.find((entry) => entry.id === session.projectId)
      const markdown = sessionToMarkdown(session, project)
      downloadText(`${session.title.replace(/[\\/:*?"<>|]/g, '-')}.md`, markdown, 'text/markdown;charset=utf-8')
      state.pushToast('会话已导出为 Markdown', 'success')
    },
    sendMessage: (text) => {
      const state = get()
      if (state.service.status === 'offline') {
        notify('本地 Harness 服务未启动', 'warning')
        return
      }
      if (state.service.status === 'connecting') {
        notify('正在连接本地 Harness 服务，请稍后重试', 'info')
        return
      }
      const session = state.sessions.find((entry) => entry.id === state.activeSessionId)
      // `/plan` 是输入框命令：先处理它，命令本身绝不作为消息发给模型。运行中
      // 也允许切换——它只写下一次请求的系统提示词状态。
      const requested = (text ?? state.composerDraft).trim()
      const planCommand = planCommandOf(requested)
      if (planCommand !== undefined) {
        if (planCommand.kind === 'message') {
          // `/plan <message>`：命令本身不发给模型；先切到计划，再把剩余正文按普通
          // 消息提交（附件与 @ 引用照常跟着这条消息走）。
          set({ composerDraft: planCommand.message })
          void (async () => {
            try {
              await applyPlanning(session, true)
            } catch (error) {
              notify(`计划没有切换：${error instanceof Error ? error.message : String(error)}`, 'error')
              return
            }
            get().sendMessage()
          })()
          return
        }
        const attachmentCount = state.composerAttachments.length + state.composerMentions.length
        set({ composerDraft: '' })
        void applyPlanning(session, planCommand.kind === 'on').catch((error) => {
          notify(`计划没有切换：${error instanceof Error ? error.message : String(error)}`, 'error')
        })
        if (attachmentCount > 0) notify('附件不会随 /plan 发送，已留在输入框', 'info')
        return
      }
      if (session) {
        if (session.status === 'running') {
          // 运行中不再拒绝：普通文本排队到当前轮之后，`/steer <text>` 注入当前轮
          // 下一步。两者都只发文本；附件不随排队/steering 发送。
          const runningText = (text ?? state.composerDraft).trim()
          if (runningText === '') return
          const sessionId = session.id
          if (runningText.startsWith('/steer ')) {
            const content = runningText.slice('/steer '.length).trim()
            if (content === '') {
              notify('用法：/steer <text>', 'warning')
              return
            }
            void (async () => {
              try {
                await steerHarnessMessage(sessionId, content)
                notify('已注入当前轮，下一步请求会看到它', 'success')
              } catch (error) {
                notify(
                  `steering 失败：${error instanceof Error ? error.message : String(error)}`,
                  'error',
                )
              }
            })()
            set({ composerDraft: '', composerAttachments: [], composerMentions: [] })
            return
          }
          const content = runningText.startsWith('/queue ')
            ? runningText.slice('/queue '.length).trim()
            : runningText
          if (content === '') {
            notify('用法：/queue <text>', 'warning')
            return
          }
          const hadAttachments = state.composerAttachments.length + state.composerMentions.length > 0
          void (async () => {
            try {
              await queueHarnessMessage(sessionId, content)
              notify('已排队，当前轮结束后按顺序执行', 'success')
            } catch (error) {
              notify(`排队失败：${error instanceof Error ? error.message : String(error)}`, 'error')
            }
          })()
          set({ composerDraft: '', composerAttachments: [], composerMentions: [] })
          if (hadAttachments) notify('排队只发送文本，附件已从输入框清掉', 'info')
          return
        }
        if (session.status === 'waiting') {
          const pendingQuestion = session.messages.find(
            (item): item is Extract<ChatItem, { kind: 'question' }> =>
              item.kind === 'question' && item.question.status === 'pending',
          )
          if (pendingQuestion) {
            const answer = (text ?? state.composerDraft).trim()
            if (!answer) return
            get().answerQuestion(pendingQuestion.question.id, [answer])
            set({ composerDraft: '', composerAttachments: [], composerMentions: [] })
            return
          }
          notify('先处理待批准的请求，再继续', 'warning')
          return
        }
      }
      const raw = (text ?? state.composerDraft).trim()
      const attachments = state.composerAttachments
      const mentions = state.composerMentions
      if (!raw && attachments.length === 0) return
      const body =
        raw ||
        `请查看附件：${attachments.map((attachment) => attachment.name).join('、')}。`
      const prompt =
        mentions.length > 0
          ? `${body}\n[引用文件] ${mentions.map((mention) => mention.path).join('、')}`
          : body
      if (attachments.length > 0) {
        // 已上传的图片与文件随 blocks 发给服务端；只有本地路径标签（没有引用）只随消息显示。
        const localOnly = attachments.filter(
          (attachment) => attachment.ref === undefined && attachment.fileRef === undefined,
        )
        if (localOnly.length > 0) {
          notify('这些附件只随消息显示，内容不会上传到本地服务', 'info')
        }
      }
      const project = state.projects.find(
        (entry) => entry.id === (session?.projectId ?? state.activeProjectId),
      )
      if (!project) {
        notify('当前会话没有可用的工作区', 'warning')
        return
      }
      const userItem: ChatItem = {
        kind: 'user',
        id: uid('msg'),
        ts: Date.now(),
        text: prompt,
        attachments: attachments.length > 0 ? attachments : undefined,
        mentions: mentions.length > 0 ? mentions : undefined,
      }

      if (!session) {
        // Hero page: the first message creates the session, then starts the run
        // in it. Until creation succeeds the draft stays in the composer.
        if (creatingSession) {
          notify('正在创建会话，请稍候', 'info')
          return
        }
        creatingSession = true
        const defaultModel = state.models.find((entry) => entry.isDefault) ?? state.models[0]
        const draftModel = state.draftModel || defaultModel?.id || ''
        const draftProvider = state.draftProvider || defaultModel?.provider || ''
        const draftEffort = state.draftEffort
        const draftApprovalPolicy = state.draftApprovalPolicy
        const draftMode = state.draftMode
        const approvalPolicy: 'ask' | 'workspace' | 'full' =
          draftApprovalPolicy === 'full' ? 'full' : draftApprovalPolicy === 'auto' ? 'workspace' : 'ask'
        void (async () => {
          try {
            const workspace = await resolveWorkspace(project)
            const detail = await createHarnessSession(
              workspace.id,
              undefined,
              draftMode === '' ? undefined : draftMode,
            )
            // 没显式选模式时服务端用自己的默认模式；读会话头把真实 mode 补回来，
            // 不猜默认值，读不到就保留“未记录”。
            let sessionMode = draftMode
            if (sessionMode === '') {
              try {
                const header = await readHarnessSessionHeader()
                if (header.mode !== undefined) sessionMode = header.mode
              } catch {
                // 会话头读不到：模式留空，界面显示“未记录”，不拿 react 顶替。
              }
            }
            // Hero 首条消息：服务端刚建的会话用的是配置面默认模型，草稿里的
            // 端点/模型/档位在这里写成会话选择，再从这一轮起生效。
            if (draftProvider !== '' && draftModel !== '') {
              try {
                await selectHarnessModel(detail.id, {
                  provider: draftProvider,
                  model: draftModel,
                  ...(draftEffort === undefined ? {} : { reasoningEffort: draftEffort }),
                })
              } catch (error) {
                notify(
                  `模型选择没有生效：${error instanceof Error ? error.message : String(error)}`,
                  'error',
                )
              }
            }
            // Hero 首条消息：把草稿里的计划写成会话状态，再从这一轮起生效。
            if (state.draftPlan) {
              try {
                await setHarnessPlanning(detail.id, true)
              } catch (error) {
                notify(
                  `计划没有生效：${error instanceof Error ? error.message : String(error)}`,
                  'error',
                )
              }
            }
            const created: Session = {
              id: detail.id,
              projectId: project.id,
              title: deriveTitle(prompt),
              createdAt: detail.createdAt,
              updatedAt: detail.updatedAt,
              pinned: detail.pinned,
              archived: false,
              status: 'running',
              messages: [userItem],
              changes: [],
              model: draftModel,
              ...(draftProvider === '' ? {} : { provider: draftProvider }),
              effort: draftEffort,
              approvalPolicy: draftApprovalPolicy,
              planning: state.draftPlan,
              ...(sessionMode === '' ? {} : { mode: sessionMode }),
              tokens: { input: 0, output: 0 },
              contextUsed: 0,
              lastEvent: '正在分析请求',
              runStartedAt: Date.now(),
              runChain: [],
            }
            set((current) => ({
              sessions: [created, ...current.sessions.filter((entry) => entry.id !== created.id)],
              activeSessionId: created.id,
              activeProjectId: project.id,
              composerDraft: '',
              composerAttachments: [],
              composerMentions: [],
              draftPlan: false,
            }))
            await launchRun(created.id, project, prompt, {
              baseMessages: [userItem],
              baseTokens: { input: 0, output: 0 },
              baseContextUsed: 0,
              approvalPolicy,
              effort: draftEffort,
              model: draftModel || undefined,
              attachments,
            })
          } catch (error) {
            notify(
              `无法创建会话：${error instanceof Error ? error.message : String(error)}`,
              'error',
            )
          } finally {
            creatingSession = false
          }
        })()
        return
      }

      const baseMessages: ChatItem[] = [...session.messages, userItem]
      const baseTokens = { ...session.tokens }
      const baseContextUsed = session.contextUsed
      const approvalPolicy: 'ask' | 'workspace' | 'full' =
        session.approvalPolicy === 'full' ? 'full' : session.approvalPolicy === 'auto' ? 'workspace' : 'ask'
      const effort = session.effort

      updateSession(session.id, (entry) => ({
        ...entry,
        title: entry.messages.length === 0 ? deriveTitle(prompt) : entry.title,
        messages: baseMessages,
        status: 'running',
        runStartedAt: Date.now(),
        lastEvent: '正在分析请求',
      }))
      set({ composerDraft: '', composerAttachments: [], composerMentions: [] })

      void launchRun(session.id, project, prompt, {
        baseMessages,
        baseTokens,
        baseContextUsed,
        approvalPolicy,
        effort,
        attachments,
      })
    },
    retryRun: (sessionId) => {
      const state = get()
      const id = sessionId ?? state.activeSessionId
      const session = state.sessions.find((entry) => entry.id === id)
      if (!session || !session.runId) return
      if (session.status === 'running' || session.status === 'waiting') {
        notify('当前运行还未结束，不能重试', 'warning')
        return
      }
      const latestRunId = session.runId
      const previousPrompt =
        [...session.messages].reverse().find((item) => item.kind === 'user')?.text ?? '重试上一次运行'
      void (async () => {
        try {
          const created = await requestRetryRun(latestRunId)
          const baseMessages: ChatItem[] = [
            ...session.messages,
            { kind: 'user', id: uid('msg'), ts: Date.now(), text: previousPrompt },
          ]
          updateSession(session.id, (entry) => ({
            ...entry,
            messages: baseMessages,
            status: 'running',
            runStartedAt: Date.now(),
            lastEvent: '正在重试',
            runId: created.id,
            runChain: [...(entry.runChain ?? (entry.runId ? [entry.runId] : [])), created.id],
          }))
          await streamRun(
            session.id,
            created.id,
            baseMessages,
            { ...session.tokens },
            session.contextUsed,
          )
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          updateSession(session.id, (entry) => ({
            ...entry,
            status: 'error',
            lastEvent: '重试没有启动',
            messages: [
              ...entry.messages,
              {
                kind: 'notice',
                id: uid('msg'),
                ts: Date.now(),
                text: `重试没有启动：${message}`,
                tone: 'error',
              },
            ],
          }))
          get().pushToast('无法重试运行', 'error')
        }
      })()
    },
    stopRun: (sessionId) => {
      const state = get()
      const id = sessionId ?? state.activeSessionId
      const target = state.sessions.find((entry) => entry.id === id)
      if (!target || !target.runId) return
      const runId = target.runId
      // 记下这次运行被用户停止：最终 flush/finalize 之后再收一次尾，避免被快照盖回。
      stoppedRuns.add(runId)
      void cancelRun(runId).catch(() => {
        get().pushToast('无法停止该运行', 'error')
      })
      const now = Date.now()
      settleStoppedRun(id, runId)
      addActivity(id, {
        id: uid('ev'),
        ts: now,
        kind: 'run',
        label: '手动停止运行',
        status: 'error',
      })
      get().pushToast('运行已停止', 'info')
    },
    respondApproval: async (approvalId, decision) => {
      const state = get()
      let sessionId: string | undefined
      let runId: string | undefined
      for (const session of state.sessions) {
        const item = session.messages.find(
          (entry): entry is Extract<ChatItem, { kind: 'approval' }> =>
            entry.kind === 'approval' && entry.approval.id === approvalId,
        )
        if (item) {
          sessionId = session.id
          runId = session.runId
          break
        }
      }
      if (!sessionId || !runId) return
      // The service only grants one-shot approval; "always" stays a local card state.
      const localStatus = decision === 'always' ? 'approved' : decision
      try {
        await respondToHarnessRequest(
          runId,
          approvalId,
          decision === 'denied' ? { decision: 'deny' } : { decision: 'allow-once' },
        )
      } catch (error) {
        // 服务端没接受就不能把卡片改成已批准；保持 pending，让用户看到真相。
        get().pushToast(
          `无法响应请求：${error instanceof Error ? error.message : String(error)}`,
          'error',
        )
        return
      }
      // 运行记录里的审批卡也要一起改；否则下一次快照会把卡片改回等待。
      resolveRunApproval(runId, approvalId, localStatus)
      const now = Date.now()
      updateSession(sessionId, (session) => ({
        ...session,
        status: 'running',
        lastEvent: '已响应请求，继续运行',
        messages: session.messages.map((item) =>
          item.kind === 'approval' && item.approval.id === approvalId
            ? {
                ...item,
                approval: {
                  ...item.approval,
                  status: localStatus,
                  resolvedAt: now,
                },
              }
            : item,
        ),
      }))
      set((current) => ({
        activityBySession: Object.fromEntries(
          Object.entries(current.activityBySession).map(([sid, events]) => [
            sid,
            sid === sessionId
              ? events.map((event) =>
                  event.kind === 'approval' && event.status === 'waiting'
                    ? {
                        ...event,
                        label: event.label.replace('等待批准', decision === 'denied' ? '拒绝' : '批准'),
                        status: decision === 'denied' ? ('error' as const) : ('done' as const),
                      }
                    : event,
                )
              : events,
          ]),
        ),
      }))
      if (decision === 'always') {
        get().pushToast('服务只支持本次允许，已按本次批准发送', 'info')
      } else if (decision === 'denied') {
        get().pushToast('已拒绝该操作', 'info')
      } else {
        get().pushToast('已允许本次操作', 'success')
      }
    },
    answerQuestion: (questionId, answers) => {
      const state = get()
      let sessionId: string | undefined
      let runId: string | undefined
      let fieldId = 'answer'
      for (const session of state.sessions) {
        const found = session.messages.find(
          (item): item is Extract<ChatItem, { kind: 'question' }> =>
            item.kind === 'question' && item.question.id === questionId,
        )
        if (found) {
          sessionId = session.id
          runId = session.runId
          fieldId = found.question.fieldId ?? fieldId
          break
        }
      }
      if (!sessionId || !runId) return
      void respondToHarnessRequest(runId, questionId, {
        answers: { [fieldId]: answers[0] ?? '' },
      }).catch((error) => {
        get().pushToast(
          `无法提交回答：${error instanceof Error ? error.message : String(error)}`,
          'error',
        )
      })
      updateSession(sessionId, (session) => ({
        ...session,
        status: 'running',
        lastEvent: '已提交回答，继续运行',
        messages: session.messages.map((item) =>
          item.kind === 'question' && item.question.id === questionId
            ? { ...item, question: { ...item.question, status: 'answered', answer: answers } }
            : item,
        ),
      }))
      set((current) => ({
        activityBySession: Object.fromEntries(
          Object.entries(current.activityBySession).map(([sid, events]) => [
            sid,
            sid === sessionId
              ? events.map((event) =>
                  event.kind === 'approval' && event.status === 'waiting' && event.label.startsWith('等待选择')
                    ? { ...event, label: `已选择 · ${answers.join(' / ')}`, status: 'done' as const }
                    : event,
                )
              : events,
          ]),
        ),
      }))
      get().pushToast('已记录你的选择', 'info')
    },
    refreshJobs: async () => {
      const sessionId = get().activeSessionId
      try {
        const jobs = await listHarnessJobs(sessionId === '' ? undefined : sessionId)
        set({ jobs, jobsLoaded: true, jobsError: undefined })
      } catch (error) {
        set({
          jobsError: error instanceof Error ? error.message : String(error),
          jobsLoaded: true,
        })
      }
    },
    refreshFiles: async () => {
      const request = ++filesRequest
      const state = get()
      const project = state.projects.find((entry) => entry.id === state.activeProjectId)
      const workspace = project ? findProjectWorkspace(project, state.workspaces) : undefined
      if (!workspace) {
        // 没有绑定工作区时清空而不是保留旧目录；界面显示空态/未绑定提示。
        filesAbort?.abort()
        filesAbort = undefined
        set({ files: [], filesLoaded: true, filesTruncated: false, filesError: '尚未绑定工作区' })
        return
      }
      filesAbort?.abort()
      const controller = new AbortController()
      filesAbort = controller
      try {
        const tree = await readWorkspaceFileTree(workspace.id, controller.signal)
        if (request !== filesRequest) return
        set({ files: tree.nodes, filesLoaded: true, filesTruncated: tree.truncated, filesError: undefined })
      } catch (error) {
        if (request !== filesRequest) return
        set({
          files: [],
          filesLoaded: true,
          filesTruncated: false,
          filesError: error instanceof Error ? error.message : String(error),
        })
      }
    },
    killJob: async (id) => {
      const sessionId = get().activeSessionId
      try {
        await killHarnessJob(sessionId === '' ? undefined : sessionId, id)
        await get().refreshJobs()
      } catch (error) {
        get().pushToast(
          `停止任务失败：${error instanceof Error ? error.message : String(error)}`,
          'error',
        )
        await get().refreshJobs()
      }
    },
    readJobOutput: async (id, offset = 0) => {
      const sessionId = get().activeSessionId
      return await readHarnessJobOutput(sessionId === '' ? undefined : sessionId, id, offset)
    },
    refreshModels: async () => {
      try {
        const catalog = await listHarnessModels()
        set({
          models: modelsFromCatalog(catalog),
          modelCatalog: catalog,
          modelsLoaded: true,
          modelsError: undefined,
        })
      } catch (error) {
        set({ modelsLoaded: true, modelsError: error instanceof Error ? error.message : String(error) })
      }
      // 草稿必须指向目录里点得到的模型：目录还没到就重置过一次时它可能是空的，
      // 目录换了之后旧选择也可能已经下线。两种情况都按新目录重定；用户自己选过的
      // 那个只要还在目录里就一个字都不动。
      const state = get()
      const endpoints = modelEndpointsOf(state.modelCatalog ?? { providers: [] })
      const usable = state.draftModel !== '' && state.draftProvider !== ''
        && pickerModelOf(endpoints, state.draftProvider, state.draftModel) !== undefined
      if (!usable) {
        const draft = draftSelectionOf(state.modelCatalog)
        set({ draftProvider: draft.provider, draftModel: draft.model, draftEffort: undefined })
      }
    },
    setModel: async (provider, model) => {
      const activeSessionId = get().activeSessionId
      const session = get().sessions.find((entry) => entry.id === activeSessionId)
      const endpoints = modelEndpointsOf(get().modelCatalog ?? { providers: [] })
      const target = pickerModelOf(endpoints, provider, model)
      if (!session) {
        // Hero draft: remember the choice for the session the first message creates.
        // 换了模型就清掉草稿档位：新模型声明了哪些档位还不知道，不能沿用一个旧选择。
        set({ draftProvider: provider, draftModel: model, draftEffort: undefined })
        return
      }
      if (target === undefined) {
        notify(`端点 ${provider} 没有报告模型 ${model}，没有切换。`, 'warning')
        return
      }
      // 新模型没声明推理档位时，旧档位就失效了：切过去还带着它，等于替模型选了一个
      // 它没说支持的档位。
      const keepsEffort = session.effort !== undefined
        && target.reasoningEfforts.some((effort) => effort.id === session.effort)
      const previous = {
        provider: session.provider,
        model: session.model,
        contextWindow: session.contextWindow,
        effort: session.effort,
      }
      patchSession(activeSessionId, {
        provider,
        model,
        contextWindow: target.contextWindow,
        ...(keepsEffort ? {} : { effort: undefined }),
      })
      // 后端从下一次模型请求生效；失败时回滚本地显示、报出真实原因，再让调用方知道。
      try {
        await selectHarnessModel(session.id, {
          provider,
          model,
          ...(keepsEffort ? { reasoningEffort: session.effort } : {}),
        })
      } catch (error) {
        patchSession(activeSessionId, previous)
        notify(`切换模型失败：${error instanceof Error ? error.message : String(error)}`, 'error')
        throw error
      }
    },
    setEffort: (effort) => {
      const session = get().sessions.find((entry) => entry.id === get().activeSessionId)
      if (!session) {
        set({ draftEffort: effort })
        return
      }
      if (session.provider === undefined) {
        notify('宿主没有报告这个会话的端点，推理档位没有切换。', 'warning')
        return
      }
      const provider = session.provider
      const previous = session.effort
      patchSession(session.id, { effort })
      void selectHarnessModel(session.id, {
        provider,
        model: session.model,
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
      }).catch((error: unknown) => {
        patchSession(session.id, { effort: previous })
        notify(`切换推理档位失败：${error instanceof Error ? error.message : String(error)}`, 'error')
      })
    },
    setDraftMode: (mode) => set({ draftMode: mode }),
    setPlanning: async (active) => {
      const state = get()
      const session = state.sessions.find((entry) => entry.id === state.activeSessionId)
      await applyPlanning(session, active)
    },
    refreshModes: async () => {
      try {
        set({ modes: await listModes(), modesLoaded: true, modesError: undefined })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        set({ modesLoaded: true, modesError: message })
        notify(`模式列表读取失败：${message}`, 'error')
      }
    },

    openFile: (path) => {
      set((state) => {
        const openFiles = state.fileProjectId === state.activeProjectId ? state.openFiles : []
        return {
          fileProjectId: state.activeProjectId,
          openFiles: openFiles.includes(path) ? openFiles : [...openFiles, path].slice(-8),
          activeFile: path,
          paletteOpen: false,
        }
      })
    },
    closeFile: (path) => {
      set((state) => {
        const openFiles = state.openFiles.filter((entry) => entry !== path)
        return {
          openFiles,
          activeFile:
            state.activeFile === path ? (openFiles[openFiles.length - 1] ?? null) : state.activeFile,
        }
      })
    },
    setActiveFile: (path) => set({ activeFile: path }),
    setFileQuery: (query) => set({ fileQuery: query }),

    pushToast: (text, tone = 'info') => {
      const id = uid('toast')
      set((state) => ({ toasts: [...state.toasts, { id, text, tone }] }))
      setTimeout(() => {
        set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) }))
      }, 3600)
    },
    dismissToast: (id) => set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) })),
    clearLocalData: () => {
      try {
        Object.keys(localStorage)
          .filter((key) => key.startsWith('harness.'))
          .forEach((key) => localStorage.removeItem(key))
      } catch {
        // storage might be unavailable
      }
      window.location.reload()
    },
  }
})

// Persist the durable parts of the workspace. Streaming updates are debounced so
// an in-flight run does not cause a write on every token.
let saveTimer: number | undefined

// Persist only browser-owned preferences. Projects and notifications are not
// durable client facts: projects come from the host's `/api/status`, and
// notifications only accrue from real run events in this tab, so keeping them
// in localStorage would resurrect stale sample-era data after a reload.
function persistWorkspace() {
  const state = useUIStore.getState()
  const snapshot: Persisted = {
    version: 1,
    theme: state.theme,
    accent: state.accent,
    density: state.density,
    motion: state.motion,
    activeSessionId: state.activeSessionId,
    preferences: state.preferences,
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot))
  } catch {
    // Quota errors are non-fatal for the workspace preferences.
  }
}

useUIStore.subscribe(() => {
  // Throttle rather than debounce: a streaming run updates very frequently,
  // but the workspace still needs a durable snapshot while it is in flight.
  if (saveTimer !== undefined) return
  saveTimer = window.setTimeout(() => {
    saveTimer = undefined
    persistWorkspace()
  }, 420)
})

window.addEventListener('beforeunload', () => {
  if (saveTimer !== undefined) {
    window.clearTimeout(saveTimer)
    saveTimer = undefined
  }
  persistWorkspace()
})

export const contextSegmentsFor = (session: Session) => {
  if (!session.runId) return []
  return [
    {
      id: 'context',
      label: '本轮上下文',
      tokens: session.contextUsed,
      color: '#8FB2E8',
      description: '服务报告的上下文占用（按本轮模型调用）',
    },
  ]
}
