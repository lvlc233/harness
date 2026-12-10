import { useEffect, useMemo } from 'react'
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
import { useSurfaceProjection } from './runtime/surface-projection'

/**
 * 全局快捷键：⌘K 命令中心，⌘, 设置，⌘I 查看当前方式。
 *
 * 不设 ⌘N：新建会话会清空当前草稿，只从命令中心或会话条进入。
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
  const projection = useSurfaceProjection()

  return (
    <div className="studio">
      {rail ? <SessionRail /> : null}
      <div className="workspace">
        <SessionBar minimal={rail} />
        <main className="stage" id="main-content" tabIndex={-1}>
          <Conversation />
        </main>
      </div>
      <SurfaceOutlet pinOf={projection.pinOf} />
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
  const defs = useMemo(
    () => [...surfaceDefs, ...plugins.defs, ...capabilitySurfaceDefsOf(stableCatalog)],
    [plugins.defs, stableCatalog],
  )

  return (
    <SurfaceProvider defs={defs}>
      <StudioShell />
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
