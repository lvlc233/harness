import { useEffect } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { SurfaceProvider, useSurfaces } from './runtime/surfaces'
import { surfaceDefs } from './surfaces/registry'
import { usePluginSurfaces } from './runtime/plugin-surfaces'
import { useStudioTheme } from './runtime/theme'
import { useMemo } from 'react'
import { Conversation } from './conversation/Conversation'
import { SessionBar } from './ui/SessionBar'
import { ToastStack } from './ui/ToastStack'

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
  return (
    <div className="studio">
      <SessionBar />
      <main className="stage" id="main-content" tabIndex={-1}>
        <Conversation />
      </main>
      <ToastStack />
    </div>
  )
}

/**
 * 应用根：先连接宿主，再把内置表面与插件表面合成一套注册表交给表面栈。
 */
export function App() {
  useStudioTheme()
  const plugins = usePluginSurfaces()
  const defs = useMemo(() => [...surfaceDefs, ...plugins.defs], [plugins.defs])

  useEffect(() => {
    void useUIStore.getState().connectHarness()
  }, [])

  return (
    <SurfaceProvider defs={defs}>
      <StudioShell />
    </SurfaceProvider>
  )
}
