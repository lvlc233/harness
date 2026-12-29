import { useEffect, useMemo, useRef } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { SurfaceOutlet, SurfaceProvider, useSurfaces } from './runtime/surfaces'
import { surfaceDefs } from './surfaces/registry'
import { usePluginSurfaces } from './runtime/plugin-surfaces'
import { useStudioTheme } from './runtime/theme'
import { CapabilityHostProvider, useCapabilityHost } from './runtime/capability-host'
import { capabilitySurfaceDefsOf } from './surfaces/content/capability'
import { Conversation } from './conversation/Conversation'
import { SessionBar } from './ui/SessionBar'
import { SessionRail } from './ui/SessionRail'
import { ToastStack } from './ui/ToastStack'
import { hasToolLoop, useModeContract } from './runtime/mode'
import { useSessionRailLayout } from './runtime/layout'
import { PresentHost, PresentProvider } from './runtime/present'

/**
 * 全局快捷键：⌘K 命令中心，⌘, 设置，⌘I 查看当前方式。
 *
 * 不截获浏览器的 ⌘N；新建草稿通过命令中心或会话入口，不提前创建服务端记录。
 */
function useStudioShortcuts(): void {
  const surfaces = useSurfaces()
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const meta = event.metaKey || event.ctrlKey
      if (!meta) return
      const key = event.key.toLowerCase()
      if (key === 'k') {
        event.preventDefault()
        if (surfaces.activeId === 'command-center') surfaces.close()
        else surfaces.open('command-center')
        return
      }
      if (key === ',') {
        event.preventDefault()
        surfaces.open('settings')
        return
      }
      if (key === 'i') {
        event.preventDefault()
        surfaces.open('mode-info')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [surfaces])
}

function StudioShell() {
  useStudioShortcuts()
  const session = useUIStore((state) => state.sessions.find((entry) => entry.id === state.activeSessionId))
  const mode = useModeContract(session?.mode)
  const wide = useSessionRailLayout()
  // 左列与它承担的三个入口同时出现、同时收起：chat 方式或首屏无会话时保持极简。
  const rail = wide && session !== undefined && mode.contract !== undefined && hasToolLoop(mode.contract.organization)

  return (
    <div className="studio">
      {rail ? <SessionRail /> : null}
      <div className="workspace">
        {/* 环境形态在对话列顶上留一行；聚焦形态是整屏接管。 */}
        <PresentHost />
        <SessionBar minimal={rail} />
        <main className="stage" id="main-content" tabIndex={-1}>
          <Conversation />
        </main>
      </div>
      <SurfaceOutlet />
      <ToastStack />
    </div>
  )
}

/**
 * 表面注册表：内置表面 + 插件表面 + 宿主目录里的每个能力。
 *
 * 能力表面按宿主报告的 catalog 生成，新增能力只改 manifest/projection，不需要
 * 改这里。catalog 每 2 秒随状态快照重读，只在内容身份变化时重算表面定义，
 * 避免轮询把已打开表面的焦点与实例换掉。
 */
function StudioSurfaces() {
  const capability = useCapabilityHost()
  const plugins = usePluginSurfaces()
  const catalog = capability.state?.catalog
  const catalogSignature = catalog === undefined
    ? ''
    : catalog.map((entry) => `${entry.id}@${entry.packageHash}`).join('|')
  const stableCatalog = useMemo(() => catalog ?? [], [catalogSignature])
  const pushToast = useUIStore((state) => state.pushToast)
  // 插件加载告警的出口：每条只说一次，出现在 toast 里；收集了必须有人能看见。
  const shown = useRef(new Set<string>())
  useEffect(() => {
    for (const warning of plugins.warnings) {
      if (shown.current.has(warning)) continue
      shown.current.add(warning)
      pushToast(`UI 插件：${warning}`, 'warning')
    }
  }, [plugins.warnings, pushToast])
  const defs = useMemo(
    () => [...surfaceDefs, ...plugins.defs, ...capabilitySurfaceDefsOf(stableCatalog)],
    [plugins.defs, stableCatalog],
  )

  return (
    <SurfaceProvider defs={defs}>
      <PresentProvider>
        <StudioShell />
      </PresentProvider>
    </SurfaceProvider>
  )
}

/**
 * 应用根：先连接宿主，再接入能力宿主，最后把三层表面合成一套注册表交给表面栈。
 */
export function App() {
  useStudioTheme()

  useEffect(() => {
    void useUIStore.getState().connectHarness()
  }, [])

  return (
    <CapabilityHostProvider>
      <StudioSurfaces />
    </CapabilityHostProvider>
  )
}
