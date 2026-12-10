import { useEffect, useRef, useState } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import {
  request,
  readLlmConfig,
  writeLlmConfig,
  type LlmConfigSnapshot,
  type LlmProviderConfig,
  type LlmProviderUpdate,
  type ModelCatalog,
  type ModelProvider,
} from '@new-harness/client-ui-core/harness-runtime'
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
 * 设置表面：本机外观偏好、模型目录、可写的 provider 配置与宿主信息。
 *
 * 外观只存这台浏览器；模型目录来自 `/api/models`（只读事实）；模型的 baseURL、
 * key、key 环境变量与部署默认模型（`llm.json` 的 `default`）来自 `/api/llm`，
 * 经 `PUT /api/llm` 写进宿主 home 的 `llm.json`。宿主没有设置写入接口（没有
 * `/api/settings`），工作目录、挂载的行仍然只读。
 *
 * `params.tab === 'models'` 时把模型一区滚进视野：hero 的模型状态与「打开设置」
 * 都从这里进来。
 */
export function SettingsSurface({ params }: SurfaceRenderProps) {
  const modelsRef = useRef<HTMLDivElement>(null)
  const modelFocus = params.tab === 'models'

  useEffect(() => {
    if (!modelFocus) return
    modelsRef.current?.scrollIntoView({ block: 'start' })
  }, [modelFocus])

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
        rootRef={modelsRef}
        focus={modelFocus}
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
                        ? <p className="sf-meta-text">该 provider 没有返回模型。</p>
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

      <LlmConfigSection onSaved={catalog.reload} />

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
        {`外观偏好只存在这台浏览器；模型的 baseURL、key、环境变量名与部署默认模型保存在宿主 home 的 llm.json（POSIX 0600；Windows 没有 POSIX 权限位，私密性等同 <home> 目录的 ACL——home 不在用户目录内时，同机其他本地用户是否可读取决于该目录 ACL），其余字段（目录、工作目录、挂载的行）都是宿主报告的只读事实。`}
      </p>
    </div>
  )
}

/**
 * 模型配置：读 `GET /api/llm` 的写法事实，逐 provider 提供增量表单，并提供
 * 部署默认模型（`llm.json` 顶层 `default`）的查看与设置。
 *
 * provider 的 configured / catalogError 由上面的模型目录展示；这一节只回答
 * 「文件与环境里现在是什么」。保存走 `PUT /api/llm`：宿主阻塞到目录刷新完成，
 * 返回的快照直接替换这里的状态，不再补一次 GET（每次 GET 都会刷所有 provider
 * 的目录）；失败原样显示宿主原文，不做本地乐观更新。「设为默认」从这一份快照
 * 的已发现模型目录里选，写回 llm.json，不存浏览器本地。
 */
function LlmConfigSection({ onSaved }: { onSaved: () => void }) {
  const llm = useAsync<LlmConfigSnapshot>((signal) => readLlmConfig(signal))
  const [savedSnapshot, setSavedSnapshot] = useState<LlmConfigSnapshot>()
  const snapshot = savedSnapshot ?? llm.data
  const [picked, setPicked] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const reload = () => {
    setSavedSnapshot(undefined)
    llm.reload()
  }
  const candidates = snapshot === undefined
    ? []
    : snapshot.providers.flatMap((provider) => provider.models.map((model) => ({
      provider: provider.id,
      model: model.id,
    })))
  const saveDefault = async (value: { provider: string; model: string } | null): Promise<void> => {
    setBusy(true)
    setError(undefined)
    setNotice(undefined)
    try {
      const next = await writeLlmConfig({ default: value })
      setPicked('')
      setNotice(value === null ? '已清除部署默认模型' : `已设为默认：${value.provider} / ${value.model}`)
      setSavedSnapshot(next)
      onSaved()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }
  const savePicked = () => {
    const separator = picked.indexOf('\u0000')
    if (separator < 0) return
    void saveDefault({ provider: picked.slice(0, separator), model: picked.slice(separator + 1) })
  }

  return (
    <Section
      title="模型配置"
      hint="写入宿主 home 的 llm.json：POSIX 0600；Windows 由 <home> 目录 ACL 决定"
      actions={<Action icon="refresh" label="重新读取模型配置" busy={llm.loading} onClick={reload} />}
    >
      {llm.error === undefined ? null : <Failure message={`读取模型配置失败：${llm.error}`} onRetry={reload} />}
      {llm.loading && snapshot === undefined ? <Loading rows={3} label="正在读取模型配置" /> : null}
      {snapshot === undefined ? null : (
        <>
          {snapshot.home === undefined ? null : (
            <p className="sf-note">
              配置文件：<span className="sf-mono">{`${snapshot.home}${snapshot.home.includes('\\') ? '\\' : '/'}llm.json`}</span>
            </p>
          )}
          <KeyValues
            rows={[{
              label: '部署默认模型',
              value: snapshot.default === undefined
                ? <span className="sf-meta-text">未设置（入口没有显式 route 时回落到 profile 或内置 deepseek / deepseek-chat）</span>
                : <span className="sf-mono">{snapshot.default.provider} / {snapshot.default.model}</span>,
            }]}
          />
          <div className="sf-form">
            <label className="sf-field">
              <span>从已发现的模型里设为默认</span>
              <select
                className="sf-input"
                value={picked}
                onChange={(event) => setPicked(event.target.value)}
                disabled={busy || candidates.length === 0}
              >
                <option value="">
                  {candidates.length === 0 ? '没有已发现的模型，先刷新模型目录' : '选择一个模型'}
                </option>
                {candidates.map((candidate) => {
                  const value = `${candidate.provider}\u0000${candidate.model}`
                  return <option key={value} value={value}>{candidate.provider} / {candidate.model}</option>
                })}
              </select>
            </label>
            <div className="sf-form-foot">
              <Action tone="primary" busy={busy} disabled={picked === ''} onClick={savePicked}>设为默认</Action>
              {snapshot.default === undefined ? null : (
                <Action tone="danger" disabled={busy} onClick={() => void saveDefault(null)}>清除默认</Action>
              )}
              <span className="sf-meta-text">写入 llm.json 的 default；宿主立即按它作为 route，当前会话从下一条消息起使用它。</span>
            </div>
            {error === undefined ? null : <span className="sf-field-error" role="alert">{error}</span>}
            {notice === undefined ? null : <p className="sf-note" data-tone="success" role="status">{notice}</p>}
          </div>
          {snapshot.providers.length === 0 ? (
            <p className="sf-note">宿主没有报告任何 provider。</p>
          ) : (
            <div className="sf-card">
              {snapshot.providers.map((provider) => (
                <ProviderConfigRow
                  key={provider.id}
                  provider={provider}
                  onSaved={(next) => {
                    setSavedSnapshot(next)
                    onSaved()
                  }}
                />
              ))}
            </div>
          )}
          {snapshot.warnings === undefined || snapshot.warnings.length === 0 ? null : (
            <div className="sf-warnings">
              {snapshot.warnings.map((warning) => (
                <p className="sf-note" data-tone="warning" key={warning}>
                  <Icon name="alert" size={13} /> {warning}
                </p>
              ))}
            </div>
          )}
        </>
      )}
    </Section>
  )
}

/** 一个 provider 的配置行：当前生效值 + 三字段增量表单。 */
function ProviderConfigRow({
  provider,
  onSaved,
}: {
  provider: LlmProviderConfig
  /** 保存成功时拿到宿主返回的新快照。 */
  onSaved: (snapshot: LlmConfigSnapshot) => void
}) {
  const [baseURL, setBaseURL] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [apiKeyEnv, setApiKeyEnv] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()

  const dirty = baseURL.trim() !== '' || apiKey.trim() !== '' || apiKeyEnv.trim() !== ''

  const send = async (update: LlmProviderUpdate, done: string): Promise<void> => {
    setBusy(true)
    setError(undefined)
    setNotice(undefined)
    try {
      const next = await writeLlmConfig(update)
      setBaseURL('')
      setApiKey('')
      setApiKeyEnv('')
      setNotice(done)
      onSaved(next)
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }

  const save = () => {
    const update: LlmProviderUpdate = { provider: provider.id }
    if (baseURL.trim() !== '') update.baseURL = baseURL.trim()
    if (apiKey.trim() !== '') update.apiKey = apiKey.trim()
    if (apiKeyEnv.trim() !== '') update.apiKeyEnv = apiKeyEnv.trim()
    void send(update, '已保存')
  }

  return (
    <div className="sf-row sf-row-block">
      <div className="sf-row-head">
        <span className="sf-row-body">
          <span className="sf-row-title">
            {provider.label === undefined ? provider.id : `${provider.label} · ${provider.id}`}
          </span>
          <span className="sf-row-meta">
            <Chip tone={provider.configured ? 'success' : 'warning'}>
              {provider.configured ? '已配置' : '未配置'}
            </Chip>
            {provider.baseURL === undefined ? null : <span className="sf-mono">{provider.baseURL}</span>}
            {provider.apiKeyMasked === undefined ? null : (
              <span className="sf-meta-text">文件里的 key：<span className="sf-mono">{provider.apiKeyMasked}</span></span>
            )}
            {provider.apiKeyEnv === undefined ? null : (
              <span className="sf-meta-text">
                {provider.apiKeyEnv}
                {provider.apiKeyEnvSet === true ? '（环境变量已设置）' : '（环境变量未设置）'}
              </span>
            )}
          </span>
          {provider.error === undefined ? null : <span className="sf-row-error">{provider.error}</span>}
          {provider.catalogError === undefined ? null : (
            <span className="sf-row-error">目录发现失败：{provider.catalogError}</span>
          )}
        </span>
      </div>

      <div className="sf-form">
        <div className="sf-config-fields">
          <label className="sf-field">
            <span>baseURL</span>
            <input
              className="sf-input sf-mono"
              value={baseURL}
              onChange={(event) => setBaseURL(event.target.value)}
              placeholder={provider.baseURL ?? provider.defaultBaseURL ?? '例如 https://api.example.com'}
              spellCheck={false}
              disabled={busy}
            />
          </label>
          <label className="sf-field">
            <span>API key（写入 llm.json，不回显）</span>
            <input
              className="sf-input sf-mono"
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              placeholder={provider.apiKeyMasked === undefined ? '留空 = 不修改' : `已存 ${provider.apiKeyMasked}，留空 = 不修改`}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
            />
          </label>
          <label className="sf-field">
            <span>key 环境变量名</span>
            <input
              className="sf-input sf-mono"
              value={apiKeyEnv}
              onChange={(event) => setApiKeyEnv(event.target.value)}
              placeholder={provider.apiKeyEnv ?? '例如 DEEPSEEK_API_KEY'}
              spellCheck={false}
              disabled={busy}
            />
          </label>
        </div>
        <div className="sf-form-foot">
          <Action tone="primary" busy={busy} disabled={!dirty} onClick={save}>保存</Action>
          {provider.apiKeyMasked === undefined ? null : (
            <Action tone="danger" disabled={busy} onClick={() => void send({ provider: provider.id, apiKey: null }, '已清除文件里的 key')}>
              清除文件 key
            </Action>
          )}
          {provider.baseURL === undefined || provider.baseURL === provider.defaultBaseURL ? null : (
            <Action
              disabled={busy}
              onClick={() => void send({ provider: provider.id, baseURL: null }, '已清除 baseURL 覆盖，回落到默认值')}
            >
              恢复默认 baseURL
            </Action>
          )}
          <span className="sf-meta-text">留空 = 不修改；key 与环境变量名互斥，同一次填两个会被宿主拒绝。</span>
        </div>
        {error === undefined ? null : <span className="sf-field-error" role="alert">{error}</span>}
        {notice === undefined ? null : <p className="sf-note" data-tone="success" role="status">{notice}</p>}
      </div>
    </div>
  )
}
