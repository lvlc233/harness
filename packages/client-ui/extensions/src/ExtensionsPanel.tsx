/**
 * 插件页的纯展示组件：数据与动作全部来自 props，自己只保存安装输入与删除确认
 * 这类局部交互状态。`ExtensionsView` 负责接 core 数据层。
 *
 * @module @new-harness/client-ui-extensions/ExtensionsPanel
 */

import { useState } from 'react'
import {
  AlertTriangle,
  Blocks,
  Loader2,
  RefreshCw,
  RefreshCcw,
  Trash2,
  Upload,
} from 'lucide-react'
import {
  dependencyText,
  permissionView,
  pluginCardStatus,
  pluginDotStatus,
  pluginStatusLabel,
} from './plugin-view.ts'
import type { PluginViewRow } from './plugin-view.ts'

/** 插件页展示组件的属性。 */
export interface ExtensionsPanelProps {
  /** 后端报告的插件行。 */
  readonly plugins: readonly PluginViewRow[]
  /** 首次/手动刷新是否在读取中。 */
  readonly loading: boolean
  /** 列表读取失败的原因。 */
  readonly listError?: string
  /** 最近一次动作失败的原因；成功时清空。 */
  readonly actionError?: string
  /** 正在执行的动作键，例如 `remove:name`、`install`。 */
  readonly busyKey?: string
  /** 重新读取列表。 */
  readonly onRefresh: () => void
  /** 重载插件。 */
  readonly onReload: (name: string) => void
  /** 启用/禁用一个插件。 */
  readonly onSetEnabled: (name: string, enabled: boolean) => void
  /** 删除一个插件包。 */
  readonly onRemove: (name: string) => void
  /** 从本地目录安装插件包。 */
  readonly onInstall: (path: string) => void
  /** 从 npm registry 安装插件 spec。 */
  readonly onInstallSpec: (spec: string) => void
}

/**
 * 插件页展示组件。
 * @param props - 行、加载/错误状态与动作回调。
 * @returns 页面。
 */
export function ExtensionsPanel(props: ExtensionsPanelProps) {
  const {
    plugins,
    loading,
    listError,
    actionError,
    busyKey,
    onRefresh,
    onReload,
    onSetEnabled,
    onRemove,
    onInstall,
    onInstallSpec,
  } = props
  const [installMode, setInstallMode] = useState<'path' | 'registry'>('path')
  const [installTarget, setInstallTarget] = useState('')
  const [formError, setFormError] = useState<string | undefined>(undefined)
  const [confirmName, setConfirmName] = useState<string | undefined>(undefined)

  const submitInstall = (): void => {
    const target = installTarget.trim()
    if (target === '') {
      setFormError(installMode === 'path' ? '请填写本地插件目录（绝对路径）。' : '请填写 npm package spec。')
      return
    }
    setFormError(undefined)
    if (installMode === 'path') onInstall(target)
    else onInstallSpec(target)
  }

  return (
    <div className="view-shell">
      <header className="view-head">
        <div className="view-title">
          <span className="view-eyebrow">EXTENSIONS</span>
          <h1>插件</h1>
          <span className="view-path">
            插件是 &lt;home&gt;/plugins/ 下的本地受信代码，加载即执行；清单里的权限声明只是安装期比对，不是安全边界。
          </span>
        </div>
        <div className="view-actions">
          <span className="chip mono">{plugins.length} 插件</span>
          <button type="button" className="btn btn-sm" disabled={loading} onClick={onRefresh}>
            {loading ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />} 刷新
          </button>
        </div>
      </header>

      <div className="view-scroll">
        <div className="extensions-inner">
          {listError !== undefined && (
            <div className="composer-alert" role="alert" data-tone="danger">
              <AlertTriangle size={13} />
              <span>插件列表读取失败：{listError}</span>
              <button type="button" onClick={onRefresh}>重试</button>
            </div>
          )}

          {actionError !== undefined && (
            <div className="composer-alert" role="alert" data-tone="danger">
              <AlertTriangle size={13} />
              <span>插件操作失败：{actionError}</span>
            </div>
          )}

          <section className="settings-card" style={{ marginBottom: 12 }}>
            <h3>安装插件包</h3>
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <div className="form-field" style={{ flex: '0 0 150px', marginBottom: 0 }}>
                <label htmlFor="plugin-install-mode">来源</label>
                <select
                  id="plugin-install-mode"
                  aria-label="插件安装来源"
                  value={installMode}
                  onChange={(event) => {
                    setInstallMode(event.target.value === 'registry' ? 'registry' : 'path')
                    setFormError(undefined)
                  }}
                >
                  <option value="path">本地目录</option>
                  <option value="registry">npm registry</option>
                </select>
              </div>
              <div className="form-field" style={{ flex: '1 1 300px', marginBottom: 0 }}>
                <label htmlFor="plugin-install-target">
                  {installMode === 'path' ? '本地插件目录（绝对路径）' : 'npm package spec'}
                </label>
                <input
                  id="plugin-install-target"
                  aria-label={installMode === 'path' ? '本地插件目录' : 'npm package spec'}
                  value={installTarget}
                  placeholder={installMode === 'path' ? '例如 G:\\plugins\\hello' : '例如 @scope/harness-plugin@1.2.0'}
                  onChange={(event) => setInstallTarget(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') submitInstall()
                  }}
                />
              </div>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busyKey === 'install'}
                onClick={submitInstall}
              >
                {busyKey === 'install' ? <Loader2 size={12} className="spin" /> : <Upload size={12} />} 安装
              </button>
            </div>
            <p className="form-hint">
              {installMode === 'path'
                ? '后端把目录复制到 <home>/plugins/<manifest.name> 并按清单启用；清单、依赖或权限错误会原样显示，不会提示成功。'
                : '后端用 npm pack --ignore-scripts 获取 tarball，按插件依赖递归安装；不执行包生命周期脚本，不验证签名。'}
            </p>
            {formError !== undefined && (
              <p className="form-hint" role="alert" style={{ color: 'var(--danger)' }}>{formError}</p>
            )}
          </section>

          {loading && plugins.length === 0 && (
            <div className="ext-note">
              <Loader2 size={13} className="spin" />
              <span>正在读取插件…</span>
            </div>
          )}

          {!loading && listError === undefined && plugins.length === 0 && (
            <div className="ext-note">
              <Blocks size={13} />
              <span>没有发现插件。把包目录放到 &lt;home&gt;/plugins/&lt;name&gt;/plugin.json，或用上面的安装入口。</span>
            </div>
          )}

          <div className="mcp-grid">
            {plugins.map((plugin) => {
              const busy = busyKey !== undefined
              const enabled = plugin.status !== 'disabled'
              return (
                <div className="mcp-card" key={plugin.name} data-status={pluginCardStatus(plugin.status)}>
                  <div className="mcp-head">
                    <span className="status-dot" data-status={pluginDotStatus(plugin.status)} />
                    <div className="mcp-title">
                      <b>{plugin.name}</b>
                      <span className="mono">{plugin.version === undefined ? '版本未声明' : `v${plugin.version}`}</span>
                    </div>
                    <span className="mcp-state mono">{pluginStatusLabel(plugin.status)}</span>
                  </div>

                  {plugin.description !== undefined && <p className="mcp-desc">{plugin.description}</p>}

                  <div className="mcp-stats">
                    <span>{plugin.source === 'installed' ? '已安装（锁文件）' : plugin.source === 'dev' ? 'dev 副本（不进锁）' : '来源未知'}</span>
                    <span>依赖：{dependencyText(plugin)}</span>
                    {plugin.contentHash !== undefined && (
                      <span className="mono" title={plugin.contentHash}>hash {plugin.contentHash.slice(0, 10)}</span>
                    )}
                  </div>

                  <PermissionLine plugin={plugin} />

                  {plugin.error !== undefined && (
                    <div className="mcp-error" role="alert">
                      <AlertTriangle size={11} />
                      <span>{plugin.error}</span>
                    </div>
                  )}

                  <div className="mcp-actions">
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={() => onReload(plugin.name)}
                    >
                      <RefreshCcw size={11} /> 重载
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={() => onSetEnabled(plugin.name, !enabled)}
                    >
                      {enabled ? '禁用' : '启用'}
                    </button>
                    <div className="mcp-actions-space" />
                    {confirmName === plugin.name ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          disabled={busy}
                          onClick={() => {
                            setConfirmName(undefined)
                            onRemove(plugin.name)
                          }}
                        >
                          确认删除
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setConfirmName(undefined)}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="icon-btn sm"
                        title={`删除插件 ${plugin.name}`}
                        aria-label={`删除插件 ${plugin.name}`}
                        disabled={busy}
                        onClick={() => setConfirmName(plugin.name)}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * 权限声明一行。
 *
 * 只展示清单声明的工具名；文案固定写明“安装契约，不是安全边界”，后端没报时
 * 直接说没提供，不用空列表伪装成“无权限”。
 * @param props - 插件行。
 * @returns 声明或缺失说明。
 */
function PermissionLine({ plugin }: { plugin: PluginViewRow }) {
  const view = permissionView(plugin)
  if (view.kind === 'missing') {
    return (
      <p className="mcp-desc">权限声明：后端未提供（加载期仍会比对清单与实际注册的工具）。</p>
    )
  }
  return (
    <div className="mcp-stats" style={{ alignItems: 'flex-start' }}>
      <span>权限声明（安装契约，不是安全边界）：</span>
      <span className="mcp-tools">
        {view.tools.length === 0
          ? <span className="mcp-tool">无工具声明</span>
          : view.tools.map((tool) => <span className="mcp-tool" key={tool}>{tool}</span>)}
        {view.services.map((service) => <span className="mcp-tool" key={service}>{service}（服务）</span>)}
      </span>
    </div>
  )
}
