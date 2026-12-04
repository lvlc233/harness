import { useEffect, useState } from 'react'
import { Blocks, RefreshCw } from 'lucide-react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import {
  disablePlugin,
  enablePlugin,
  listPlugins,
  reloadPlugin,
} from '@new-harness/client-ui-core/harness-runtime'
import type { PluginSummary } from '@new-harness/client-ui-core/harness-runtime'

/**
 * 扩展视图：列出已加载插件，并可重载、禁用、启用。
 *
 * 数据与动作都走后端（`/api/plugins`）；插件是本地受信代码，加载即执行。
 */
export function ExtensionsView() {
  const pushToast = useUIStore((state) => state.pushToast)
  const [plugins, setPlugins] = useState<readonly PluginSummary[]>([])
  const [error, setError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)

  const load = async (): Promise<void> => {
    try {
      setPlugins(await listPlugins())
      setError(undefined)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const run = async (action: 'reload' | 'disable' | 'enable', name: string): Promise<void> => {
    setBusy(true)
    try {
      if (action === 'reload') await reloadPlugin(name)
      else if (action === 'disable') await disablePlugin(name)
      else await enablePlugin(name)
      await load()
      pushToast(`插件 ${name} 已${action === 'reload' ? '重载' : action === 'disable' ? '禁用' : '启用'}`, 'success')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="view-shell">
      <header className="view-head">
        <div className="view-title">
          <span className="view-eyebrow">EXTENSIONS</span>
          <h1>扩展</h1>
          <span className="view-path">插件在宿主启动时从 &lt;home&gt;/plugins/ 加载；这里可以重载、禁用或启用。</span>
        </div>
        <div className="view-actions">
          <span className="chip mono">{plugins.length} 插件</span>
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void load()}>
            <RefreshCw size={12} /> 刷新
          </button>
        </div>
      </header>

      <div className="view-scroll">
        <div className="extensions-inner">
          {error !== undefined && (
            <div className="ext-note" style={{ borderColor: 'var(--danger)' }}>
              <Blocks size={13} />
              <span>插件操作失败：{error}</span>
            </div>
          )}

          <div className="mcp-grid">
            {plugins.map((plugin) => (
              <div className="mcp-card" key={plugin.name} data-status={plugin.error === undefined ? 'connected' : 'error'}>
                <div className="mcp-head">
                  <span className="status-dot" data-status={plugin.error === undefined ? 'connected' : 'error'} />
                  <div className="mcp-title">
                    <b>{plugin.name}</b>
                    <span className="mono">{plugin.version === undefined ? '版本未知' : `v${plugin.version}`}</span>
                  </div>
                  <span className="mcp-state mono">
                    {plugin.error === undefined ? (plugin.status ?? '已加载') : '错误'}
                  </span>
                </div>
                {plugin.error !== undefined && <p className="mcp-desc">{plugin.error}</p>}
                <div className="mcp-stats">
                  <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void run('reload', plugin.name)}>
                    重载
                  </button>
                  <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void run('disable', plugin.name)}>
                    禁用
                  </button>
                  <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void run('enable', plugin.name)}>
                    启用
                  </button>
                </div>
              </div>
            ))}
            {plugins.length === 0 && error === undefined && (
              <div className="ext-note">
                <Blocks size={13} />
                <span>没有已加载插件。把插件放到 &lt;home&gt;/plugins/。</span>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
