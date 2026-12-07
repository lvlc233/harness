import { Suspense, useEffect } from 'react'
import { Rail, StatusBar, ToastStack, TopBar } from '@new-harness/client-ui-shell'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { hasOpenModal } from '@new-harness/client-ui-kit/Modal'
import type { WorkbenchShortcut } from '@new-harness/client-ui-core/workbench'
import { UiSlot } from '../ui/UiSlot'
import { useUiRows } from '../ui/useUiRows'
import { useWorkbench } from '../ui/useWorkbench'
import { projectWorkbench } from '../ui/workbench'

/** 还没有投影（读取中/读取失败）时的中性工作台：只装配宿主级入口。 */
const NEUTRAL_WORKBENCH = projectWorkbench(undefined)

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
  const paletteOpen = useUIStore((state) => state.paletteOpen)
  const settingsOpen = useUIStore((state) => state.settingsOpen)
  const rows = useUiRows()
  const { projection, error } = useWorkbench()

  // 投影换了（切换会话、首屏选模式）以后，旧视图可能不再成立：直接落回主视图，
  // 不把上一个会话的页面留在新工作台里。
  useEffect(() => {
    if (projection === undefined) return
    const state = useUIStore.getState()
    if (!projection.views.includes(state.view)) state.setView(projection.views[0])
  }, [projection])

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
    if (projection === undefined) return
    const shortcuts = projection.shortcuts
    const allowed = (id: WorkbenchShortcut) => shortcuts.includes(id)
    let lastEscapeAt = 0
    const onKeyDown = (event: KeyboardEvent) => {
      const meta = event.metaKey || event.ctrlKey
      const key = event.key.toLowerCase()
      const state = useUIStore.getState()
      if (meta && key === 'k' && allowed('palette')) {
        event.preventDefault()
        state.setPaletteOpen(!state.paletteOpen)
        return
      }
      if (meta && key === 'n' && allowed('newSession')) {
        event.preventDefault()
        state.createSession()
        return
      }
      if (meta && key === 'b' && allowed('sidebar')) {
        // 会话栏只属于 chat 视图；收起/展开入口也只在会话栏头部。
        if (state.view !== 'chat') return
        event.preventDefault()
        state.toggleSidebar()
        return
      }
      if (meta && key === 'f' && allowed('search')) {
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
      if (meta && event.key === ',' && allowed('settings')) {
        event.preventDefault()
        state.setSettingsOpen(true)
        return
      }
      if (meta && event.key === 'ArrowDown' && allowed('latest')) {
        event.preventDefault()
        const scroll = document.querySelector('.chat-scroll')
        scroll?.scrollTo({ top: scroll.scrollHeight, behavior: 'smooth' })
        return
      }
      if (allowed('inspectorTabs') && event.altKey && !meta && ['1', '2', '3', '4'].includes(event.key)) {
        if (state.view === 'chat') {
          const tabs = ['activity', 'files', 'changes', 'context'] as const
          const target = tabs[Number(event.key) - 1]
          if (target !== undefined && projection.inspectorTabs.includes(target)) {
            event.preventDefault()
            state.setInspectorTab(target)
          }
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
        if (!overlaysOpen && now - lastEscapeAt < 650 && session?.status === 'running' && allowed('stopRun')) {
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
  }, [projection])

  // 模式契约是工作台形状的唯一来源：读不到就显式报错，不拿默认模式冒充。
  // 但错误不能独占整页：外框（rail、顶栏、状态栏、右栏）按中性投影照常渲染，
  // 错误只落在主区，并给一条回到新会话的出路，避免坏会话把页面锁死。
  const surface = projection ?? NEUTRAL_WORKBENCH
  const stageKey = projection === undefined
    ? 'pending'
    : (projection.views.includes(view) ? view : projection.views[0])

  return (
    <div className="app-shell" data-panel={stageKey === 'chat' && sidebarOpen}>
      <a className="skip-link" href="#main-content">
        跳到主内容
      </a>
      <Rail projection={surface} />
      <div className="main" id="main-content" tabIndex={-1}>
        <TopBar projection={surface} />
        <div className="main-body">
          <div className="workspace">
            <div className="stage">
              <div className="stage-view" key={stageKey}>
                {error !== undefined ? (
                  <div className="app-error" role="alert">
                    <b>无法装配工作台</b>
                    <span className="app-error-detail">{error}</span>
                    <span className="app-error-hint">
                      当前会话的模式契约读不到，工作台不能按它装配。可以回到新会话，或重新加载页面。
                    </span>
                    <div className="app-error-actions">
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={() => useUIStore.getState().setActiveSession('')}
                      >
                        回到新会话
                      </button>
                      <button type="button" className="btn btn-sm" onClick={() => window.location.reload()}>
                        重新加载
                      </button>
                    </div>
                  </div>
                ) : projection === undefined ? (
                  <div className="app-error" role="status">
                    <b>正在读取模式契约…</b>
                  </div>
                ) : (
                  <Suspense fallback={<ViewFallback />}>
                    <UiSlot name="stage" id={stageKey} rows={rows} rowProps={{ workbench: projection }} />
                  </Suspense>
                )}
              </div>
            </div>
            {inspectorOpen && <UiSlot name="inspector" rows={rows} rowProps={{ workbench: surface }} />}
          </div>
        </div>
        <StatusBar projection={surface} />
      </div>
      <ToastStack />
      {paletteOpen && (
        <Suspense fallback={null}>
          <UiSlot name="overlay" id="palette" rows={rows} />
        </Suspense>
      )}
      {settingsOpen && (
        <Suspense fallback={null}>
          <UiSlot name="overlay" id="settings" rows={rows} />
        </Suspense>
      )}
    </div>
  )
}
