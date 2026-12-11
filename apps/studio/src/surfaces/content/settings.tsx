import { useEffect, useRef, useState } from 'react'
import {
  request,
  readLlmConfig,
  writeLlmConfig,
  type LlmConfigSnapshot,
  type LlmProviderConfig,
  type LlmProviderUpdate,
} from '@new-harness/client-ui-core/harness-runtime'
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

/**
 * 设置表面：本机外观偏好、端点与凭证、部署默认模型、宿主信息。
 *
 * 「端点」而不是「供应商」：一个端点是一个 baseURL + 一把凭证 + 一种协议；
 * 它服务的模型可以来自不同厂商。这个区分不是措辞——网关端点同时提供 gpt、
 * claude、qwen 时，按厂商分组会在界面上发明一层不存在的归属。
 *
 * 端点配置写进宿主 home 的 `llm.json`；当前会话用哪个模型不在这里改，那是输入栏
 * 模型选择器的会话选择。这里只写部署默认（影响新建会话）。
 *
 * `params.tab === 'models'` 时把端点一区滚进视野：模型选择器的「管理端点」与
 * hero 的「管理端点」都从这里进来。
 */
export function SettingsSurface({ params }: SurfaceRenderProps) {
  const endpointsRef = useRef<HTMLDivElement>(null)
  const modelFocus = params.tab === 'models'

  useEffect(() => {
    if (!modelFocus) return
    endpointsRef.current?.scrollIntoView({ block: 'start' })
  }, [modelFocus])

  const appearance = useStudioAppearance()
  const theme = appearance.theme
  const motion = appearance.motion
  const setTheme = appearance.setTheme
  const toggleMotion = appearance.toggleMotion
  const { copied, copy } = useCopy()

  const status = useAsync<HostStatusPayload>((signal) => request<HostStatusPayload>('/status', { signal }))
  const profile = useAsync<HostProfilePayload>((signal) => request<HostProfilePayload>('/profile', { signal }))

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

      <EndpointsSection rootRef={endpointsRef} focus={modelFocus} />

      <DeploymentDefaultSection />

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
              { label: '当前会话模型', value: <span className="sf-mono">{statusData.provider ?? '未知'} / {statusData.model ?? '未知'}</span> },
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
        {`外观偏好只存在这台浏览器；端点的 baseURL、key 与环境变量名保存在宿主 home 的 llm.json（POSIX 0600；Windows 没有 POSIX 权限位，私密性等同 <home> 目录的 ACL）。其余字段都是宿主报告的只读事实。`}
      </p>
    </div>
  )
}

/**
 * 一个 OpenAI 兼容端点的常见填法：只填 baseURL 与环境变量名，凭证仍由用户自己给。
 *
 * 这些不是"内置供应商"：宿主只挂一个 `openai` 槽位，同时只能连其中一个；选一个
 * 就替换上一个，这一点在表单里说清楚，不假装能同时保留多个。
 */
const COMPATIBLE_PRESETS: readonly { readonly label: string; readonly baseURL: string; readonly apiKeyEnv: string }[] = [
  { label: 'OpenAI', baseURL: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY' },
  { label: 'DeepSeek', baseURL: 'https://api.deepseek.com', apiKeyEnv: 'DEEPSEEK_API_KEY' },
  { label: 'Moonshot', baseURL: 'https://api.moonshot.cn/v1', apiKeyEnv: 'MOONSHOT_API_KEY' },
  { label: '智谱', baseURL: 'https://open.bigmodel.cn/api/paas/v4', apiKeyEnv: 'ZHIPU_API_KEY' },
  { label: '阿里云百炼', baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiKeyEnv: 'DASHSCOPE_API_KEY' },
  { label: '硅基流动', baseURL: 'https://api.siliconflow.cn/v1', apiKeyEnv: 'SILICONFLOW_API_KEY' },
  { label: 'OpenRouter', baseURL: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENROUTER_API_KEY' },
]

/**
 * 端点区：宿主挂载了哪些 provider、各自能不能用、凭证从哪来。
 *
 * 数据来自 `GET /api/llm`：它同时给出"文件里存了什么"和"现在生效什么"。保存走
 * `PUT /api/llm`，宿主返回同一形状的快照，直接替换本地状态。
 * @param props - 滚动锚点与聚焦标记。
 * @returns 端点区。
 */
function EndpointsSection({
  rootRef,
  focus,
}: {
  rootRef: React.RefObject<HTMLDivElement | null>
  focus: boolean
}) {
  const llm = useAsync<LlmConfigSnapshot>((signal) => readLlmConfig(signal))
  const [savedSnapshot, setSavedSnapshot] = useState<LlmConfigSnapshot>()
  const snapshot = savedSnapshot ?? llm.data
  const reload = () => {
    setSavedSnapshot(undefined)
    llm.reload()
  }

  return (
    <Section
      title="端点"
      rootRef={rootRef}
      focus={focus}
      hint="一个 baseURL + 一把凭证 + 一种协议"
      actions={<Action icon="refresh" label="重新读取端点并刷新模型目录" busy={llm.loading} onClick={reload} />}
    >
      {llm.error === undefined ? null : <Failure message={`读取端点失败：${llm.error}`} onRetry={reload} />}
      {llm.loading && snapshot === undefined ? <Loading rows={3} label="正在读取端点" /> : null}
      {snapshot === undefined ? null : (
        <>
          {snapshot.home === undefined ? null : (
            <p className="sf-note">
              配置文件：<span className="sf-mono">{`${snapshot.home}${snapshot.home.includes('\\') ? '\\' : '/'}llm.json`}</span>
            </p>
          )}
          {snapshot.providers.length === 0 ? (
            <p className="sf-note">宿主没有挂载任何端点。</p>
          ) : (
            <div className="sf-card">
              {snapshot.providers.map((provider) => (
                <EndpointRow
                  key={provider.id}
                  provider={provider}
                  onSaved={(next) => setSavedSnapshot(next)}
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

/**
 * 一个端点：状态、生效的 baseURL、凭证来源，配置表单收在「配置」后面。
 *
 * 默认收起：这一页大多数时候是"看一眼端点还行不行"，不是来改 baseURL 的。
 * @param props - 端点视图与保存回调。
 * @returns 端点卡片。
 */
function EndpointRow({
  provider,
  onSaved,
}: {
  provider: LlmProviderConfig
  /** 保存成功时拿到宿主返回的新快照。 */
  onSaved: (snapshot: LlmConfigSnapshot) => void
}) {
  const [editing, setEditing] = useState(false)
  const [baseURL, setBaseURL] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [apiKeyEnv, setApiKeyEnv] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()

  const dirty = baseURL.trim() !== '' || apiKey.trim() !== '' || apiKeyEnv.trim() !== ''
  const status = !provider.configured
    ? { tone: 'warning' as const, text: '未配置' }
    : provider.catalogError !== undefined && provider.models.length === 0
      ? { tone: 'danger' as const, text: '目录读取失败' }
      : provider.models.length === 0
        ? { tone: 'warning' as const, text: '没有模型' }
        : { tone: 'success' as const, text: `可用 · ${provider.models.length} 个模型` }

  const send = async (update: LlmProviderUpdate, done: string): Promise<void> => {
    setBusy(true)
    setError(undefined)
    setNotice(undefined)
    try {
      const next = await writeLlmConfig(update)
      setBaseURL('')
      setApiKey('')
      setApiKeyEnv('')
      setEditing(false)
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

  const applyPreset = (label: string) => {
    const preset = COMPATIBLE_PRESETS.find((entry) => entry.label === label)
    if (preset === undefined) return
    setBaseURL(preset.baseURL)
    setApiKeyEnv(preset.apiKeyEnv)
  }

  return (
    <div className="sf-row sf-row-block">
      <div className="sf-row-head">
        <span className="sf-row-body">
          <span className="sf-row-title">
            {provider.label === undefined ? provider.id : provider.label}
            {provider.label === undefined ? null : <span className="sf-id">{provider.id}</span>}
          </span>
          <span className="sf-row-meta">
            <Chip tone={status.tone}>{status.text}</Chip>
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
        <Action
          icon={editing ? 'chevron-right' : 'settings'}
          label={editing ? '收起配置' : '配置端点'}
          onClick={() => setEditing(!editing)}
        >
          {editing ? '收起' : '配置'}
        </Action>
      </div>

      {editing ? (
        <div className="sf-form">
          {provider.id === 'openai' ? (
            <label className="sf-field">
              <span>常用端点（只填 baseURL 与环境变量名；这个槽位同时只能连一个）</span>
              <select
                className="sf-input"
                value=""
                onChange={(event) => applyPreset(event.target.value)}
                disabled={busy}
              >
                <option value="">选一个填进去，或自己写</option>
                {COMPATIBLE_PRESETS.map((preset) => (
                  <option key={preset.label} value={preset.label}>
                    {preset.label} · {preset.baseURL}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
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
          {provider.models.length === 0 ? null : (
            <details className="sf-details">
              <summary>这个端点报告的模型（{provider.models.length}）</summary>
              <ul className="sf-model-list">
                {provider.models.map((model) => (
                  <li key={model.id}>
                    <span className="sf-mono">{model.id}</span>
                    {model.label === undefined ? null : <span className="sf-meta-text">{model.label}</span>}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      ) : null}
    </div>
  )
}

/**
 * 部署默认模型：入口没有显式 route 时新建会话用它。
 *
 * 它不是"当前会话在用的模型"：当前会话用输入栏的模型选择器切换，写的是会话头。
 * 把两件事分开放，才不会出现"在这里改了默认，手上的会话没变"的错觉。
 * @returns 部署默认区。
 */
function DeploymentDefaultSection() {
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
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Section
      title="部署默认模型"
      hint="只影响新建会话；当前会话在输入栏的模型选择器里切换"
      actions={<Action icon="refresh" label="重新读取部署默认" busy={llm.loading} onClick={reload} />}
    >
      {llm.error === undefined ? null : <Failure message={`读取模型配置失败：${llm.error}`} onRetry={reload} />}
      {llm.loading && snapshot === undefined ? <Loading rows={2} label="正在读取部署默认" /> : null}
      {snapshot === undefined ? null : (
        <>
          <KeyValues
            rows={[{
              label: '部署默认',
              value: snapshot.default === undefined
                ? <span className="sf-meta-text">未设置（回落到 profile 或内置 deepseek / deepseek-chat）</span>
                : <span className="sf-mono">{snapshot.default.provider} / {snapshot.default.model}</span>,
            }]}
          />
          <div className="sf-form">
            <label className="sf-field">
              <span>从已发现的模型里选</span>
              <select
                className="sf-input"
                value={picked}
                onChange={(event) => setPicked(event.target.value)}
                disabled={busy || candidates.length === 0}
              >
                <option value="">
                  {candidates.length === 0 ? '没有已发现的模型，先去端点里刷新' : '选择一个模型'}
                </option>
                {candidates.map((candidate) => {
                  const value = `${candidate.provider}\u0000${candidate.model}`
                  return <option key={value} value={value}>{candidate.provider} / {candidate.model}</option>
                })}
              </select>
            </label>
            <div className="sf-form-foot">
              <Action
                tone="primary"
                busy={busy}
                disabled={picked === ''}
                onClick={() => {
                  const separator = picked.indexOf('\u0000')
                  if (separator < 0) return
                  void saveDefault({ provider: picked.slice(0, separator), model: picked.slice(separator + 1) })
                }}
              >
                设为默认
              </Action>
              {snapshot.default === undefined ? null : (
                <Action tone="danger" disabled={busy} onClick={() => void saveDefault(null)}>清除默认</Action>
              )}
              <span className="sf-meta-text">写入 llm.json 的 default；新建会话按它选模型，已有会话保持不变。</span>
            </div>
            {error === undefined ? null : <span className="sf-field-error" role="alert">{error}</span>}
            {notice === undefined ? null : <p className="sf-note" data-tone="success" role="status">{notice}</p>}
          </div>
        </>
      )}
    </Section>
  )
}
