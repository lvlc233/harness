import { lazy, Suspense, useEffect } from 'react'
import { Rail } from './components/shell/Rail'
import { Sidebar } from './components/shell/Sidebar'
import { TopBar } from './components/shell/TopBar'
import { StatusBar } from './components/shell/StatusBar'
import { ToastStack } from './components/shell/ToastStack'
import { ChatView } from './components/chat/ChatView'
import { Inspector } from './components/inspector/Inspector'
import { useUIStore } from './lib/store'
import { hasOpenModal } from './components/ui/Modal'

const FilesView = lazy(() => import('./components/views/FilesView').then((module) => ({ default: module.FilesView })))
const TasksView = lazy(() => import('./components/views/TasksView').then((module) => ({ default: module.TasksView })))
const InsightsView = lazy(() => import('./components/views/InsightsView').then((module) => ({ default: module.InsightsView })))
const ExtensionsView = lazy(() => import('./components/views/ExtensionsView').then((module) => ({ default: module.ExtensionsView })))
const CommandPalette = lazy(() => import('./components/overlays/CommandPalette').then((module) => ({ default: module.CommandPalette })))
const SettingsModal = lazy(() => import('./components/overlays/SettingsModal').then((module) => ({ default: module.SettingsModal })))
const TerminalPanel = lazy(() => import('./components/overlays/TerminalPanel').then((module) => ({ default: module.TerminalPanel })))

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
      const target = event.target as HTMLElement | null
      const typing = Boolean(target?.closest?.('input, textarea, select, button, [contenteditable="true"]'))
      if (
        event.key === 'Enter' &&
        !event.shiftKey &&
        !meta &&
        !event.altKey &&
        !typing &&
        !hasOpenModal() &&
        !state.paletteOpen &&
        !state.settingsOpen &&
        !state.notificationsOpen
      ) {
        const session = state.sessions.find((entry) => entry.id === state.activeSessionId)
        const pending = session?.messages.find(
          (item) => item.kind === 'approval' && item.approval.status === 'pending',
        )
        if (pending && pending.kind === 'approval') {
          event.preventDefault()
          state.respondApproval(pending.approval.id, 'approved')
          return
        }
      }
      if (meta && key === 'k') {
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
        event.preventDefault()
        state.toggleSidebar()
        return
      }
      if (meta && key === 'f') {
        event.preventDefault()
        state.setSidebarOpen(true)
        window.setTimeout(() => {
          const input = document.getElementById('sidebar-search-input') as HTMLInputElement | null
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
      if (meta && event.key === '`') {
        event.preventDefault()
        state.toggleTerminal()
        return
      }
      if (meta && key === 'j') {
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
      if (event.altKey && !meta && ['1', '2', '3', '4'].includes(event.key)) {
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
        if (!overlaysOpen && window.innerWidth <= 960 && state.sidebarOpen) {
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
  }, [])

  return (
    <div className="app-shell" data-sidebar={sidebarOpen}>
      <a className="skip-link" href="#main-content">
        跳到主内容
      </a>
      <Rail />
      <Sidebar />
      {sidebarOpen && <div className="sidebar-scrim" onClick={() => useUIStore.getState().setSidebarOpen(false)} />}
      <div className="main" id="main-content" tabIndex={-1}>
        <TopBar />
        <div className="main-body">
          <div className="workspace">
            <div className="stage">
              <div className="stage-view" key={view}>
                {view === 'chat' ? (
                  <ChatView />
                ) : (
                  <Suspense fallback={<ViewFallback />}>
                    {view === 'files' && <FilesView />}
                    {view === 'tasks' && <TasksView />}
                    {view === 'insights' && <InsightsView />}
                    {view === 'extensions' && <ExtensionsView />}
                  </Suspense>
                )}
              </div>
            </div>
            {view === 'chat' && inspectorOpen && <Inspector />}
          </div>
          {terminalOpen && (
            <Suspense fallback={null}>
              <TerminalPanel />
            </Suspense>
          )}
        </div>
        <StatusBar />
      </div>
      <ToastStack />
      {paletteOpen && (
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
