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
  Plan,
  Preferences,
} from '../types'
import {
  activitySeed,
  automationSeed,
  contextSeed,
  fileTreeSeed,
  hookSeed,
  jobSeed,
  mcpSeed,
  modelSeed,
  notificationSeed,
  projectSeed,
  sessionSeed,
  skillSeed,
  subAgentSeed,
  terminalSeed,
  usageSeed,
} from '../seed'
import { downloadText, findFile, uid } from './format'
import { startDemoRun, type SimPort } from './simulator'

const STORAGE_KEY = 'harness.workspace.v1'

interface Persisted {
  version: number
  theme: ThemeMode
  accent: AccentName
  density: Density
  motion: boolean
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
  fileQuery: string
  composerDraft: string
  composerAttachments: Attachment[]
  composerMentions: Mention[]
  planMode: boolean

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
  forkSession: (sessionId: string) => void
  exportSession: (sessionId: string) => void
  sendMessage: (text?: string) => void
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
  openFile: (path: string) => void
  closeFile: (path: string) => void
  setActiveFile: (path: string) => void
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

const runControls = new Map<string, { cancelled: boolean }>()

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

const sanitizedSessions: Session[] = (saved?.sessions ?? sessionSeed).map((session) => ({
  ...session,
  status: session.status === 'running' ? 'idle' : session.status,
  messages: (session.messages ?? []).map((item) => {
    if (item.kind === 'assistant') return { ...item, streaming: false }
    if (item.kind === 'tool' && item.tool.status === 'running') {
      return {
        ...item,
        tool: { ...item.tool, status: 'error' as const, meta: '上次运行已中断', progress: 0 },
      }
    }
    return item
  }),
}))

function seedActivityFor(session: Session): ActivityEvent[] {
  const events: ActivityEvent[] = []
  if (session.messages.length === 0) return events
  events.push({
    id: `${session.id}-start`,
    ts: session.createdAt,
    kind: 'run',
    label: '会话开始',
    status: 'done',
  })
  for (const item of session.messages) {
    if (item.kind === 'tool') {
      events.push({
        id: `${session.id}-${item.id}`,
        ts: item.tool.startedAt,
        kind: item.tool.kind === 'subagent' ? 'subagent' : 'tool',
        label: `${item.tool.label}${item.tool.target ? ` · ${item.tool.target}` : ''}`,
        durationMs: item.tool.endedAt ? item.tool.endedAt - item.tool.startedAt : undefined,
        status:
          item.tool.status === 'running'
            ? 'running'
            : item.tool.status === 'error'
              ? 'error'
              : 'done',
      })
    } else if (item.kind === 'approval') {
      events.push({
        id: `${session.id}-${item.id}`,
        ts: item.ts,
        kind: 'approval',
        label:
          item.approval.status === 'pending'
            ? `等待批准 · ${item.approval.command}`
            : `${item.approval.status === 'denied' ? '拒绝' : '批准'} · ${item.approval.command}`,
        status:
          item.approval.status === 'pending'
            ? 'waiting'
            : item.approval.status === 'denied'
              ? 'error'
              : 'done',
      })
    } else if (item.kind === 'plan') {
      events.push({
        id: `${session.id}-${item.id}`,
        ts: item.ts,
        kind: 'plan',
        label: `生成计划 · ${item.plan.title}`,
        status: 'done',
      })
    } else if (item.kind === 'notice') {
      events.push({
        id: `${session.id}-${item.id}`,
        ts: item.ts,
        kind: 'system',
        label: item.text,
        status: 'done',
      })
    }
  }
  return events
}

const seedActivity = {
  s1: activitySeed,
  ...Object.fromEntries(
    sessionSeed
      .filter((session) => session.id !== 's1')
      .map((session) => [session.id, seedActivityFor(session)]),
  ),
} as Record<string, ActivityEvent[]>

const initialActiveSession =
  savedPreferences.restoreSession &&
  saved?.activeSessionId &&
  sanitizedSessions.some((session) => session.id === saved.activeSessionId)
    ? saved.activeSessionId
    : (sanitizedSessions.find((session) => session.id === 's1') ?? sanitizedSessions[0]).id
const initialActiveProject =
  saved?.activeProjectId && (saved?.projects ?? projectSeed).some((project) => project.id === saved.activeProjectId)
    ? saved.activeProjectId
    : (sanitizedSessions.find((session) => session.id === initialActiveSession)?.projectId ?? 'harness')

function makeSession(projectId: string, model: ModelInfo | undefined): Session {
  const now = Date.now()
  return {
    id: uid('s'),
    projectId,
    title: '新会话',
    createdAt: now,
    updatedAt: now,
    pinned: false,
    status: 'idle',
    messages: [],
    changes: [],
    model: model?.id ?? 'deepseek-v4.1-flash',
    effort: 'high',
    permission: 'ask',
    tokens: { input: 0, output: 0 },
    contextUsed: 0,
    contextWindow: model?.context ?? 200000,
    lastEvent: '新会话',
  }
}

function updatePlanMessage(session: Session, plan: Plan): Session {
  return {
    ...session,
    plan,
    messages: session.messages.map((item) =>
      item.kind === 'plan' && item.plan.id === plan.id ? { ...item, plan } : item,
    ),
  }
}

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

  const port: SimPort = {
    getSession: (sessionId) => get().sessions.find((session) => session.id === sessionId),
    appendItem: (sessionId, item) => {
      set((state) => ({
        sessions: state.sessions.map((session) =>
          session.id === sessionId
            ? { ...session, updatedAt: Date.now(), messages: [...session.messages, item] }
            : session,
        ),
      }))
      return item.id
    },
    updateItem: (sessionId, itemId, updater) => {
      set((state) => ({
        sessions: state.sessions.map((session) =>
          session.id === sessionId
            ? {
                ...session,
                updatedAt: Date.now(),
                messages: session.messages.map((item) => (item.id === itemId ? updater(item) : item)),
              }
            : session,
        ),
      }))
    },
    patchSession,
    setPlan: (sessionId, plan) => {
      set((state) => ({
        sessions: state.sessions.map((session) =>
          session.id === sessionId ? updatePlanMessage({ ...session, updatedAt: Date.now() }, plan) : session,
        ),
      }))
    },
    addChange: (sessionId, change) => {
      set((state) => ({
        sessions: state.sessions.map((session) => {
          if (session.id !== sessionId) return session
          const exists = session.changes.some((entry) => entry.path === change.path)
          const changes = exists
            ? session.changes.map((entry) => (entry.path === change.path ? change : entry))
            : [...session.changes, change]
          return { ...session, changes, updatedAt: Date.now() }
        }),
      }))
    },
    addActivity,
    updateActivity: (sessionId, eventId, patch) => {
      set((state) => ({
        activityBySession: {
          ...state.activityBySession,
          [sessionId]: (state.activityBySession[sessionId] ?? []).map((event) =>
            event.id === eventId ? { ...event, ...patch } : event,
          ),
        },
      }))
    },
    pushNotification,
    toast: (text, tone = 'info') => get().pushToast(text, tone),
    finishRun: (sessionId) => {
      runControls.delete(sessionId)
      patchSession(sessionId, { status: 'idle', runStartedAt: undefined })
    },
    isCancelled: (sessionId) => runControls.get(sessionId)?.cancelled === true,
  }

  const continueSeededApproval = (approvalId: string, decision: 'approved' | 'denied' | 'always') => {
    if (approvalId !== 'ap-s2') return
    setTimeout(() => {
      const session = get().sessions.find((entry) => entry.id === 's2')
      if (!session) return
      const now = Date.now()
      if (decision === 'denied') {
        set((state) => ({
          sessions: state.sessions.map((entry) =>
            entry.id === 's2'
              ? {
                  ...entry,
                  status: 'idle',
                  lastEvent: '测试被拒绝 · 变更未验证',
                  updatedAt: now,
                  messages: [
                    ...entry.messages,
                    {
                      kind: 'assistant',
                      id: uid('msg'),
                      ts: now,
                      text: '测试没有运行。游标修复已经写入，但这条变更仍然标记为「未验证」。需要时再让我跑一次。',
                      model: entry.model,
                    },
                    {
                      kind: 'notice',
                      id: uid('msg'),
                      ts: now,
                      text: '变更未验证 · 测试命令被拒绝',
                      tone: 'warning',
                    },
                  ],
                }
              : entry,
          ),
        }))
        addActivity('s2', {
          id: uid('ev'),
          ts: now,
          kind: 'approval',
          label: '拒绝 · npm test',
          status: 'error',
        })
        return
      }

      const tool = {
        id: uid('tool'),
        kind: 'bash' as const,
        label: '运行测试',
        target: 'npm test -- tests/stream.test.ts',
        status: 'done' as const,
        startedAt: now - 2040,
        endedAt: now,
        input: '$ npm test -- tests/stream.test.ts',
        output: '▶ stream replay\n  ✔ replays only events after the cursor (3.2ms)\n  ✔ keeps the cursor monotonic after reconnect (1.8ms)\n\n2 passing · 0 failing · 5.0ms',
        meta: decision === 'always' ? '始终允许' : '已批准',
      }
      set((state) => ({
        sessions: state.sessions.map((entry) => {
          if (entry.id !== 's2') return entry
          const plan = entry.plan
            ? {
                ...entry.plan,
                steps: entry.plan.steps.map((step) =>
                  step.id === 'r4' ? { ...step, status: 'done' as const } : step,
                ),
              }
            : undefined
          const next = plan ? updatePlanMessage(entry, plan) : entry
          return {
            ...next,
            status: 'idle',
            lastEvent: '测试通过 · 2 个文件',
            updatedAt: now,
            tokens: { input: next.tokens.input + 2640, output: next.tokens.output + 980 },
            contextUsed: Math.min(next.contextWindow - 1600, next.contextUsed + 4200),
            messages: [
              ...next.messages,
              { kind: 'tool', id: uid('msg'), ts: now, tool },
              {
                kind: 'assistant',
                id: uid('msg'),
                ts: now,
                text: '测试通过。重放游标现在按事件序号推进，旧记录走兼容回退；断线重连不会再把最后一个事件补发两次。',
                model: next.model,
              },
              {
                kind: 'notice',
                id: uid('msg'),
                ts: now,
                text: '2 条测试通过 · 变更已验证 · 检查点 checkpoint-14-21',
                tone: 'success',
              },
            ],
          }
        }),
      }))
      addActivity('s2', {
        id: uid('ev'),
        ts: now,
        kind: 'run',
        label: '本轮完成',
        detail: '2 条测试通过',
        status: 'done',
      })
      get().pushToast('测试通过，变更已验证', 'success')
    }, 650)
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
    sessions: sanitizedSessions,
    models: saved?.models ?? modelSeed,
    mcpServers: saved?.mcpServers ?? mcpSeed,
    skills: saved?.skills ?? skillSeed,
    hooks: saved?.hooks ?? hookSeed,
    automations: saved?.automations ?? automationSeed,
    jobs: saved?.jobs ?? jobSeed,
    subAgents: saved?.subAgents ?? subAgentSeed,
    notifications: saved?.notifications ?? notificationSeed,
    activityBySession: { ...seedActivity, ...(saved?.activityBySession ?? {}) },
    files: fileTreeSeed,
    terminalLines: terminalSeed,
    usage: seededUsage,
    openFiles: ['src/components/Composer.tsx', 'src/lib/events.ts'],
    activeFile: 'src/components/Composer.tsx',
    fileQuery: '',
    composerDraft: '',
    composerAttachments: [],
    composerMentions: [],
    planMode: false,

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
      if (latest) {
        set({ activeSessionId: latest.id, view: 'chat' })
      } else {
        get().createSession(projectId)
      }
    },
    setActiveSession: (sessionId) => {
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
      const model = state.models.find((entry) => entry.isDefault) ?? state.models[0]
      const session = makeSession(targetProject, model)
      set((current) => ({
        sessions: [session, ...current.sessions],
        activeSessionId: session.id,
        activeProjectId: targetProject,
        view: 'chat',
        sidebarOpen: window.innerWidth <= 960 ? false : state.sidebarOpen,
      }))
    },
    deleteSession: (sessionId) => {
      const state = get()
      const remaining = state.sessions.filter((session) => session.id !== sessionId)
      if (remaining.length === 0) return
      const next = remaining
        .filter((session) => session.projectId === state.activeProjectId)
        .sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? remaining[0]
      set({
        sessions: remaining,
        activeSessionId: state.activeSessionId === sessionId ? next.id : state.activeSessionId,
        activeProjectId: state.activeSessionId === sessionId ? next.projectId : state.activeProjectId,
      })
      state.pushToast('会话已删除', 'info')
    },
    renameSession: (sessionId, title) => {
      const clean = title.trim()
      if (!clean) return
      patchSession(sessionId, { title: clean })
    },
    togglePin: (sessionId) => {
      set((state) => ({
        sessions: state.sessions.map((session) =>
          session.id === sessionId ? { ...session, pinned: !session.pinned } : session,
        ),
      }))
    },
    forkSession: (sessionId) => {
      const source = get().sessions.find((session) => session.id === sessionId)
      if (!source) return
      const clone: Session = {
        ...structuredClone(source),
        id: uid('s'),
        title: `${source.title} · 分支`,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        pinned: false,
        status: 'idle',
        unread: false,
      }
      set((state) => ({
        sessions: [clone, ...state.sessions],
        activeSessionId: clone.id,
        activeProjectId: clone.projectId,
        view: 'chat',
      }))
      get().pushToast('已从当前消息位置创建分支', 'success')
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
      const session = state.sessions.find((entry) => entry.id === state.activeSessionId)
      if (!session) return
      if (session.status === 'running') {
        state.pushToast('当前运行还未结束，请先停止', 'warning')
        return
      }
      if (session.status === 'waiting') {
        state.pushToast('先处理待批准的请求，再继续', 'warning')
        return
      }
      const raw = (text ?? state.composerDraft).trim()
      const attachments = state.composerAttachments
      const mentions = state.composerMentions
      if (!raw && attachments.length === 0) return
      const prompt =
        raw ||
        `请查看附件：${attachments.map((attachment) => attachment.name).join('、')}。`

      set((current) => ({
        sessions: current.sessions.map((entry) =>
          entry.id === session.id
            ? {
                ...entry,
                title: entry.messages.length === 0 ? deriveTitle(prompt) : entry.title,
                messages: [
                  ...entry.messages,
                  {
                    kind: 'user',
                    id: uid('msg'),
                    ts: Date.now(),
                    text: prompt,
                    attachments: attachments.length > 0 ? attachments : undefined,
                    mentions: mentions.length > 0 ? mentions : undefined,
                  },
                ],
                status: 'running',
                updatedAt: Date.now(),
                runStartedAt: Date.now(),
                lastEvent: '正在分析请求',
              }
            : entry,
        ),
        composerDraft: '',
        composerAttachments: [],
        composerMentions: [],
        view: 'chat',
      }))

      runControls.set(session.id, { cancelled: false })
      const live = get().sessions.find((entry) => entry.id === session.id)
      if (live) startDemoRun(port, session.id, prompt, state.planMode && state.preferences.confirmPlan)
    },
    stopRun: (sessionId) => {
      const state = get()
      const id = sessionId ?? state.activeSessionId
      const control = runControls.get(id)
      if (control) control.cancelled = true
      else runControls.set(id, { cancelled: true })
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
                text: '运行已停止 · 已产生的变更保留在工作区',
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
      for (const session of state.sessions) {
        const item = session.messages.find(
          (entry): entry is Extract<ChatItem, { kind: 'approval' }> =>
            entry.kind === 'approval' && entry.approval.id === approvalId,
        )
        if (item) {
          sessionId = session.id
          break
        }
      }
      if (!sessionId) return
      const now = Date.now()
      set((current) => ({
        sessions: current.sessions.map((session) =>
          session.id === sessionId
            ? {
                ...session,
                messages: session.messages.map((item) =>
                  item.kind === 'approval' && item.approval.id === approvalId
                    ? {
                        ...item,
                        approval: {
                          ...item.approval,
                          status: decision,
                          resolvedAt: now,
                        },
                      }
                    : item,
                ),
              }
            : session,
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
        const session = get().sessions.find((entry) => entry.id === sessionId)
        const item = session?.messages.find(
          (entry): entry is Extract<ChatItem, { kind: 'approval' }> =>
            entry.kind === 'approval' && entry.approval.id === approvalId,
        )
        if (session && item?.approval.command) {
          patchSession(session.id, {
            autoApproved: [...new Set([...(session.autoApproved ?? []), item.approval.command])],
          })
        }
        get().pushToast('已允许，并记住这类操作', 'success')
      } else if (decision === 'denied') {
        get().pushToast('已拒绝该操作', 'info')
      } else {
        get().pushToast('已允许本次操作', 'success')
      }
      if (!runControls.has(sessionId)) {
        continueSeededApproval(approvalId, decision)
      }
    },
    answerQuestion: (questionId, answers) => {
      const state = get()
      let sessionId: string | undefined
      for (const session of state.sessions) {
        const found = session.messages.some(
          (item) => item.kind === 'question' && item.question.id === questionId,
        )
        if (found) {
          sessionId = session.id
          break
        }
      }
      if (!sessionId) return
      set((current) => ({
        sessions: current.sessions.map((session) =>
          session.id === sessionId
            ? {
                ...session,
                messages: session.messages.map((item) =>
                  item.kind === 'question' && item.question.id === questionId
                    ? { ...item, question: { ...item.question, status: 'answered', answer: answers } }
                    : item,
                ),
                updatedAt: Date.now(),
              }
            : session,
        ),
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
      const model = get().models.find((entry) => entry.id === modelId)
      patchSession(get().activeSessionId, {
        model: modelId,
        contextWindow: model?.context ?? get().sessions.find((entry) => entry.id === get().activeSessionId)?.contextWindow,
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
    setEffort: (effort) => patchSession(get().activeSessionId, { effort }),
    setPermission: (permission) => patchSession(get().activeSessionId, { permission }),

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
    openFile: (path) => {
      set((state) => ({
        view: 'files',
        openFiles: state.openFiles.includes(path)
          ? state.openFiles
          : [...state.openFiles, path].slice(-8),
        activeFile: path,
        paletteOpen: false,
      }))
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
    setActiveFile: (path) => set({ activeFile: path, view: 'files' }),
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
    sessions: state.sessions,
    models: state.models,
    mcpServers: state.mcpServers,
    skills: state.skills,
    hooks: state.hooks,
    automations: state.automations,
    jobs: state.jobs,
    subAgents: state.subAgents,
    notifications: state.notifications,
    activityBySession: state.activityBySession,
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
  if (session.id === 's1') return contextSeed
  const scale = session.contextUsed / contextSeed.reduce((total, segment) => total + segment.tokens, 0)
  return contextSeed.map((segment) => ({
    ...segment,
    tokens: Math.round(segment.tokens * scale),
  }))
}
