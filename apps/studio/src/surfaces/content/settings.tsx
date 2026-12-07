import { useUIStore } from '@new-harness/client-ui-core/store'
import { request, type ModelCatalog, type ModelProvider } from '@new-harness/client-ui-core/harness-runtime'
import { formatTokens } from '@new-harness/client-ui-core/format'
import { useStudioAppearance } from '../../runtime/appearance'
import { Icon } from '../../ui/icons'
import type { SurfaceRenderProps } from '../../runtime/surfaces'
import {
  Action,
  Chip,
  Failure,
  KeyValues,
  Loading,
  ReadOnly,
  Section,
  errorText,
  useAsync,
  useCopy,
  type HostProfilePayload,
  type HostStatusPayload,
} from './shared'

/** `/api/models` 的 provider：核心类型之外，宿主还带一处目录发现失败原因。 */
type ProviderPayload = ModelProvider & { readonly catalogError?: string }

/** `/api/models` 的载荷：核心类型之外，宿主还带一条 `llmWarnings`。 */
type ModelsPayload = Omit<ModelCatalog, 'providers'> & {
  readonly providers?: readonly ProviderPayload[]
  readonly llmWarnings?: readonly string[]
}

/**
 * 设置表面：本机外观偏好、只读的模型目录与宿主信息。
 *
 * 宿主没有设置写入接口（没有 `/api/settings`）：这里只改这台浏览器的主题与动效；
 * 模型、工作目录、挂载的行都只读展示，不提供假开关。
 */
export function SettingsSurface(_props: SurfaceRenderProps) {
  const appearance = useStudioAppearance()
  const theme = appearance.theme
  const motion = appearance.motion
  const setTheme = appearance.setTheme
  const toggleMotion = appearance.toggleMotion
  const storeModels = useUIStore((state) => state.models)
  const storeModelsLoaded = useUIStore((state) => state.modelsLoaded)
  const storeModelsError = useUIStore((state) => state.modelsError)
  const { copied, copy } = useCopy()

  const catalog = useAsync<ModelsPayload>((signal) => request<ModelsPayload>('/models', { signal }))
  const status = useAsync<HostStatusPayload>((signal) => request<HostStatusPayload>('/status', { signal }))
  const profile = useAsync<HostProfilePayload>((signal) => request<HostProfilePayload>('/profile', { signal }))

  const catalogData = catalog.data
  const statusData = status.data
  const profileData = profile.data

  return (
    <div className="sf-root sf-settings">
      <Section title="外观" hint="保存在这台浏览器（localStorage）">
        <div className="sf-choices" role="group" aria-label="主题">
          <button
            type="button"
            className="sf-choice"
            data-active={theme === 'light'}
            onClick={() => setTheme('light')}
            aria-pressed={theme === 'light'}
          >
            <Icon name="sun" size={16} />
            <span>纸白</span>
          </button>
          <button
            type="button"
            className="sf-choice"
            data-active={theme === 'dark'}
            onClick={() => setTheme('dark')}
            aria-pressed={theme === 'dark'}
          >
            <Icon name="moon" size={16} />
            <span>暗色</span>
          </button>
        </div>
        <div className="sf-switch-row">
          <span className="sf-switch-text">
            <span>动态效果</span>
            <span className="sf-meta-text">
              {motion ? '表面入场、退场与消息动效开启。' : '所有动效瞬时完成（也会跟随系统的 prefers-reduced-motion）。'}
            </span>
          </span>
          <button
            type="button"
            className="sf-switch"
            role="switch"
            aria-checked={motion}
            data-on={motion}
            onClick={toggleMotion}
            aria-label={motion ? '关闭动态效果' : '开启动态效果'}
          >
            <span className="sf-switch-knob" />
          </button>
        </div>
      </Section>

      <Section
        title="模型目录"
        hint={<ReadOnly />}
        actions={(
          <Action
            icon="refresh"
            label="重新读取模型目录"
            busy={catalog.loading}
            onClick={catalog.reload}
          />
        )}
      >
        {catalog.error === undefined ? null : (
          <Failure
            message={`读取模型目录失败：${catalog.error}${storeModelsLoaded ? '（下面是连接时读到的目录）' : ''}`}
            onRetry={catalog.reload}
          />
        )}
        {catalog.loading && catalogData === undefined ? <Loading rows={3} label="正在读取模型目录" /> : null}
        {catalogData === undefined ? (
          storeModels.length === 0 ? (
            <p className="sf-note">
              {storeModelsLoaded
                ? '工作台没有读到任何模型。'
                : (storeModelsError === undefined ? '模型目录还没有读到。' : `模型目录读取失败：${storeModelsError}`)}
            </p>
          ) : (
            <div className="sf-card">
              {storeModels.map((model) => (
                <div className="sf-row" key={model.id}>
                  <span className="sf-row-body">
                    <span className="sf-row-title">{model.name}</span>
                    <span className="sf-row-meta">
                      <span className="sf-mono">{model.id}</span>
                      <span className="sf-meta-text">{model.provider === '' ? 'provider 未知' : model.provider}</span>
                      <span className="sf-meta-text">{model.context === undefined ? '上下文未知' : `上下文 ${formatTokens(model.context)}`}</span>
                    </span>
                  </span>
                  {model.isDefault === true ? <Chip tone="accent">默认</Chip> : null}
                </div>
              ))}
            </div>
          )
        ) : (
          <>
            <KeyValues
              rows={[
                { label: '默认模型', value: <span className="sf-mono">{catalogData.default.provider} / {catalogData.default.model}</span> },
                ...(catalogData.selection === undefined
                  ? [{ label: '当前会话选择', value: '宿主没有报告' }]
                  : [{
                    label: '当前会话选择',
                    value: (
                      <span className="sf-mono">
                        {catalogData.selection.provider} / {catalogData.selection.model}
                        {catalogData.selection.reasoningEffort === undefined ? '' : ` · effort ${catalogData.selection.reasoningEffort}`}
                      </span>
                    ),
                  }]),
              ]}
            />

            <h4 className="sf-subhead">当前路由</h4>
            {catalogData.primaryRoutes.length === 0 ? (
              <p className="sf-note">宿主没有报告当前路由。</p>
            ) : (
              <div className="sf-card">
                {catalogData.primaryRoutes.map((route) => (
                  <div className="sf-row" key={`${route.name}:${route.provider}:${route.model}`}>
                    <span className="sf-row-body">
                      <span className="sf-row-title">
                        <span className="sf-mono">{route.provider} / {route.model}</span>
                      </span>
                    </span>
                  </div>
                ))}
              </div>
            )}

            <h4 className="sf-subhead">Provider 目录</h4>
            {catalogData.providers === undefined ? (
              <p className="sf-note">宿主没有报告 provider 目录。</p>
            ) : catalogData.providers.length === 0 ? (
              <p className="sf-note">宿主报告了空的 provider 列表。</p>
            ) : (
              <div className="sf-card">
                {catalogData.providers.map((provider) => (
                  <div className="sf-row sf-row-block" key={provider.id}>
                    <div className="sf-row-head">
                      <span className="sf-row-body">
                        <span className="sf-row-title">
                          {provider.label === undefined ? provider.id : `${provider.label} · ${provider.id}`}
                        </span>
                        <span className="sf-row-meta">
                          <Chip tone={provider.configured ? 'success' : 'warning'}>
                            {provider.configured ? '已配置' : '未配置'}
                          </Chip>
                          <span className="sf-meta-text">{provider.models.length} 个模型</span>
                        </span>
                        {provider.error === undefined ? null : <span className="sf-row-error">{provider.error}</span>}
                        {provider.catalogError === undefined ? null : (
                          <span className="sf-row-error">目录发现失败：{provider.catalogError}</span>
                        )}
                      </span>
                    </div>
                    {provider.models.length === 0 ? (
                      provider.catalogError === undefined
                        ? <p className="sf-meta-text">这个 provider 没有报告模型。</p>
                        : null
                    ) : (
                      <ul className="sf-model-list">
                        {provider.models.map((model) => (
                          <li key={model.id}>
                            <span className="sf-mono">{model.id}</span>
                            {model.label === undefined ? null : <span className="sf-meta-text">{model.label}</span>}
                            {model.contextWindow === undefined ? null : (
                              <span className="sf-meta-text">上下文 {formatTokens(model.contextWindow)}</span>
                            )}
                            {model.reasoningEfforts === undefined ? null : (
                              <span className="sf-meta-text">
                                effort {model.reasoningEfforts.map((effort) => effort.id).join(' / ')}
                              </span>
                            )}
                            {model.inputModalities === undefined ? null : (
                              <span className="sf-meta-text">输入 {model.inputModalities.join(' + ')}</span>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))}
              </div>
            )}

            {catalogData.llmWarnings === undefined || catalogData.llmWarnings.length === 0 ? null : (
              <div className="sf-warnings">
                {catalogData.llmWarnings.map((warning) => (
                  <p className="sf-note" data-tone="warning" key={warning}>
                    <Icon name="alert" size={13} /> {warning}
                  </p>
                ))}
              </div>
            )}
          </>
        )}
      </Section>

      <Section
        title="宿主"
        hint={<ReadOnly />}
        actions={<Action icon="refresh" label="重新读取宿主信息" busy={status.loading || profile.loading} onClick={() => { status.reload(); profile.reload() }} />}
      >
        {status.error === undefined ? null : <Failure message={`读取宿主状态失败：${status.error}`} onRetry={status.reload} />}
        {status.loading && statusData === undefined ? <Loading rows={2} label="正在读取宿主状态" /> : null}
        {statusData === undefined ? null : (
          <KeyValues
            rows={[
              ...(statusData.cwd === undefined
                ? [{ label: '工作目录', value: '宿主没有报告 cwd' }]
                : [{
                  label: '工作目录',
                  value: (
                    <span className="sf-value-copy">
                      <span className="sf-mono">{statusData.cwd}</span>
                      <Action
                        icon={copied === 'cwd' ? 'check' : 'copy'}
                        label="复制工作目录"
                        onClick={() => copy(statusData.cwd ?? '', 'cwd')}
                      />
                    </span>
                  ),
                }]),
              ...(statusData.home === undefined
                ? []
                : [{
                  label: 'Harness home',
                  value: (
                    <span className="sf-value-copy">
                      <span className="sf-mono">{statusData.home}</span>
                      <Action
                        icon={copied === 'home' ? 'check' : 'copy'}
                        label="复制 harness home"
                        onClick={() => copy(statusData.home ?? '', 'home')}
                      />
                    </span>
                  ),
                }]),
              { label: '模型', value: <span className="sf-mono">{statusData.model ?? '未知'}</span> },
              { label: 'Provider', value: <span className="sf-mono">{statusData.provider ?? '未知'}</span> },
              {
                label: '存储健康',
                value: statusData.storageHealthy === undefined
                  ? '未知'
                  : <Chip tone={statusData.storageHealthy ? 'success' : 'danger'}>{statusData.storageHealthy ? '健康' : '不健康'}</Chip>,
              },
              { label: '接受新请求', value: statusData.accepting === undefined ? '未知' : statusData.accepting ? '是' : '否' },
              { label: '正在关闭', value: statusData.closing === undefined ? '未知' : statusData.closing ? '是' : '否' },
              { label: '计划激活', value: statusData.plan === undefined ? '未知' : statusData.plan ? '是' : '否' },
              ...(statusData.sessionId === undefined
                ? []
                : [{ label: '宿主当前会话', value: <span className="sf-mono">{statusData.sessionId}</span> }]),
            ]}
          />
        )}

        <h4 className="sf-subhead">Host profile</h4>
        {profile.error === undefined ? null : <Failure message={`读取 /api/profile 失败：${profile.error}`} onRetry={profile.reload} />}
        {profile.loading && profileData === undefined ? <Loading rows={2} label="正在读取 host profile" /> : null}
        {profileData === undefined ? null : (
          <>
            <KeyValues
              rows={[
                { label: 'profile', value: profileData.name ?? '宿主没有报告' },
                ...(profileData.dir === undefined ? [] : [{ label: '目录', value: <span className="sf-mono">{profileData.dir}</span> }]),
              ]}
            />
            <h4 className="sf-subhead">bundle</h4>
            <div className="sf-chip-row">
              {profileData.bundles === undefined || profileData.bundles.length === 0
                ? <span className="sf-meta-text">宿主没有报告 bundle。</span>
                : profileData.bundles.map((bundle) => <Chip key={bundle}>{bundle}</Chip>)}
            </div>
            <h4 className="sf-subhead">挂载的行（rows）</h4>
            <div className="sf-chip-row">
              {profileData.rows === undefined || profileData.rows.length === 0
                ? <span className="sf-meta-text">宿主没有报告 rows。</span>
                : profileData.rows.map((row) => <Chip key={row}>{row}</Chip>)}
            </div>
            <h4 className="sf-subhead">会话行（sessionRows）</h4>
            <div className="sf-chip-row">
              {profileData.sessionRows === undefined || profileData.sessionRows.length === 0
                ? <span className="sf-meta-text">宿主没有报告 sessionRows。</span>
                : profileData.sessionRows.map((row) => <Chip key={row}>{row}</Chip>)}
            </div>
            {profileData.warnings === undefined || profileData.warnings.length === 0 ? null : (
              <div className="sf-warnings">
                {profileData.warnings.map((warning) => (
                  <p className="sf-note" data-tone="warning" key={warning}>
                    <Icon name="alert" size={13} /> {warning}
                  </p>
                ))}
              </div>
            )}
          </>
        )}
      </Section>

      <p className="sf-footnote">
        宿主没有设置写入接口：本页只有外观偏好会保存。目录、模型、挂载的行都是宿主报告的只读事实。
      </p>
    </div>
  )
}
