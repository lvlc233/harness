import { lazy, Suspense, useEffect, useState } from 'react'
import { Rail } from './components/shell/Rail'
import { TopBar } from './components/shell/TopBar'
import { StatusBar } from './components/shell/StatusBar'
import { ToastStack } from './components/shell/ToastStack'
import { ChatView } from './components/chat/ChatView'
import { Inspector } from './components/inspector/Inspector'
import { findProjectWorkspace, useUIStore } from './lib/store'
import { hasOpenModal } from './components/ui/Modal'
import {
  createWorkbench,
  defaultWorkbenchDefinition,
  getSelectedWorkbenchId,
  listWorkbenches,
  projectWorkbenchDefinition,
  setSelectedWorkbenchId,
  WORKBENCH_DEFINITIONS,
  type WorkbenchDefinition,
  type WorkbenchInstance,
} from './lib/workbench'

const FilesView = lazy(() => import('./components/views/FilesView').then((module) => ({ default: module.FilesView })))
const TasksView = lazy(() => import('./components/views/TasksView').then((module) => ({ default: module.TasksView })))
const InsightsView = lazy(() => import('./components/views/InsightsView').then((module) => ({ default: module.InsightsView })))
const ExtensionsView = lazy(() => import('./components/views/ExtensionsView').then((module) => ({ default: module.ExtensionsView })))
const CommandPalette = lazy(() => import('./components/overlays/CommandPalette').then((module) => ({ default: module.CommandPalette })))
const SettingsModal = lazy(() => import('./components/overlays/SettingsModal').then((module) => ({ default: module.SettingsModal })))
const TerminalPanel = lazy(() => import('./components/overlays/TerminalPanel').then((module) => ({ default: module.TerminalPanel })))

const stageViews = { files: FilesView, tasks: TasksView, insights: InsightsView, extensions: ExtensionsView }

function projectForWorkbench(instance: WorkbenchInstance) {
  const { projects, workspaces } = useUIStore.getState()
  return projects.find((project) => project.id === instance.workspaceId &&
    findProjectWorkspace(project, workspaces)?.id === instance.workspaceId) ??
    projects.find((project) => findProjectWorkspace(project, workspaces)?.id === instance.workspaceId)
}

function ViewFallback() {
  return (
    <div className="view-loading">
      <span className="view-loading-spinner" />
      <span>载入视图…</span>
    </div>
  )
}

export function App() {
  const theme = useUIStore((state) => state.theme)
  const accent = useUIStore((state) => state.accent)
  const density = useUIStore((state) => state.density)
  const motion = useUIStore((state) => state.motion)
  const view = useUIStore((state) => state.view)
  const sidebarOpen = useUIStore((state) => state.sidebarOpen)
  const inspectorOpen = useUIStore((state) => state.inspectorOpen)
  const terminalOpen = useUIStore((state) => state.terminalOpen)
  const paletteOpen = useUIStore((state) => state.paletteOpen)
  const settingsOpen = useUIStore((state) => state.settingsOpen)
  const projects = useUIStore((state) => state.projects)
  const workspaces = useUIStore((state) => state.workspaces)
  const activeProjectId = useUIStore((state) => state.activeProjectId)
  const serviceStatus = useUIStore((state) => state.service.status)
  const [workbenches, setWorkbenches] = useState<WorkbenchInstance[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [creatingWorkbench, setCreatingWorkbench] = useState(false)
  const [workbenchesLoaded, setWorkbenchesLoaded] = useState(false)

  const activeProject = projects.find((project) => project.id === activeProjectId)
  const boundWorkspace = activeProject && findProjectWorkspace(activeProject, workspaces)
  const selectedWorkbench = workbenches.find((instance) => instance.id === selectedId)
  const activeWorkbench = selectedWorkbench?.workspaceId === boundWorkspace?.id ? selectedWorkbench : undefined
  const definition: WorkbenchDefinition = activeWorkbench ? WORKBENCH_DEFINITIONS[activeWorkbench.definitionId] : defaultWorkbenchDefinition
  const useDefaultViews = !activeWorkbench
  const stageView = useDefaultViews ? view : definition.main
  const StageView = stageView === 'chat' ? null : stageViews[stageView]
  const showSidePanel = inspectorOpen && (!useDefaultViews || stageView === 'chat')

  function openWorkbench(instance?: WorkbenchInstance) {
    const state = useUIStore.getState()
    if (instance) {
      const project = projectForWorkbench(instance)
      if (!project) {
        state.pushToast('无法打开 Harness。请检查项目绑定。', 'error')
        return
      }
      if (project.id !== state.activeProjectId) state.setActiveProject(project.id)
      state.setInspectorOpen(window.innerWidth > 1240)
    }
    state.setView('chat')
    const id = instance?.id ?? null
    setSelectedId(id)
    setSelectedWorkbenchId(id)
  }

  async function newWorkbench() {
    if (!activeProject || !boundWorkspace) return
    const projectId = activeProject.id
    setCreatingWorkbench(true)
    try {
      const instance = await createWorkbench({
        definitionId: projectWorkbenchDefinition.id,
        workspaceId: boundWorkspace.id,
        name: `${activeProject.name} · ${projectWorkbenchDefinition.name}`,
      })
      setWorkbenches((current) => [...current, instance])
      if (useUIStore.getState().activeProjectId === projectId) openWorkbench(instance)
    } catch (error) {
      useUIStore.getState().pushToast(error instanceof Error ? error.message : '无法新建 Harness', 'error')
    } finally {
      setCreatingWorkbench(false)
    }
  }

  useEffect(() => {
    if (serviceStatus !== 'connected') return
    const controller = new AbortController()
    void listWorkbenches(controller.signal).then((instances) => {
      if (controller.signal.aborted) return
      setWorkbenches(instances)
      setWorkbenchesLoaded(true)
      const instance = instances.find((entry) => entry.id === getSelectedWorkbenchId())
      if (instance) openWorkbench(instance)
    }).catch(() => {
      if (!controller.signal.aborted) useUIStore.getState().pushToast('无法加载已保存的 Harness', 'error')
    })
    return () => controller.abort()
  }, [serviceStatus])

  useEffect(() => {
    if (selectedWorkbench && !activeWorkbench) {
      setSelectedId(null)
      setSelectedWorkbenchId(null)
    }
  }, [selectedWorkbench, activeWorkbench])

  useEffect(() => {
    if (!activeWorkbench || view === definition.main) return
    const state = useUIStore.getState()
    if (view === 'files' && definition.side === 'files') state.setInspectorOpen(true)
    state.setView(definition.main)
  }, [activeWorkbench, definition.main, definition.side, view])

  useEffect(() => {
    const root = document.documentElement
    root.dataset.theme = theme
    root.dataset.accent = accent
    root.dataset.density = density
    root.dataset.motion = motion ? 'full' : 'reduced'
    root.style.colorScheme = theme
  }, [theme, accent, density, motion])

  useEffect(() => {
    if (window.innerWidth <= 960) {
      useUIStore.getState().setSidebarOpen(false)
    }
    if (window.innerWidth <= 1240) {
      useUIStore.getState().setInspectorOpen(false)
    }
  }, [])

  useEffect(() => {
    void useUIStore.getState().connectHarness()
  }, [])

  useEffect(() => {
    let lastEscapeAt = 0
    const onKeyDown = (event: KeyboardEvent) => {
      const meta = event.metaKey || event.ctrlKey
      const key = event.key.toLowerCase()
      const state = useUIStore.getState()
      if (meta && key === 'k' && useDefaultViews) {
        event.preventDefault()
        state.setPaletteOpen(!state.paletteOpen)
        return
      }
      if (meta && key === 'n') {
        event.preventDefault()
        state.createSession()
        return
      }
      if (meta && key === 'b') {
        // 会话栏只属于 chat 视图；收起/展开入口也只在会话栏头部。
        if (state.view !== 'chat') return
        event.preventDefault()
        state.toggleSidebar()
        return
      }
      if (meta && key === 'f') {
        event.preventDefault()
        if (state.view !== 'chat') state.setView('chat')
        state.setSidebarOpen(true)
        window.setTimeout(() => {
          const input = document.getElementById('session-search-input') as HTMLInputElement | null
          input?.focus()
          input?.select()
        }, 30)
        return
      }
      if (meta && event.key === ',') {
        event.preventDefault()
        state.setSettingsOpen(true)
        return
      }
      if (meta && event.key === '`' && definition.bottom === 'terminal') {
        event.preventDefault()
        state.toggleTerminal()
        return
      }
      if (meta && key === 'j' && definition.bottom === 'terminal') {
        event.preventDefault()
        state.toggleTerminal()
        return
      }
      if (meta && event.key === 'ArrowDown') {
        event.preventDefault()
        const scroll = document.querySelector('.chat-scroll')
        scroll?.scrollTo({ top: scroll.scrollHeight, behavior: 'smooth' })
        return
      }
      if (useDefaultViews && event.altKey && !meta && ['1', '2', '3', '4'].includes(event.key)) {
        if (state.view === 'chat') {
          event.preventDefault()
          const tabs = ['activity', 'files', 'changes', 'context'] as const
          state.setInspectorTab(tabs[Number(event.key) - 1])
        }
        return
      }
      if (event.key === 'Escape') {
        if (hasOpenModal()) return
        const now = Date.now()
        const session = state.sessions.find((entry) => entry.id === state.activeSessionId)
        const overlaysOpen = state.paletteOpen || state.settingsOpen || state.notificationsOpen
        if (!overlaysOpen && window.innerWidth <= 1240 && state.inspectorOpen) {
          event.preventDefault()
          state.setInspectorOpen(false)
          return
        }
        if (!overlaysOpen && state.view === 'chat' && window.innerWidth <= 960 && state.sidebarOpen) {
          event.preventDefault()
          state.setSidebarOpen(false)
          return
        }
        if (!overlaysOpen && now - lastEscapeAt < 650 && session?.status === 'running') {
          event.preventDefault()
          state.stopRun(session.id)
          lastEscapeAt = 0
          return
        }
        lastEscapeAt = now
        if (overlaysOpen) {
          event.preventDefault()
          state.setPaletteOpen(false)
          state.setSettingsOpen(false)
          state.setNotificationsOpen(false)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [definition.bottom, useDefaultViews])

  return (
    <div className="app-shell" data-panel={stageView === 'chat' && sidebarOpen}>
      <a className="skip-link" href="#main-content">
        跳到主内容
      </a>
      <Rail showDefaultViews={useDefaultViews} />
      <div className="main" id="main-content" tabIndex={-1}>
        <TopBar showDefaultViews={useDefaultViews} sidePanel={definition.side} showTerminal={definition.bottom === 'terminal'}>
          <div className="workbench-controls">
            <select
              aria-label="切换 Harness"
              value={activeWorkbench?.id ?? ''}
              disabled={!workbenchesLoaded || creatingWorkbench}
              onChange={(event) => openWorkbench(workbenches.find((instance) => instance.id === event.target.value))}
            >
              <option value="">默认会话</option>
              {workbenches.map((instance) => <option key={instance.id} value={instance.id}>{instance.name}</option>)}
            </select>
            <button
              className="tasks-pill workbench-create"
              type="button"
              disabled={!workbenchesLoaded || serviceStatus !== 'connected' || !boundWorkspace || creatingWorkbench}
              title={boundWorkspace ? undefined : '请先选择已绑定的工作区'}
              onClick={() => void newWorkbench()}
            >
              {creatingWorkbench ? '创建中…' : '新建 Harness'}
            </button>
          </div>
        </TopBar>
        <div className="main-body">
          <div className="workspace">
            <div className="stage">
              <div className="stage-view" key={stageView}>
                <Suspense fallback={<ViewFallback />}>
                  {StageView ? <StageView /> : <ChatView showDemoFeatures={useDefaultViews} />}
                </Suspense>
              </div>
            </div>
            {showSidePanel && definition.side === 'inspector' && <Inspector />}
            {showSidePanel && definition.side === 'files' && (
              <aside className="inspector" aria-label="项目文件">
                <Suspense fallback={<ViewFallback />}>
                  <FilesView embedded />
                </Suspense>
              </aside>
            )}
          </div>
          {definition.bottom === 'terminal' && terminalOpen && (
            <Suspense fallback={null}>
              <TerminalPanel />
            </Suspense>
          )}
        </div>
        <StatusBar showDefaultViews={useDefaultViews} />
      </div>
      <ToastStack />
      {useDefaultViews && paletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette />
        </Suspense>
      )}
      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsModal />
        </Suspense>
      )}
    </div>
  )
}
