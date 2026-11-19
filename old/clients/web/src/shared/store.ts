import { create } from 'zustand'
import type {
  AccentName,
  ActivityEvent,
  Attachment,
  ChatItem,
  Density,
  Effort,
  Hook,
  InspectorTab,
  Job,
  McpServer,
  Mention,
  ModelInfo,
  Notification,
  PermissionMode,
  Project,
  Session,
  SettingsTab,
  Skill,
  SubAgentRun,
  TerminalLine,
  ThemeMode,
  Toast,
  Automation,
  UsageDay,
  ViewId,
  FileNode,
  Preferences,
  ServiceState,
} from './types'
import {
  automationSeed,
  fileTreeSeed,
  hookSeed,
  jobSeed,
  mcpSeed,
  notificationSeed,
  projectSeed,
  skillSeed,
  subAgentSeed,
  terminalSeed,
  usageSeed,
} from '../demo/seed'
import { downloadText, findFile, uid } from './format'
import {
  bindHarnessWorkspace,
  createHarnessSession,
  deleteHarnessSession,
  forkHarnessRun,
  listHarnessModels,
  listHarnessSessions,
  listHarnessWorkspaces,
  readHarnessRun,
  readHarnessServiceStatus,
  readHarnessSession,
  readHarnessUsage,
  respondToHarnessRequest,
  resumeHarnessRun,
  retryHarnessRun,
  startHarnessRun,
  stopHarnessRun,
  streamHarnessEvents,
  updateHarnessPermission,
  updateHarnessSession,
  type HarnessSessionSummary,
  type HarnessWorkspace,
} from './harness-runtime'
import {
  CONTEXT_WINDOW,
  RunItemReducer,
  activityFromItems,
  displayModelName,
  itemsFromRun,
  lastEventOf,
  sessionFromChain,
  sessionStatusOf,
} from './harness-session'
import type { HarnessRun, RunEvent } from '../../../../src/contract/harness'

const STORAGE_KEY = 'harness.workspace.v1'

interface Persisted {
  version: number
  theme: ThemeMode
  accent: AccentName
  density: Density
  motion: boolean
  projects: Project[]
  mcpServers: McpServer[]
  skills: Skill[]
  hooks: Hook[]
  automations: Automation[]
  jobs: Job[]
  subAgents: SubAgentRun[]
  notifications: Notification[]
  activeProjectId: string
  activeSessionId: string
  preferences: Preferences
}

interface UIState {
  theme: ThemeMode
  accent: AccentName
  density: Density
  motion: boolean
  preferences: Preferences
  view: ViewId
  usageRange: '7' | '14' | '30'
  activeProjectId: string
  activeSessionId: string
  inspectorOpen: boolean
  inspectorTab: InspectorTab
  sidebarOpen: boolean
  terminalOpen: boolean
  paletteOpen: boolean
  settingsOpen: boolean
  settingsTab: SettingsTab
  notificationsOpen: boolean
  toasts: Toast[]
  projects: Project[]
  sessions: Session[]
  models: ModelInfo[]
  mcpServers: McpServer[]
  skills: Skill[]
  hooks: Hook[]
  automations: Automation[]
  jobs: Job[]
  subAgents: SubAgentRun[]
  notifications: Notification[]
  activityBySession: Record<string, ActivityEvent[]>
  files: FileNode[]
  terminalLines: TerminalLine[]
  usage: UsageDay[]
  openFiles: string[]
  activeFile: string | null
  fileProjectId: string | null
  fileQuery: string
  composerDraft: string
  composerAttachments: Attachment[]
  composerMentions: Mention[]
  /** Hero composer settings; a real session owns its own model/effort/permission. */
  draftModel: string
  draftEffort: Effort
  draftPermission: PermissionMode
  planMode: boolean
  service: ServiceState
  workspaces: HarnessWorkspace[]

  connectHarness: () => Promise<void>
  setTheme: (theme: ThemeMode) => void
  setAccent: (accent: AccentName) => void
  setDensity: (density: Density) => void
  toggleMotion: () => void
  setPreference: <K extends keyof Preferences>(key: K, value: Preferences[K]) => void
  setView: (view: ViewId) => void
  setUsageRange: (range: '7' | '14' | '30') => void
  setActiveProject: (projectId: string) => void
  setActiveSession: (sessionId: string) => void
  setSidebarOpen: (open: boolean) => void
  toggleSidebar: () => void
  setInspectorOpen: (open: boolean) => void
  toggleInspector: () => void
  setInspectorTab: (tab: InspectorTab) => void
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
  setPlanMode: (value: boolean) => void
  createSession: (projectId?: string) => void
  deleteSession: (sessionId: string) => void
  renameSession: (sessionId: string, title: string) => void
  togglePin: (sessionId: string) => void
  forkSession: (sessionId: string, prompt: string) => void
  forkAtMessage: (sessionId: string, itemId: string, prompt: string) => void
  exportSession: (sessionId: string) => void
  sendMessage: (text?: string) => void
  retryRun: (sessionId?: string) => void
  stopRun: (sessionId?: string) => void
  respondApproval: (approvalId: string, decision: 'approved' | 'denied' | 'always') => void
  answerQuestion: (questionId: string, answers: string[]) => void
  setModel: (modelId: string) => void
  setDefaultModel: (modelId: string) => void
  toggleModel: (modelId: string) => void
  configureProvider: (provider: string) => void
  setEffort: (effort: Effort) => void
  setPermission: (permission: PermissionMode) => void
  addProject: (name: string, path: string) => void
  openFile: (path: string, navigate?: boolean) => void
  closeFile: (path: string) => void
  setActiveFile: (path: string, navigate?: boolean) => void
  setFileQuery: (query: string) => void
  toggleMcp: (id: string) => void
  restartMcp: (id: string) => void
  addMcpServer: (name: string, command: string, transport: McpServer['transport']) => void
  removeMcpServer: (id: string) => void
  toggleSkill: (id: string) => void
  toggleHook: (id: string) => void
  runHook: (id: string) => void
  toggleAutomation: (id: string) => void
  addJob: (input: { title: string; agent: string; detail: string }) => void
  cancelJob: (id: string) => void
  compactContext: () => void
  revertChanges: () => void
  createCheckpoint: () => void
  commitChanges: () => void
  runTerminalCommand: (command: string) => void
  clearTerminal: () => void
  pushToast: (text: string, tone?: Toast['tone']) => void
  dismissToast: (id: string) => void
  resetDemo: () => void
}

type LiveRun = {
  reducer: RunItemReducer
  controller: AbortController
  runId: string
  baseMessages: ChatItem[]
}

const liveRuns = new Map<string, LiveRun>()
const notifiedRequests = new Set<string>()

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

function recentUsage(days: UsageDay[]): UsageDay[] {
  const today = new Date()
  return days.map((entry, index) => {
    const date = new Date(today)
    date.setDate(today.getDate() - (days.length - 1 - index))
    return {
      ...entry,
      day: `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`,
    }
  })
}

const seededUsage = recentUsage(usageSeed)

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
const initialActiveProject =
  saved?.activeProjectId && (saved?.projects ?? projectSeed).some((project) => project.id === saved.activeProjectId)
    ? saved.activeProjectId
    : projectSeed[0].id

function deriveTitle(text: string) {
  const cleaned = text
    .replace(/[#*`>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return '新任务'
  return cleaned.length > 24 ? `${cleaned.slice(0, 23).trimEnd()}…` : cleaned
}

function normalizeMessageText(text: string) {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * Maps a rendered chat item id (`<runId>:user`, `<runId>:text:<seq>`,
 * `<runId>:message:<messageId>`, `<runId>:tool:<callId>`) to the fork index in
 * that run's transcript. The index is the last message the branch keeps, so
 * `transcript.slice(0, index + 1)` becomes the new conversation prefix. When
 * the item cannot be located with certainty this throws a readable error
 * instead of guessing an index.
 */
export function transcriptIndexForItem(run: HarnessRun, itemId: string): number {
  const match = /^([a-f\d-]{36}):(user|text|message|tool)(?::(.+))?$/.exec(itemId)
  if (!match) throw new Error('消息标识格式不正确，无法定位到运行记录。')
  const [, runId, kind, suffix] = match
  if (runId !== run.id) throw new Error('这条消息属于另一个运行，无法在当前会话分支。')
  if (kind === 'user' && suffix !== undefined) throw new Error('消息标识格式不正确，无法定位到运行记录。')
  if (kind !== 'user' && !suffix) throw new Error('消息标识格式不正确，无法定位到运行记录。')
  if (kind === 'text' && !/^\d+$/.test(suffix ?? '')) throw new Error('消息标识格式不正确，无法定位到运行记录。')

  const transcript = run.transcript ?? []
  if (transcript.length === 0) throw new Error('运行记录没有可分支的历史消息。')

  // The run's own prompt is the last user message carrying its prompt text;
  // everything after that index is this run's turns, not inherited history.
  const prompt = normalizeMessageText(run.prompt ?? '')
  let promptIndex = -1
  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    const message = transcript[index]
    if (message.role === 'user' && normalizeMessageText(message.content ?? '') === prompt) {
      promptIndex = index
      break
    }
  }
  if (promptIndex < 0) throw new Error('无法在运行记录中定位本轮提问，暂不能从这条消息分支。')

  if (kind === 'user') return promptIndex

  if (kind === 'message') {
    const index = transcript.findIndex((message) => message.messageId === suffix)
    if (index < 0) throw new Error('无法把这条消息定位到运行记录，暂不能分支。')
    if (transcript[index].role !== 'assistant') throw new Error('这条消息不是助手回复，暂不能分支。')
    return index
  }

  if (kind === 'tool') {
    const index = transcript.findIndex(
      (message, position) =>
        position > promptIndex && message.role === 'tool' && message.tool_call_id === suffix,
    )
    if (index < 0) throw new Error('找不到该工具调用的结果记录，暂不能分支。')
    return index
  }

  const items = itemsFromRun(run)
  const item = items.find((entry) => entry.id === itemId)
  if (!item) throw new Error('无法在运行记录中找到这条消息。')
  if (item.kind !== 'assistant') throw new Error('这条消息不是助手回复，暂不能分支。')
  // Streaming items without a message id have no transcript id of their own;
  // their order among the run's textual assistant items matches the order of
  // this run's non-empty assistant messages in the transcript.
  const ownAssistantItems = items.filter(
    (entry) => entry.kind === 'assistant' && normalizeMessageText(entry.text) !== '',
  )
  const ordinal = ownAssistantItems.findIndex((entry) => entry.id === itemId)
  if (ordinal < 0) throw new Error('无法在运行记录中找到这条消息。')
  const text = normalizeMessageText(item.text)
  let seen = -1
  for (let index = promptIndex + 1; index < transcript.length; index += 1) {
    const message = transcript[index]
    if (message.role !== 'assistant') continue
    const content = normalizeMessageText(message.content ?? '')
    if (!content) continue
    seen += 1
    if (seen !== ordinal) continue
    if (content !== text && !content.startsWith(text) && !text.startsWith(content)) {
      throw new Error('这条消息与运行记录不一致，暂不能从它分支。')
    }
    return index
  }
  throw new Error('无法把这条消息定位到运行记录，暂不能分支。')
}

function sessionToMarkdown(session: Session, project: Project | undefined): string {
  const lines: string[] = []
  lines.push(`# ${session.title}`)
  lines.push('')
  lines.push(`> ${project?.name ?? 'workspace'} · ${session.model} · ${new Date(session.createdAt).toLocaleString('zh-CN')}`)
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

export function findProjectWorkspace(project: Project, workspaces: HarnessWorkspace[]) {
  return workspaces.find((entry) => entry.id === project.id) ??
    workspaces.find((entry) => normalizePath(entry.path) === normalizePath(project.path))
}

function mergeActivities(events: ActivityEvent[], extra: ActivityEvent[]) {
  return [...events, ...extra].sort((a, b) => a.ts - b.ts)
}

const projectPalette = ['#E8A46B', '#8FB2E8', '#9FC49A', '#B8A2E8', '#E0AF68']

function projectForWorkspace(workspace: HarnessWorkspace, projects: Project[]): Project {
  const normalized = normalizePath(workspace.path)
  return (
    projects.find((project) => project.id === workspace.id || normalizePath(project.path) === normalized) ?? {
      id: workspace.id,
      name: workspace.id,
      path: workspace.path,
      branch: 'main',
      color: projectPalette[projects.length % projectPalette.length],
      description: '本地 Harness 工作区',
      addedAt: Date.now(),
    }
  )
}

function modelsFromCatalog(catalog: { default: { model: string; provider: string }; primaryRoutes: { model: string; provider: string }[] }): ModelInfo[] {
  const seen = new Set<string>()
  const entries = [catalog.default, ...(catalog.primaryRoutes ?? [])]
  const models: ModelInfo[] = []
  for (const entry of entries) {
    if (!entry?.model || seen.has(entry.model)) continue
    seen.add(entry.model)
    models.push({
      id: entry.model,
      name: displayModelName(entry.model),
      provider: entry.provider ?? '',
      context: CONTEXT_WINDOW,
      priceIn: 0,
      priceOut: 0,
      enabled: true,
      isDefault: entry === catalog.default,
    })
  }
  return models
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
      const records: HarnessRun[] = []
      for (const id of ids) records.push(await readHarnessRun(id))
      const chain = sessionFromChain(records)
      if (!chain) return null
      const next: Session = {
        ...session,
        title: session.title && session.title !== '新会话' ? session.title : chain.title,
        messages: chain.messages,
        status: chain.status,
        model: chain.model,
        tokens: chain.tokens,
        contextUsed: chain.contextUsed,
        contextWindow: chain.contextWindow,
        createdAt: chain.createdAt,
        updatedAt: Math.max(session.updatedAt, chain.updatedAt),
        lastEvent: chain.lastEvent,
        permission: chain.permission,
        effort: chain.effort,
        runChain: chain.runChain,
        runId: chain.latestRunId,
        runStartedAt: chain.status === 'running' ? (session.runStartedAt ?? Date.now()) : undefined,
      }
      return {
        session: next,
        activities: mergeActivities(activityFromItems(session.id, chain.messages), chain.activities),
      }
    } catch {
      return null
    }
  }

  const applyLoadedChain = (session: Session, activities: ActivityEvent[]) => {
    set((state) => ({
      sessions: state.sessions.map((entry) => (entry.id === session.id ? { ...session, id: entry.id } : entry)),
      activityBySession: { ...state.activityBySession, [session.id]: activities.slice(-120) },
    }))
  }

  const finalizeRun = async (sessionId: string, runId: string) => {
    const session = get().sessions.find((entry) => entry.id === sessionId)
    if (!session) return
    let record: HarnessRun | undefined
    try {
      record = await readHarnessRun(runId)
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
    try {
      const usage = await readHarnessUsage(runId)
      updateSession(sessionId, (entry) => ({
        ...entry,
        tokens: { input: usage.inputTokens, output: usage.outputTokens },
      }))
    } catch {
      // Usage is informational; the event-derived totals stay in place.
    }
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
    reducer: RunItemReducer,
  ) => {
    const controller = new AbortController()
    liveRuns.set(sessionId, { reducer, controller, runId, baseMessages })
    const flush = () => {
      const items = [...baseMessages, ...reducer.items]
      const waiting = items.some(
        (item) =>
          (item.kind === 'approval' && item.approval.status === 'pending') ||
          (item.kind === 'question' && item.question.status === 'pending'),
      )
      updateSession(sessionId, (session) => ({
        ...session,
        status: waiting ? 'waiting' : session.status,
        lastEvent: waiting ? '等待你的响应' : session.lastEvent,
        messages: items,
        tokens: {
          input: baseTokens.input + reducer.tokens.input,
          output: baseTokens.output + reducer.tokens.output,
        },
        contextUsed: reducer.contextUsed > 0 ? reducer.contextUsed : baseContextUsed,
      }))
      setActivity(sessionId, mergeActivities(activityFromItems(sessionId, items), reducer.internalActivities))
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
    try {
      await streamHarnessEvents(runId, 0, controller.signal, (rows: RunEvent[]) => {
        reducer.apply(rows)
        flush()
      })
    } catch (error) {
      if (!controller.signal.aborted) {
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
      liveRuns.delete(sessionId)
      await finalizeRun(sessionId, runId)
    }
  }

  const resolveWorkspace = async (project: Project): Promise<HarnessWorkspace> => {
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

  // The hero page has no session to own model/effort/permission, so those
  // choices live here until the first message creates one.
  const resetDraftSettings = () => {
    const models = get().models
    const fallbackModel = models.find((entry) => entry.isDefault) ?? models[0]
    set({ draftModel: fallbackModel?.id ?? '', draftEffort: 'high', draftPermission: 'ask' })
  }

  // harness-runtime's startHarnessRun has no model selection yet; the hero
  // draft model must still reach the run record, so send the same /runs body
  // with the optional model field instead of duplicating every call site.
  const startRunWithModel = async (
    workspace: HarnessWorkspace,
    prompt: string,
    options: {
      mode?: 'plan'
      permission: 'ask' | 'workspace' | 'full'
      reasoningEffort: Effort
      sessionId: string
      model: string
    },
  ) => {
    let response: Response
    try {
      response = await fetch('/api/harness/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          workspaceId: workspace.id,
          expectedProjectPath: workspace.path,
          boxId: crypto.randomUUID(),
          prompt,
          mode: options.mode,
          permission: options.permission,
          reasoningEffort: options.reasoningEffort,
          sessionId: options.sessionId,
          model: options.model,
        }),
      })
    } catch {
      throw new Error('无法连接本地 Harness 服务。请检查服务是否启动。')
    }
    const body = response.headers.get('content-type')?.includes('application/json')
      ? await response.json()
      : null
    if (!response.ok || !body) {
      throw new Error(body?.error ?? '无法连接本地 Harness 服务。请运行 npm start，并通过本地服务或开发代理打开工作台。')
    }
    return body as { id: string }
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
      permission: 'ask' | 'workspace' | 'full'
      mode?: 'plan'
      effort: Effort
      model?: string
    },
  ) => {
    try {
      const workspace = await resolveWorkspace(project)
      const current = get().sessions.find((entry) => entry.id === sessionId)
      if (!current) throw new Error('会话已不存在')
      const previousRunId = current.runId
      const created = previousRunId
        ? await resumeHarnessRun(previousRunId, prompt, settings.mode)
        : settings.model
          ? await startRunWithModel(workspace, prompt, {
              mode: settings.mode,
              permission: settings.permission,
              reasoningEffort: settings.effort,
              sessionId: current.id,
              model: settings.model,
            })
          : await startHarnessRun(workspace, prompt, {
              mode: settings.mode,
              permission: settings.permission,
              reasoningEffort: settings.effort,
              sessionId: current.id,
            })
      const reducer = new RunItemReducer({
        scope: created.id,
        active: true,
        model: current.model || undefined,
      })
      const chain = [...(current.runChain ?? (previousRunId ? [previousRunId] : [])), created.id]
      updateSession(sessionId, (entry) => ({ ...entry, runId: created.id, runChain: chain }))
      await streamRun(
        sessionId,
        created.id,
        settings.baseMessages,
        settings.baseTokens,
        settings.baseContextUsed,
        reducer,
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

  return {
    theme: saved?.theme ?? 'dark',
    accent: saved?.accent ?? 'ember',
    density: saved?.density ?? 'compact',
    motion: saved?.motion ?? true,
    preferences: savedPreferences,
    view: 'chat',
    usageRange: '14',
    activeProjectId: initialActiveProject,
    activeSessionId: initialActiveSession,
    inspectorOpen: true,
    inspectorTab: 'activity',
    sidebarOpen: true,
    terminalOpen: false,
    paletteOpen: false,
    settingsOpen: false,
    settingsTab: 'general',
    notificationsOpen: false,
    toasts: [],
    projects: saved?.projects ?? projectSeed,
    sessions: [],
    models: [],
    mcpServers: saved?.mcpServers ?? mcpSeed,
    skills: saved?.skills ?? skillSeed,
    hooks: saved?.hooks ?? hookSeed,
    automations: saved?.automations ?? automationSeed,
    jobs: saved?.jobs ?? jobSeed,
    subAgents: saved?.subAgents ?? subAgentSeed,
    notifications: saved?.notifications ?? notificationSeed,
    activityBySession: {},
    files: fileTreeSeed,
    terminalLines: terminalSeed,
    usage: seededUsage,
    openFiles: [],
    activeFile: null,
    fileProjectId: null,
    fileQuery: '',
    composerDraft: '',
    composerAttachments: [],
    composerMentions: [],
    draftModel: '',
    draftEffort: 'high',
    draftPermission: 'ask',
    planMode: false,
    service: { status: 'connecting', model: '', permissionUpdates: false },
    workspaces: [],

    connectHarness: async () => {
      const status = await readHarnessServiceStatus(new AbortController().signal)
      if (status.kind !== 'connected') {
        set({
          service: {
            status: 'offline',
            model: '',
            permissionUpdates: false,
            error:
              status.kind === 'invalid'
                ? '当前地址未返回有效的 Harness 服务状态。'
                : '本地 Harness 服务未启动或无法访问。',
          },
        })
        return
      }
      const modelName = status.model

      try {
        const catalog = await listHarnessModels()
        set({ models: modelsFromCatalog(catalog) })
      } catch {
        // Keep going; models stay empty until a later retry.
      }

      let workspaces: HarnessWorkspace[] = []
      try {
        workspaces = await listHarnessWorkspaces(new AbortController().signal)
      } catch {
        workspaces = []
      }
      if (!Array.isArray(workspaces)) workspaces = []
      set((state) => {
        let projects = state.projects
        for (const workspace of workspaces) {
          const project = projectForWorkspace(workspace, projects)
          if (!projects.some((entry) => entry.id === project.id)) projects = [...projects, project]
        }
        return { workspaces, projects }
      })

      const loaded: Array<{ session: Session; activities: ActivityEvent[] }> = []
      for (const workspace of workspaces) {
        const project = get().projects.find((entry) => entry.id === workspace.id) ??
          get().projects.find((entry) => normalizePath(entry.path) === normalizePath(workspace.path))
        if (!project) continue
        let summaries: HarnessSessionSummary[] = []
        try {
          summaries = await listHarnessSessions(workspace.id)
        } catch {
          continue
        }
        const workspaceSessions = await Promise.all(
          summaries.map(async (summary) => {
            let runIds: string[] = []
            let records: HarnessRun[] = []
            try {
              const detail = await readHarnessSession(summary.id)
              runIds = detail.runIds
              records = await Promise.all(runIds.map((runId) => readHarnessRun(runId)))
            } catch {
              // Keep the summary; opening the session retries loading its chain.
            }
            const chain = records.length > 0 ? sessionFromChain(records) : null
            const fallbackModel = get().models.find((entry) => entry.isDefault) ?? get().models[0]
            const session: Session = {
              id: summary.id,
              projectId: project.id,
              title: summary.title || chain?.title || '新会话',
              createdAt: summary.createdAt,
              updatedAt: summary.updatedAt,
              pinned: summary.pinned,
              archived: summary.archived,
              status: chain?.status ?? (summary.active ? 'running' : 'idle'),
              messages: chain?.messages ?? [],
              changes: [],
              model: chain?.model ?? fallbackModel?.id ?? '',
              effort: chain?.effort ?? 'high',
              permission: chain?.permission ?? 'ask',
              tokens: chain?.tokens ?? { input: 0, output: 0 },
              contextUsed: chain?.contextUsed ?? 0,
              contextWindow: CONTEXT_WINDOW,
              lastEvent: chain?.lastEvent ?? '尚无运行',
              runChain: chain?.runChain ?? runIds,
              runId: summary.latestRunId ?? runIds[runIds.length - 1],
              runStartedAt: chain?.status === 'running' ? summary.updatedAt : undefined,
            }
            return {
              session,
              activities: mergeActivities(
                activityFromItems(session.id, session.messages),
                chain?.activities ?? [],
              ),
            }
          }),
        )
        loaded.push(...workspaceSessions)
      }

      loaded.sort((a, b) => b.session.updatedAt - a.session.updatedAt)
      const current = get().sessions
      const drafts = current.filter((session) => !session.runId && session.id === get().activeSessionId)
      const merged: Session[] = [
        ...drafts,
        ...loaded
          .map((entry) => entry.session)
          .filter((session) => !drafts.some((draft) => draft.id === session.id)),
      ]
      const activitiesById = new Map(loaded.map((entry) => [entry.session.id, entry.activities]))
      // Restore only the session this browser last had open. An empty selection
      // is a real state (the hero page); do not silently pick the first session.
      const restoredSessionId = get().activeSessionId
      const activeSessionId = merged.some((session) => session.id === restoredSessionId)
        ? restoredSessionId
        : ''
      set({
        sessions: merged,
        activeSessionId,
        activeProjectId:
          merged.find((session) => session.id === activeSessionId)?.projectId ?? get().activeProjectId,
        activityBySession: Object.fromEntries(
          merged.map((session) => [
            session.id,
            activitiesById.get(session.id) ?? activityFromItems(session.id, session.messages),
          ]),
        ),
        service: {
          status: 'connected',
          model: modelName,
          permissionUpdates: status.permissionUpdates === true,
        },
      })
      resetDraftSettings()
    },

    setTheme: (theme) => set({ theme }),
    setAccent: (accent) => set({ accent }),
    setDensity: (density) => set({ density }),
    toggleMotion: () => set((state) => ({ motion: !state.motion })),
    setPreference: (key, value) =>
      set((state) => ({ preferences: { ...state.preferences, [key]: value } })),
    setView: (view) =>
      set((state) => ({
        view,
        paletteOpen: false,
        settingsOpen: false,
        notificationsOpen: false,
        sidebarOpen: window.innerWidth <= 960 ? false : state.sidebarOpen,
      })),
    setUsageRange: (usageRange) => set({ usageRange }),
    setActiveProject: (projectId) => {
      set({ activeProjectId: projectId })
      const sessions = get().sessions.filter((session) => session.projectId === projectId)
      const latest = sessions.sort((a, b) => b.updatedAt - a.updatedAt)[0]
      // Switching workspaces never creates a session; with no history the chat
      // shows the hero page and the first message creates the session.
      set({ activeSessionId: latest?.id ?? '', view: 'chat' })
      resetDraftSettings()
    },
    setActiveSession: (sessionId) => {
      if (!sessionId) {
        set({ activeSessionId: '', view: 'chat', paletteOpen: false })
        resetDraftSettings()
        return
      }
      const session = get().sessions.find((entry) => entry.id === sessionId)
      if (!session) return
      set({
        activeSessionId: sessionId,
        activeProjectId: session.projectId,
        view: 'chat',
        paletteOpen: false,
      })
      set((state) => ({
        sessions: state.sessions.map((entry) =>
          entry.id === sessionId ? { ...entry, unread: false } : entry,
        ),
      }))
      if (session.runChain?.length && session.messages.length === 0) {
        void loadRunChain(session).then((loaded) => {
          if (loaded) applyLoadedChain(loaded.session, loaded.activities)
        })
      }
    },
    setSidebarOpen: (open) => set({ sidebarOpen: open }),
    toggleSidebar: () => set((state) => ({ sidebarOpen: !state.sidebarOpen })),
    setInspectorOpen: (open) => set({ inspectorOpen: open }),
    toggleInspector: () => set((state) => ({ inspectorOpen: !state.inspectorOpen })),
    setInspectorTab: (tab) => set({ inspectorTab: tab, inspectorOpen: true }),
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
      set((state) => ({ composerAttachments: [...state.composerAttachments, attachment] })),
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
    setPlanMode: (value) => set({ planMode: value }),

    createSession: (projectId) => {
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
        view: 'chat',
        sidebarOpen: window.innerWidth <= 960 ? false : state.sidebarOpen,
      })
      resetDraftSettings()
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
          // The server forks by run transcript index, which is not the number
          // of chat items; keep the full history and branch from its last entry.
          let messageIndex = 0
          try {
            const source = await readHarnessRun(latestRunId)
            messageIndex = Math.max(0, (source.transcript?.length ?? 1) - 1)
          } catch {
            notify('无法读取原运行记录，将从最早的消息处分叉', 'warning')
          }
          const forked = await forkHarnessRun(latestRunId, messageIndex, instruction)
          const run = await readHarnessRun(forked.id)
          await get().connectHarness()
          if (run.sessionId) get().setActiveSession(run.sessionId)
          get().pushToast('已创建分叉会话', 'success')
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
          const run = await readHarnessRun(runId)
          if (run.sessionId && run.sessionId !== sessionId) {
            throw new Error('这条消息属于另一个会话，无法分支。')
          }
          const messageIndex = transcriptIndexForItem(run, itemId)
          const forked = await forkHarnessRun(runId, messageIndex, instruction)
          const next = await readHarnessRun(forked.id)
          await get().connectHarness()
          if (next.sessionId) get().setActiveSession(next.sessionId)
          get().pushToast('已创建分支会话', 'success')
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
      if (session) {
        if (session.status === 'running') {
          notify('当前运行还未结束，请先停止', 'warning')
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
        notify('附件内容不会上传到本地服务，只随消息显示', 'info')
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
        const draftEffort = state.draftEffort
        const draftPermission = state.draftPermission
        const permission: 'ask' | 'workspace' | 'full' =
          draftPermission === 'full' ? 'full' : draftPermission === 'auto' ? 'workspace' : 'ask'
        const planMode = state.planMode
        void (async () => {
          try {
            const workspace = await resolveWorkspace(project)
            const detail = await createHarnessSession(workspace.id)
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
              effort: draftEffort,
              permission: draftPermission,
              tokens: { input: 0, output: 0 },
              contextUsed: 0,
              contextWindow: CONTEXT_WINDOW,
              lastEvent: '正在分析请求',
              runStartedAt: Date.now(),
              runChain: [],
            }
            set((current) => ({
              sessions: [created, ...current.sessions.filter((entry) => entry.id !== created.id)],
              activeSessionId: created.id,
              activeProjectId: project.id,
              view: 'chat',
              composerDraft: '',
              composerAttachments: [],
              composerMentions: [],
            }))
            await launchRun(created.id, project, prompt, {
              baseMessages: [userItem],
              baseTokens: { input: 0, output: 0 },
              baseContextUsed: 0,
              permission,
              mode: planMode ? 'plan' : undefined,
              effort: draftEffort,
              model: draftModel || undefined,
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
      const permission: 'ask' | 'workspace' | 'full' =
        session.permission === 'full' ? 'full' : session.permission === 'auto' ? 'workspace' : 'ask'
      const mode: 'plan' | undefined = state.planMode ? 'plan' : undefined
      const effort = session.effort

      updateSession(session.id, (entry) => ({
        ...entry,
        title: entry.messages.length === 0 ? deriveTitle(prompt) : entry.title,
        messages: baseMessages,
        status: 'running',
        runStartedAt: Date.now(),
        lastEvent: '正在分析请求',
      }))
      set({ composerDraft: '', composerAttachments: [], composerMentions: [], view: 'chat' })

      void launchRun(session.id, project, prompt, {
        baseMessages,
        baseTokens,
        baseContextUsed,
        permission,
        mode,
        effort,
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
          const created = await retryHarnessRun(latestRunId)
          const baseMessages: ChatItem[] = [
            ...session.messages,
            { kind: 'user', id: uid('msg'), ts: Date.now(), text: previousPrompt },
          ]
          const reducer = new RunItemReducer({
            scope: created.id,
            active: true,
            model: session.model || undefined,
          })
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
            reducer,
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
      void stopHarnessRun(target.runId).catch(() => {
        get().pushToast('无法停止该运行', 'error')
      })
      const now = Date.now()
      set((current) => ({
        sessions: current.sessions.map((session) => {
          if (session.id !== id) return session
          return {
            ...session,
            status: 'idle',
            runStartedAt: undefined,
            lastEvent: '已停止',
            plan: session.plan
              ? {
                  ...session.plan,
                  stopped: true,
                  steps: session.plan.steps.map((step) =>
                    step.status === 'active' ? { ...step, status: 'pending' as const } : step,
                  ),
                }
              : undefined,
            messages: [
              ...session.messages.map((item) =>
                item.kind === 'assistant' && item.streaming
                  ? { ...item, streaming: false }
                  : item.kind === 'tool' && item.tool.status === 'running'
                    ? { ...item, tool: { ...item.tool, status: 'stopped' as const, meta: '已停止' } }
                    : item.kind === 'reasoning' && item.durationSec == null
                      ? { ...item, stopped: true }
                    : item.kind === 'plan'
                      ? {
                          ...item,
                          plan: {
                            ...item.plan,
                            stopped: true,
                            steps: item.plan.steps.map((step) =>
                              step.status === 'active' ? { ...step, status: 'pending' as const } : step,
                            ),
                          },
                        }
                      : item,
              ),
              {
                kind: 'notice',
                id: uid('msg'),
                ts: now,
                text: '运行已停止',
                tone: 'warning',
              },
            ],
          }
        }),
      }))
      addActivity(id, {
        id: uid('ev'),
        ts: now,
        kind: 'run',
        label: '手动停止运行',
        status: 'error',
      })
      get().pushToast('运行已停止', 'info')
    },
    respondApproval: (approvalId, decision) => {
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
      liveRuns.get(sessionId)?.reducer.resolveApproval(approvalId, localStatus)
      void respondToHarnessRequest(
        runId,
        approvalId,
        decision === 'denied' ? { decision: 'deny' } : { decision: 'allow-once' },
      ).catch((error) => {
        get().pushToast(
          `无法响应请求：${error instanceof Error ? error.message : String(error)}`,
          'error',
        )
      })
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
      liveRuns.get(sessionId)?.reducer.resolveQuestion(questionId, answers)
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
    setModel: (modelId) => {
      const activeSessionId = get().activeSessionId
      const session = get().sessions.find((entry) => entry.id === activeSessionId)
      if (!session) {
        // Hero draft: remember the choice for the session the first message creates.
        set({ draftModel: modelId })
        return
      }
      const model = get().models.find((entry) => entry.id === modelId)
      patchSession(activeSessionId, {
        model: modelId,
        contextWindow: model?.context ?? session.contextWindow,
      })
    },
    setDefaultModel: (modelId) => {
      set((state) => ({
        models: state.models.map((model) => ({ ...model, isDefault: model.id === modelId })),
      }))
      get().pushToast('默认模型已更新', 'success')
    },
    toggleModel: (modelId) => {
      const model = get().models.find((entry) => entry.id === modelId)
      if (model && !model.enabled && /未配置|未启动/.test(model.note ?? '')) {
        get().pushToast('请先配置该模型的凭据或端点', 'warning')
        return
      }
      set((state) => ({
        models: state.models.map((model) =>
          model.id === modelId ? { ...model, enabled: !model.enabled } : model,
        ),
      }))
    },
    configureProvider: (provider) => {
      set((state) => ({
        models: state.models.map((model) =>
          model.provider.includes(provider) ? { ...model, note: '已配置凭据' } : model,
        ),
      }))
    },
    setEffort: (effort) => {
      const session = get().sessions.find((entry) => entry.id === get().activeSessionId)
      if (!session) {
        set({ draftEffort: effort })
        return
      }
      patchSession(session.id, { effort })
    },
    setPermission: (permission) => {
      const state = get()
      const session = state.sessions.find((entry) => entry.id === state.activeSessionId)
      if (!session) {
        set({ draftPermission: permission })
        return
      }
      const runId = session.runId
      const live = Boolean(runId) && (session.status === 'running' || session.status === 'waiting')
      if (!live || !runId || !state.service.permissionUpdates) {
        // No active run, or an older service: the choice applies to the next run.
        patchSession(session.id, { permission })
        return
      }
      const previous = session.permission
      if (previous === permission) return
      const serverPermission: 'ask' | 'workspace' | 'full' =
        permission === 'full' ? 'full' : permission === 'auto' ? 'workspace' : 'ask'
      patchSession(session.id, { permission })
      void updateHarnessPermission(runId, serverPermission).then(
        () => {
          get().pushToast('权限已更新，本次运行立即生效', 'success')
        },
        (error: unknown) => {
          patchSession(session.id, { permission: previous })
          get().pushToast(
            `无法更新本次运行权限：${error instanceof Error ? error.message : String(error)}`,
            'error',
          )
        },
      )
    },

    addProject: (name, path) => {
      const clean = name.trim()
      if (!clean) return
      const palette = ['#E8A46B', '#8FB2E8', '#9FC49A', '#B8A2E8', '#E0AF68']
      const project: Project = {
        id: `${clean.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Math.random().toString(36).slice(2, 5)}`,
        name: clean,
        path: path.trim() || `G:\\work\\${clean}`,
        branch: 'main',
        color: palette[get().projects.length % palette.length],
        description: '本地工作区',
        addedAt: Date.now(),
      }
      set((state) => ({
        projects: [...state.projects, project],
        activeProjectId: project.id,
      }))
      get().createSession(project.id)
      get().pushToast(`已添加工作区 ${clean}`, 'success')
    },
    openFile: (path, navigate = true) => {
      set((state) => {
        const openFiles = state.fileProjectId === state.activeProjectId ? state.openFiles : []
        return {
          view: navigate ? 'files' : state.view,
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
    setActiveFile: (path, navigate = true) => set((state) => ({
      activeFile: path,
      view: navigate ? 'files' : state.view,
    })),
    setFileQuery: (query) => set({ fileQuery: query }),

    toggleMcp: (id) => {
      const server = get().mcpServers.find((entry) => entry.id === id)
      if (!server) return
      const nextStatus = server.status === 'disabled' ? 'connecting' : 'disabled'
      set((state) => ({
        mcpServers: state.mcpServers.map((entry) =>
          entry.id === id ? { ...entry, status: nextStatus } : entry,
        ),
      }))
      if (nextStatus === 'connecting') {
        setTimeout(() => {
          set((state) => ({
            mcpServers: state.mcpServers.map((entry) =>
              entry.id === id ? { ...entry, status: 'connected', lastError: undefined } : entry,
            ),
          }))
          get().pushToast(`${server.name} 已连接`, 'success')
        }, 900)
      }
    },
    restartMcp: (id) => {
      const server = get().mcpServers.find((entry) => entry.id === id)
      if (!server) return
      set((state) => ({
        mcpServers: state.mcpServers.map((entry) =>
          entry.id === id ? { ...entry, status: 'connecting', lastError: undefined } : entry,
        ),
      }))
      setTimeout(() => {
        set((state) => ({
          mcpServers: state.mcpServers.map((entry) =>
            entry.id === id ? { ...entry, status: 'connected' } : entry,
          ),
        }))
        get().pushToast(`${server.name} 已重新连接`, 'success')
      }, 1400)
    },
    addMcpServer: (name, command, transport) => {
      const server: McpServer = {
        id: uid('mcp'),
        name,
        transport,
        status: 'connecting',
        tools: ['search', 'read', 'list'],
        resources: 0,
        prompts: 0,
        version: '0.1.0',
        description: '本地添加的 MCP 服务器',
        command,
      }
      set((state) => ({ mcpServers: [server, ...state.mcpServers] }))
      setTimeout(() => {
        set((state) => ({
          mcpServers: state.mcpServers.map((entry) =>
            entry.id === server.id ? { ...entry, status: 'connected' } : entry,
          ),
        }))
        get().pushToast(`${name} 已连接`, 'success')
      }, 2500)
    },
    removeMcpServer: (id) => {
      set((state) => ({ mcpServers: state.mcpServers.filter((entry) => entry.id !== id) }))
      get().pushToast('MCP 服务器已移除', 'info')
    },
    toggleSkill: (id) => {
      set((state) => ({
        skills: state.skills.map((entry) =>
          entry.id === id ? { ...entry, enabled: !entry.enabled } : entry,
        ),
      }))
      const skill = get().skills.find((entry) => entry.id === id)
      if (skill) get().pushToast(`${skill.name} ${skill.enabled ? '已启用' : '已停用'}`, 'info')
    },
    toggleHook: (id) => {
      set((state) => ({
        hooks: state.hooks.map((entry) =>
          entry.id === id ? { ...entry, enabled: !entry.enabled } : entry,
        ),
      }))
    },
    runHook: (id) => {
      const hook = get().hooks.find((entry) => entry.id === id)
      if (!hook) return
      set((state) => ({
        hooks: state.hooks.map((entry) =>
          entry.id === id ? { ...entry, lastRun: '刚刚' } : entry,
        ),
      }))
      get().pushToast(`${hook.name} 已运行`, 'success')
    },
    toggleAutomation: (id) => {
      set((state) => ({
        automations: state.automations.map((entry) =>
          entry.id === id
            ? { ...entry, enabled: !entry.enabled, nextRun: entry.enabled ? '已暂停' : '下一个周期' }
            : entry,
        ),
      }))
      const automation = get().automations.find((entry) => entry.id === id)
      if (automation) get().pushToast(`${automation.name} ${automation.enabled ? '已启用' : '已暂停'}`, 'info')
    },
    addJob: ({ title, agent, detail }) => {
      const now = Date.now()
      const job: Job = {
        id: uid('job'),
        title,
        kind: 'background',
        status: 'queued',
        agent,
        startedAt: now,
        durationSec: 0,
        tokens: 0,
        progress: 0,
        detail,
        sessionId: get().activeSessionId,
        startedLabel: '刚刚',
      }
      set((state) => ({ jobs: [job, ...state.jobs] }))
      get().pushToast('任务已加入本地队列', 'success')
    },
    cancelJob: (id) => {
      set((state) => ({
        jobs: state.jobs.map((entry) =>
          entry.id === id && entry.status === 'running'
            ? { ...entry, status: 'failed', detail: '已手动取消' }
            : entry,
        ),
      }))
      get().pushToast('任务已取消', 'info')
    },
    compactContext: () => {
      const state = get()
      const session = state.sessions.find((entry) => entry.id === state.activeSessionId)
      if (!session) return
      const compacted = Math.round(session.contextUsed * 0.42)
      patchSession(session.id, {
        contextUsed: compacted,
        lastEvent: '上下文已压缩',
      })
      addActivity(session.id, {
        id: uid('ev'),
        ts: Date.now(),
        kind: 'system',
        label: '压缩上下文',
        detail: `${Math.round(session.contextUsed / 1000)}k → ${Math.round(compacted / 1000)}k tokens`,
        status: 'done',
      })
      state.pushToast('上下文已压缩，历史消息保留', 'success')
    },
    revertChanges: () => {
      const state = get()
      const session = state.sessions.find((entry) => entry.id === state.activeSessionId)
      if (!session || session.changes.length === 0) return
      patchSession(session.id, { changes: [], checkpoint: undefined, lastEvent: '变更已还原' })
      state.pushToast('已还原到上一个检查点', 'success')
    },
    createCheckpoint: () => {
      const state = get()
      const session = state.sessions.find((entry) => entry.id === state.activeSessionId)
      if (!session) return
      const checkpoint = `checkpoint-${new Date().toTimeString().slice(0, 5).replace(':', '-')}`
      patchSession(session.id, { checkpoint, lastEvent: `检查点 ${checkpoint}` })
      addActivity(session.id, {
        id: uid('ev'),
        ts: Date.now(),
        kind: 'system',
        label: `创建检查点 ${checkpoint}`,
        status: 'done',
      })
      state.pushToast('检查点已创建', 'success')
    },
    commitChanges: () => {
      const state = get()
      const session = state.sessions.find((entry) => entry.id === state.activeSessionId)
      if (!session || session.changes.length === 0) return
      const count = session.changes.length
      const short = Math.random().toString(16).slice(2, 9)
      patchSession(session.id, {
        changes: [],
        checkpoint: undefined,
        lastEvent: `已提交 ${count} 个文件 · ${short}`,
      })
      addActivity(session.id, {
        id: uid('ev'),
        ts: Date.now(),
        kind: 'system',
        label: `提交变更 · ${short}`,
        detail: `${count} 个文件`,
        status: 'done',
      })
      state.pushToast(`已提交 ${count} 个文件 · ${short}`, 'success')
    },
    runTerminalCommand: (command) => {
      const trimmed = command.trim()
      if (!trimmed) return
      if (trimmed === 'clear') {
        set({ terminalLines: [] })
        return
      }
      const state = get()
      const now = Date.now()
      const input: TerminalLine = { id: uid('tl'), kind: 'input', text: trimmed }
      const outputs: TerminalLine[] = []
      const add = (kind: TerminalLine['kind'], text: string) =>
        outputs.push({ id: uid('tl'), kind, text })

      if (trimmed === 'help') {
        add('output', '可用命令：help, ls [-la], pwd, git status, git diff --stat, npm run check, npm test, cat <file>, open <file>, clear')
      } else if (/^ls(\s|$)/.test(trimmed)) {
        if (trimmed.includes('-l')) {
          add(
            'output',
            'total 8\n' +
              'drwxr-xr-x  1 local  staff   192 Nov 14 10:20 .\n' +
              'drwxr-xr-x  1 local  staff   128 Nov 14 09:45 ..\n' +
              '-rw-r--r--  1 local  staff  1288 Nov 14 10:19 AGENTS.md\n' +
              '-rw-r--r--  1 local  staff  2330 Nov 14 10:19 README.md\n' +
              'drwxr-xr-x  4 local  staff   128 Nov 14 10:15 artifacts\n' +
              'drwxr-xr-x  3 local  staff    96 Nov 14 09:50 docs\n' +
              '-rw-r--r--  1 local  staff   879 Nov 14 09:44 package.json\n' +
              'drwxr-xr-x  6 local  staff   192 Nov 14 10:18 src\n' +
              'drwxr-xr-x  3 local  staff    96 Nov 14 10:17 tests',
          )
        } else {
          add('output', 'AGENTS.md  README.md  artifacts/  docs/  package.json  src/  tests/')
        }
      } else if (trimmed === 'pwd') {
        add('output', 'G:\\work\\harness')
      } else if (trimmed === 'whoami') {
        add('output', 'harness · local user · no sandbox')
      } else if (trimmed === 'git status' || trimmed === 'git status --short') {
        add('output', ' M README.md\n M src/App.tsx\n M src/components/ChatStream.tsx\n M src/components/Composer.tsx\n M src/lib/events.ts\n M src/styles/tokens.css\n?? src/components/RunInspector.tsx')
      } else if (trimmed === 'git diff --stat') {
        add('output', ' 7 files changed, 164 insertions(+), 41 deletions(-)')
      } else if (trimmed.startsWith('npm run check')) {
        add('output', '> harness-web@0.1.0 check\n> tsc --noEmit\n')
        add('success', '✓ 0 errors · 1.24s')
      } else if (trimmed.startsWith('npm test')) {
        add('output', '▶ stream replay\n  ✔ replays only events after the cursor\n  ✔ keeps the cursor monotonic after reconnect\n')
        add('success', '2 passing · 0 failing · 5.0ms')
      } else if (trimmed.startsWith('cat ')) {
        const path = trimmed.slice(4).trim()
        const file = findFile(state.files, path)
        if (!file || file.type === 'dir') {
          add('error', `cat: ${path}: No such file`)
        } else {
          add('output', (file.content ?? '').split('\n').slice(0, 40).join('\n'))
        }
      } else if (trimmed.startsWith('open ')) {
        const path = trimmed.slice(5).trim()
        const file = findFile(state.files, path)
        if (file) {
          state.openFile(path)
          add('success', `已打开 ${path}`)
        } else {
          add('error', `open: ${path}: No such file`)
        }
      } else {
        add('error', `command not found: ${trimmed.split(' ')[0]}`)
      }
      set((current) => ({
        terminalLines: [...current.terminalLines, input, ...outputs, { id: uid('tl'), kind: 'meta', text: '' }],
      }))
      void now
    },
    clearTerminal: () => set({ terminalLines: [] }),
    pushToast: (text, tone = 'info') => {
      const id = uid('toast')
      set((state) => ({ toasts: [...state.toasts, { id, text, tone }] }))
      setTimeout(() => {
        set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) }))
      }, 3600)
    },
    dismissToast: (id) => set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) })),
    resetDemo: () => {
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

function persistWorkspace() {
  const state = useUIStore.getState()
  const snapshot: Persisted = {
    version: 1,
    theme: state.theme,
    accent: state.accent,
    density: state.density,
    motion: state.motion,
    projects: state.projects,
    mcpServers: state.mcpServers,
    skills: state.skills,
    hooks: state.hooks,
    automations: state.automations,
    jobs: state.jobs,
    subAgents: state.subAgents,
    notifications: state.notifications,
    activeProjectId: state.activeProjectId,
    activeSessionId: state.activeSessionId,
    preferences: state.preferences,
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot))
  } catch {
    // Quota errors are non-fatal for the demo workspace.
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
