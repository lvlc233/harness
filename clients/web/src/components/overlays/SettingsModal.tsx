import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Blocks,
  Check,
  ChevronRight,
  Cpu,
  Database,
  Download,
  HardDrive,
  Keyboard,
  Monitor,
  Moon,
  Palette,
  Play,
  Plug,
  RefreshCw,
  RotateCcw,
  Settings2,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Sun,
  Trash2,
  Webhook,
  X,
  Zap,
} from 'lucide-react'
import { useUIStore } from '../../lib/store'
import type { SettingsTab } from '../../types'
import { compactNumber, downloadText, formatTokens, relativeTime, statusLabel } from '../../lib/format'
import { altLabel, modKey } from '../../lib/platform'
import { Logo } from '../ui/Logo'
import { AddMcpModal } from '../ui/AddMcpModal'
import { McpLogModal } from '../ui/McpLogModal'
import { hasOpenModal, Modal } from '../ui/Modal'

const tabs: Array<{ id: SettingsTab; label: string; icon: typeof Settings2; title: string; description: string }> = [
  { id: 'general', label: '常规', icon: Settings2, title: '常规', description: '语言、默认工作区与启动行为。' },
  { id: 'appearance', label: '外观', icon: Palette, title: '外观', description: '主题、强调色、信息密度与动效。' },
  { id: 'models', label: '模型', icon: Cpu, title: '模型与提供方', description: '选择默认模型，管理上下文窗口与 API 凭据。' },
  { id: 'permissions', label: '权限与沙箱', icon: Shield, title: '权限与沙箱', description: '决定 Harness 可以执行什么，以及何时需要你的批准。' },
  { id: 'mcp', label: 'MCP', icon: Plug, title: 'MCP 服务器', description: '连接外部工具、资源与提示词。' },
  { id: 'skills', label: '技能', icon: Sparkles, title: '技能', description: '按需加载的工作方法与领域知识。' },
  { id: 'hooks', label: '钩子', icon: Webhook, title: '钩子', description: '在工具调用前后自动执行的动作。' },
  { id: 'shortcuts', label: '快捷键', icon: Keyboard, title: '键盘快捷键', description: '不用离开键盘就能完成的操作。' },
  { id: 'data', label: '数据', icon: Database, title: '数据与存储', description: '会话、运行记录与本地缓存的存放位置。' },
]

function Switch({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean
  onChange: (value: boolean) => void
  label: string
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      className="switch"
      data-on={checked}
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  )
}

function SettingRow({
  title,
  description,
  children,
  badge,
}: {
  title: string
  description?: string
  children: React.ReactNode
  badge?: string
}) {
  return (
    <div className="setting-row">
      <div className="setting-row-text">
        <div className="setting-row-title">
          {title}
          {badge && <span className="chip mono" style={{ height: 17 }}>{badge}</span>}
        </div>
        {description && <p>{description}</p>}
      </div>
      <div className="setting-row-control">{children}</div>
    </div>
  )
}

export function SettingsModal() {
  const tab = useUIStore((state) => state.settingsTab)
  const setTab = useUIStore((state) => state.setSettingsTab)
  const close = () => useUIStore.getState().setSettingsOpen(false)
  const meta = tabs.find((entry) => entry.id === tab) ?? tabs[0]
  const scrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 })
  }, [tab])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !hasOpenModal()) close()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  return createPortal(
    <div className="settings-scrim" onMouseDown={close} role="presentation">
      <div className="settings" onMouseDown={(event) => event.stopPropagation()} role="dialog" aria-label="设置">
        <aside className="settings-nav">
          <div className="settings-brand">
            <Logo size={24} />
            <div>
              <b>Harness</b>
              <span>设置</span>
            </div>
          </div>
          <nav>
            {tabs.map((entry) => {
              const Icon = entry.icon
              return (
                <button
                  type="button"
                  key={entry.id}
                  className="settings-nav-item"
                  data-active={tab === entry.id}
                  onClick={() => setTab(entry.id)}
                >
                  <Icon size={14} />
                  {entry.label}
                  {tab === entry.id && <ChevronRight size={11} className="settings-nav-chev" />}
                </button>
              )
            })}
          </nav>
          <div className="settings-nav-foot">
            <span className="live-dot" />
            <span>本地工作区</span>
            <span className="mono">v0.1.0</span>
          </div>
        </aside>

        <main className="settings-main">
          <header className="settings-head">
            <div>
              <span className="settings-mobile-kicker">设置</span>
              <h2>{meta.title}</h2>
              <p>{meta.description}</p>
            </div>
            <label className="settings-mobile-select">
              <span>分组</span>
              <select
                value={tab}
                aria-label="设置分组"
                onChange={(event) => setTab(event.target.value as SettingsTab)}
              >
                {tabs.map((entry) => (
                  <option value={entry.id} key={entry.id}>
                    {entry.label}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className="icon-btn" onClick={close} aria-label="关闭设置">
              <X size={16} />
            </button>
          </header>

          <div className="settings-scroll" ref={scrollRef}>
            {tab === 'general' && <GeneralSection />}
            {tab === 'appearance' && <AppearanceSection />}
            {tab === 'models' && <ModelsSection />}
            {tab === 'permissions' && <PermissionsSection />}
            {tab === 'mcp' && <McpSection />}
            {tab === 'skills' && <SkillsSection />}
            {tab === 'hooks' && <HooksSection />}
            {tab === 'shortcuts' && <ShortcutsSection />}
            {tab === 'data' && <DataSection />}
          </div>

          <footer className="settings-foot">
            <span>更改会立即生效并保存在本机。</span>
            <button type="button" className="btn btn-primary" onClick={close}>
              完成
            </button>
          </footer>
        </main>
      </div>
    </div>,
    document.body,
  )
}

function GeneralSection() {
  const projects = useUIStore((state) => state.projects)
  const models = useUIStore((state) => state.models)
  const activeProjectId = useUIStore((state) => state.activeProjectId)
  const setActiveProject = useUIStore((state) => state.setActiveProject)
  const setDefaultModel = useUIStore((state) => state.setDefaultModel)
  const resetDemo = useUIStore((state) => state.resetDemo)
  const pushToast = useUIStore((state) => state.pushToast)
  const preferences = useUIStore((state) => state.preferences)
  const setPreference = useUIStore((state) => state.setPreference)

  const defaultModel = models.find((model) => model.isDefault) ?? models[0]

  return (
    <div className="settings-stack">
      <section className="settings-card">
        <h3>工作区</h3>
        <SettingRow title="语言" description="当前版本只提供简体中文；技术名词保留英文。">
          <span className="chip" style={{ height: 22 }}>简体中文</span>
        </SettingRow>
        <SettingRow title="默认工作区" description="新建会话时默认打开的项目。">
          <select
            className="select"
            value={activeProjectId}
            onChange={(event) => setActiveProject(event.target.value)}
          >
            {projects.map((project) => (
              <option value={project.id} key={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </SettingRow>
        <SettingRow title="默认模型" description="新会话使用的模型，可在输入框底栏单独切换。">
          <select
            className="select"
            value={defaultModel?.id}
            onChange={(event) => setDefaultModel(event.target.value)}
          >
            {models.map((model) => (
              <option value={model.id} key={model.id}>
                {model.name}
              </option>
            ))}
          </select>
        </SettingRow>
      </section>

      <section className="settings-card">
        <h3>启动与通知</h3>
        <SettingRow title="恢复上次会话" description="打开应用时回到上次停留的会话；关闭后从首条会话开始。">
          <Switch
            checked={preferences.restoreSession}
            onChange={(value) => setPreference('restoreSession', value)}
            label="恢复上次会话"
          />
        </SettingRow>
        <SettingRow title="发送前确认计划" description="开启计划模式时，先审阅计划再开始执行；关闭则生成计划后直接执行。">
          <Switch
            checked={preferences.confirmPlan}
            onChange={(value) => setPreference('confirmPlan', value)}
            label="发送前确认计划"
          />
        </SettingRow>
        <SettingRow title="应用内通知" description="审批请求与后台任务完成时写入通知中心。">
          <Switch
            checked={preferences.inAppNotifications}
            onChange={(value) => setPreference('inAppNotifications', value)}
            label="应用内通知"
          />
        </SettingRow>
        <SettingRow title="在状态栏显示用量" description="显示上下文占用与 token 总量；关闭后状态栏只保留运行状态。">
          <Switch
            checked={preferences.showUsage}
            onChange={(value) => setPreference('showUsage', value)}
            label="状态栏显示用量"
          />
        </SettingRow>
      </section>

      <section className="settings-card demo-card">
        <div className="demo-head">
          <span className="demo-badge">DEMO</span>
          <div>
            <h3>这个前端是独立演示</h3>
            <p>界面不连接后端内核。消息、工具调用、审批与用量由本地演示运行时驱动，用于检视完整交互。</p>
          </div>
        </div>
        <div className="demo-actions">
          <button type="button" className="btn btn-sm" onClick={() => pushToast('已是最新演示数据', 'info')}>
            <Check size={12} /> 当前状态正常
          </button>
          <button type="button" className="btn btn-sm btn-danger" onClick={() => {
            if (window.confirm('重置演示数据？当前会话与设置会恢复为初始状态。')) resetDemo()
          }}>
            <RotateCcw size={12} /> 重置演示数据
          </button>
        </div>
      </section>
    </div>
  )
}

function AppearanceSection() {
  const theme = useUIStore((state) => state.theme)
  const setTheme = useUIStore((state) => state.setTheme)
  const accent = useUIStore((state) => state.accent)
  const setAccent = useUIStore((state) => state.setAccent)
  const density = useUIStore((state) => state.density)
  const setDensity = useUIStore((state) => state.setDensity)
  const motion = useUIStore((state) => state.motion)
  const toggleMotion = useUIStore((state) => state.toggleMotion)

  return (
    <div className="settings-stack">
      <section className="settings-card">
        <h3>主题</h3>
        <div className="theme-grid">
          <button type="button" className="theme-card" data-active={theme === 'dark'} onClick={() => setTheme('dark')}>
            <span className="theme-preview" data-preview="dark">
              <span className="tp-rail" />
              <span className="tp-side" />
              <span className="tp-main">
                <i />
                <i />
                <i className="short" />
              </span>
            </span>
            <span className="theme-label">
              <Moon size={12} /> Graphite 深色
              {theme === 'dark' && <Check size={12} className="theme-check" />}
            </span>
          </button>
          <button type="button" className="theme-card" data-active={theme === 'light'} onClick={() => setTheme('light')}>
            <span className="theme-preview" data-preview="light">
              <span className="tp-rail" />
              <span className="tp-side" />
              <span className="tp-main">
                <i />
                <i />
                <i className="short" />
              </span>
            </span>
            <span className="theme-label">
              <Sun size={12} /> Paper 浅色
              {theme === 'light' && <Check size={12} className="theme-check" />}
            </span>
          </button>
        </div>
      </section>

      <section className="settings-card">
        <h3>强调色</h3>
        <div className="accent-grid">
          {[
            { id: 'ember' as const, label: '琥珀', color: '#e8a46b' },
            { id: 'moss' as const, label: '苔绿', color: '#a9c98a' },
            { id: 'tide' as const, label: '潮蓝', color: '#8fb2e8' },
          ].map((option) => (
            <button
              type="button"
              className="accent-card"
              key={option.id}
              data-active={accent === option.id}
              onClick={() => setAccent(option.id)}
            >
              <span className="accent-swatch" style={{ background: option.color }} />
              <span>{option.label}</span>
              {accent === option.id && <Check size={12} />}
            </button>
          ))}
        </div>
      </section>

      <section className="settings-card">
        <h3>密度与动效</h3>
        <SettingRow title="信息密度" description="紧凑模式缩小行高与留白，适合长时间工作。">
          <div className="segmented">
            <button type="button" data-active={density === 'compact'} onClick={() => setDensity('compact')}>
              紧凑
            </button>
            <button type="button" data-active={density === 'comfortable'} onClick={() => setDensity('comfortable')}>
              宽松
            </button>
          </div>
        </SettingRow>
        <SettingRow title="界面动效" description="卡片入场、流式光标与面板过渡。">
          <Switch checked={motion} onChange={toggleMotion} label="界面动效" />
        </SettingRow>
        <SettingRow title="等宽字体渲染运行信息" description="模型名、耗时、路径与 token 使用等宽字体。" badge="已固定">
          <span className="mono" style={{ fontSize: 10, color: 'var(--text-3)' }}>JetBrains Mono</span>
        </SettingRow>
      </section>

      <section className="settings-card">
        <h3>预览</h3>
        <div className="appearance-preview">
          <div className="ap-head">
            <span className="ap-dot" />
            <span className="ap-line" />
            <span className="ap-chip" />
          </div>
          <div className="ap-bubble">把会话、工具和审批放在同一屏里。</div>
          <div className="ap-card">
            <span className="ap-card-icon" />
            <span className="ap-card-lines">
              <i />
              <i className="short" />
            </span>
            <span className="ap-ok">✓</span>
          </div>
          <div className="ap-composer">
            <span />
            <span className="ap-send" />
          </div>
        </div>
      </section>
    </div>
  )
}

function ModelsSection() {
  const models = useUIStore((state) => state.models)
  const setDefaultModel = useUIStore((state) => state.setDefaultModel)
  const toggleModel = useUIStore((state) => state.toggleModel)
  const configureProvider = useUIStore((state) => state.configureProvider)
  const pushToast = useUIStore((state) => state.pushToast)
  const [credentialProvider, setCredentialProvider] = useState<string | null>(null)
  const [credentialValue, setCredentialValue] = useState('')
  const [addProviderOpen, setAddProviderOpen] = useState(false)
  const [providerName, setProviderName] = useState('')
  const [providerBase, setProviderBase] = useState('')
  const [providerKey, setProviderKey] = useState('')
  const [extraProviders, setExtraProviders] = useState<string[]>(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem('harness.extraProviders') ?? '[]')
      return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry === 'string') : []
    } catch {
      return []
    }
  })

  const enabled = models.filter((model) => model.enabled).length
  const anthropicReady = models.find((model) => model.id === 'claude-sonnet-4.6')?.note !== '未配置 API Key'
  const localReady = models.find((model) => model.id === 'qwen3.5-32b')?.note !== '本机模型未启动'
  const configuredProviders = 2 + (anthropicReady ? 1 : 0) + (localReady ? 1 : 0) + extraProviders.length

  const openCredential = (provider: string) => {
    setCredentialProvider(provider)
    setCredentialValue('')
  }

  const saveCredential = () => {
    if (!credentialProvider || !credentialValue.trim()) return
    try {
      localStorage.setItem(`harness.credential.${credentialProvider}`, 'configured')
    } catch {
      /* storage might be unavailable */
    }
    if (credentialProvider === 'Anthropic' || credentialProvider === '本地') {
      configureProvider(credentialProvider)
    }
    pushToast(`${credentialProvider} 凭据已保存（演示）`, 'success')
    setCredentialProvider(null)
    setCredentialValue('')
  }

  const saveProvider = () => {
    const name = providerName.trim()
    if (!name) return
    const next = [...extraProviders, name]
    setExtraProviders(next)
    try {
      localStorage.setItem('harness.extraProviders', JSON.stringify(next))
    } catch {
      /* storage might be unavailable */
    }
    setAddProviderOpen(false)
    setProviderName('')
    setProviderBase('')
    setProviderKey('')
    pushToast('提供方已添加（演示）', 'success')
  }

  return (
    <div className="settings-stack">
      <div className="settings-summary">
        <div>
          <b>{enabled}</b>
          <span>个模型已启用</span>
        </div>
        <div>
          <b>{models.filter((model) => model.isDefault).length}</b>
          <span>个默认模型</span>
        </div>
        <div>
          <b>{configuredProviders}</b>
          <span>个提供方已配置</span>
        </div>
        <button type="button" className="btn btn-sm" onClick={() => setAddProviderOpen(true)}>
          <PlusIcon /> 添加提供方
        </button>
      </div>

      <section className="settings-card">
        <h3>模型</h3>
        <div className="model-list">
          {models.map((model) => (
            <div className="model-row" key={model.id} data-disabled={!model.enabled}>
              <button
                type="button"
                className="model-radio"
                data-active={model.isDefault}
                onClick={() => setDefaultModel(model.id)}
                aria-label={`设为默认：${model.name}`}
              >
                {model.isDefault && <Check size={10} />}
              </button>
              <div className="model-logo">{model.provider.slice(0, 1)}</div>
              <div className="model-info">
                <div className="model-info-top">
                  <b>{model.name}</b>
                  {model.isDefault && <span className="chip" data-tone="accent" style={{ height: 16 }}>默认</span>}
                  {model.provider.includes('本地') && <span className="chip" style={{ height: 16 }}>本机</span>}
                </div>
                <div className="model-info-meta">
                  <span className="mono">{compactNumber(model.context)} ctx</span>
                  <span className="mono">${model.priceIn} / ${model.priceOut} per 1M</span>
                  <span className="mono">{model.latency}</span>
                  <span>{model.note}</span>
                </div>
              </div>
              <Switch
                checked={model.enabled}
                onChange={() => toggleModel(model.id)}
                label={`${model.enabled ? '停用' : '启用'} ${model.name}`}
                disabled={!model.enabled && /未配置|未启动/.test(model.note ?? '')}
              />
            </div>
          ))}
        </div>
      </section>

      <section className="settings-card">
        <h3>提供方</h3>
        <SettingRow title="DeepSeek" description="已配置 API Key · 2 个模型" badge="已配置">
          <button type="button" className="btn btn-sm" onClick={() => openCredential('DeepSeek')}>
            管理凭据
          </button>
        </SettingRow>
        <SettingRow title="OpenAI" description="已配置 API Key · 1 个模型" badge="已配置">
          <button type="button" className="btn btn-sm" onClick={() => openCredential('OpenAI')}>
            管理凭据
          </button>
        </SettingRow>
        <SettingRow
          title="Anthropic"
          description={anthropicReady ? '已配置 API Key · 1 个模型' : '未配置 API Key，模型不可用'}
          badge={anthropicReady ? '已配置' : '未配置'}
        >
          <button type="button" className="btn btn-sm" onClick={() => openCredential('Anthropic')}>
            {anthropicReady ? '管理凭据' : '添加 Key'}
          </button>
        </SettingRow>
        <SettingRow
          title="本地 llama.cpp"
          description={localReady ? '本地模型端点已连接' : '未检测到运行中的本地模型端点'}
          badge={localReady ? '已配置' : '未启动'}
        >
          <button type="button" className="btn btn-sm" onClick={() => openCredential('本地')}>
            {localReady ? '管理端点' : '配置端点'}
          </button>
        </SettingRow>
        {extraProviders.map((provider) => (
          <SettingRow key={provider} title={provider} description="本地添加的提供方（演示）" badge="已配置">
            <button type="button" className="btn btn-sm" onClick={() => openCredential(provider)}>
              管理凭据
            </button>
          </SettingRow>
        ))}
      </section>

      <Modal
        open={Boolean(credentialProvider)}
        onClose={() => setCredentialProvider(null)}
        title={`${credentialProvider ?? ''} 凭据`}
        description="凭据只保存在本机；演示环境不会发起真实请求。"
        width={460}
      >
        <div className="form-field">
          <label htmlFor="provider-credential">API Key</label>
          <input
            id="provider-credential"
            type="password"
            value={credentialValue}
            onChange={(event) => setCredentialValue(event.target.value)}
            placeholder="sk-…"
            autoFocus
            onKeyDown={(event) => {
              if (event.key === 'Enter') saveCredential()
            }}
          />
          <span className="form-hint">保存后会出现在本机凭据列表；不会上传。</span>
        </div>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={() => setCredentialProvider(null)}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!credentialValue.trim()}
            onClick={saveCredential}
          >
            保存凭据
          </button>
        </div>
      </Modal>

      <Modal
        open={addProviderOpen}
        onClose={() => setAddProviderOpen(false)}
        title="添加提供方"
        description="只保存到本机；演示环境不会发起真实请求。"
        width={480}
      >
        <div className="form-field">
          <label htmlFor="provider-name">名称</label>
          <input
            id="provider-name"
            value={providerName}
            onChange={(event) => setProviderName(event.target.value)}
            placeholder="例如 Together"
            autoFocus
          />
        </div>
        <div className="form-field">
          <label htmlFor="provider-base">基础 URL（可选）</label>
          <input
            id="provider-base"
            className="mono"
            value={providerBase}
            onChange={(event) => setProviderBase(event.target.value)}
            placeholder="https://api.example.com/v1"
          />
        </div>
        <div className="form-field">
          <label htmlFor="provider-key">API Key</label>
          <input
            id="provider-key"
            type="password"
            value={providerKey}
            onChange={(event) => setProviderKey(event.target.value)}
            placeholder="sk-…"
            onKeyDown={(event) => {
              if (event.key === 'Enter') saveProvider()
            }}
          />
        </div>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={() => setAddProviderOpen(false)}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!providerName.trim()}
            onClick={saveProvider}
          >
            添加
          </button>
        </div>
      </Modal>
    </div>
  )
}

function PlusIcon() {
  return <span style={{ fontSize: 13, lineHeight: 1 }}>＋</span>
}

function PermissionsSection() {
  const sessions = useUIStore((state) => state.sessions)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const setPermission = useUIStore((state) => state.setPermission)
  const pushToast = useUIStore((state) => state.pushToast)
  const preferences = useUIStore((state) => state.preferences)
  const setPreference = useUIStore((state) => state.setPreference)
  const session = sessions.find((entry) => entry.id === activeSessionId)
  const fullAccess = session?.permission === 'full'

  const options = [
    { id: 'ask' as const, label: '每次询问', desc: '所有命令与写入前都停下来等待批准。最安全，也最慢。', icon: Shield },
    { id: 'auto' as const, label: '仅风险操作', desc: '只读工具自动放行；写入、网络与执行命令仍需批准。', icon: ShieldCheck },
    { id: 'full' as const, label: '完全访问', desc: '不再询问，工具直接执行。只建议在隔离工作区中使用。', icon: ShieldAlert },
  ]

  return (
    <div className="settings-stack">
      <section className="settings-card">
        <h3>当前会话的权限模式</h3>
        <div className="permission-options">
          {options.map((option) => {
            const Icon = option.icon
            return (
              <button
                type="button"
                key={option.id}
                className="permission-option"
                data-active={session?.permission === option.id}
                data-danger={option.id === 'full'}
                onClick={() => {
                  setPermission(option.id)
                  pushToast(`权限模式已切换为「${option.label}」`, option.id === 'full' ? 'warning' : 'success')
                }}
              >
                <span className="permission-icon"><Icon size={15} /></span>
                <span className="permission-text">
                  <b>{option.label}</b>
                  <span>{option.desc}</span>
                </span>
                <span className="permission-check">
                  {session?.permission === option.id && <Check size={11} />}
                </span>
              </button>
            )
          })}
        </div>
      </section>

      <section className="settings-card sandbox-card">
        <div className="sandbox-head">
          <span className="sandbox-icon"><ShieldAlert size={16} /></span>
          <div>
            <h3>本地执行 · 无操作系统沙箱</h3>
            <p>Harness 直接以当前用户权限运行命令。它不等同于隔离容器，也不应被视为安全边界。</p>
          </div>
          <span className="chip" data-tone="warning">未隔离</span>
        </div>
        <div className="sandbox-paths">
          <div className="sandbox-path-row">
            <span className="mono">G:\work\harness</span>
            <span className="path-badge allow">读写</span>
          </div>
          <div className="sandbox-path-row">
            <span className="mono">C:\Users\李孝在\.harness</span>
            <span className="path-badge allow">读写</span>
          </div>
          <div className="sandbox-path-row">
            <span className="mono">C:\Windows</span>
            <span className="path-badge deny">拒绝</span>
          </div>
        </div>
      </section>

      <section className="settings-card">
        <h3>审批规则</h3>
        {session?.permission === 'full' && (
          <div className="permission-warning">
            <ShieldAlert size={12} />
            当前是「完全访问」，下列审批规则不会拦截工具调用；切回其他模式后恢复。
          </div>
        )}
        <SettingRow title="工作区外写入" description="写入项目目录之外的路径时强制二次确认。">
          <Switch
            checked={preferences.askOutsideWrite}
            onChange={(value) => setPreference('askOutsideWrite', value)}
            label="工作区外写入"
            disabled={fullAccess}
          />
        </SettingRow>
        <SettingRow title="网络请求" description="工具发起外部网络请求时需要批准。">
          <Switch
            checked={preferences.askNetwork}
            onChange={(value) => setPreference('askNetwork', value)}
            label="网络请求"
            disabled={fullAccess}
          />
        </SettingRow>
        <SettingRow title="命令白名单" description="只读命令自动放行，其余命令进入审批。" badge="3 条">
          <button
            type="button"
            className="btn btn-sm"
            disabled={fullAccess}
            onClick={() => pushToast('规则编辑器将在接入内核后启用', 'info')}
          >
            编辑
          </button>
        </SettingRow>
        <div className="rule-list">
          <span className="rule-chip allow mono">npm run check</span>
          <span className="rule-chip allow mono">npm test</span>
          <span className="rule-chip allow mono">git status</span>
          <span className="rule-chip ask mono">*</span>
          <span className="rule-chip deny mono">rm -rf *</span>
          <span className="rule-chip deny mono">format *</span>
        </div>
      </section>
    </div>
  )
}

function McpSection() {
  const servers = useUIStore((state) => state.mcpServers)
  const toggle = useUIStore((state) => state.toggleMcp)
  const [logServerId, setLogServerId] = useState<string | null>(null)
  const [addServerOpen, setAddServerOpen] = useState(false)
  const connected = servers.filter((server) => server.status === 'connected').length
  const tools = servers.reduce((total, server) => total + server.tools.length, 0)

  return (
    <div className="settings-stack">
      <div className="settings-summary">
        <div>
          <b>{connected}</b>
          <span>已连接</span>
        </div>
        <div>
          <b>{servers.length}</b>
          <span>个服务器</span>
        </div>
        <div>
          <b>{tools}</b>
          <span>个工具</span>
        </div>
        <button type="button" className="btn btn-sm" onClick={() => setAddServerOpen(true)}>
          <PlusIcon /> 添加服务器
        </button>
      </div>
      <section className="settings-card">
        <h3>服务器</h3>
        <div className="settings-list">
          {servers.map((server) => (
            <div className="settings-list-row" key={server.id} data-disabled={server.status === 'disabled'}>
              <span className="status-dot" data-status={server.status} />
              <div className="settings-list-main">
                <b>{server.name}</b>
                <span className="mono">
                  {server.transport} · {server.tools.length} tools · {server.resources} resources
                </span>
              </div>
              <span className="settings-status-label mono">{statusLabel(server.status)}</span>
              <button
                type="button"
                className="chip mono settings-log-chip"
                onClick={() => setLogServerId(server.id)}
              >
                日志
              </button>
              <Switch checked={server.status !== 'disabled'} onChange={() => toggle(server.id)} label={`${server.status !== 'disabled' ? '停用' : '启用'} ${server.name}`} />
            </div>
          ))}
        </div>
      </section>
      <McpLogModal
        server={servers.find((server) => server.id === logServerId) ?? null}
        onClose={() => setLogServerId(null)}
      />
      <AddMcpModal open={addServerOpen} onClose={() => setAddServerOpen(false)} />
    </div>
  )
}

function SkillsSection() {
  const skills = useUIStore((state) => state.skills)
  const toggle = useUIStore((state) => state.toggleSkill)
  const setSettingsOpen = useUIStore((state) => state.setSettingsOpen)
  const setComposerDraft = useUIStore((state) => state.setComposerDraft)
  const setView = useUIStore((state) => state.setView)
  const pushToast = useUIStore((state) => state.pushToast)

  return (
    <div className="settings-stack">
      <section className="settings-card">
        <h3>已安装的技能</h3>
        <div className="skill-settings-list">
          {skills.map((skill) => (
            <div className="skill-settings-row" key={skill.id}>
              <div className="skill-settings-icon"><Sparkles size={13} /></div>
              <div className="skill-settings-main">
                <b>{skill.name}</b>
                <span>{skill.description}</span>
                <span className="skill-settings-meta mono">
                  {skill.command} · {skill.source}
                </span>
              </div>
              <span className="chip mono" style={{ height: 18 }}>{skill.uses} 次</span>
              <button
                type="button"
                className="btn btn-sm skill-run-btn"
                disabled={!skill.enabled}
                onClick={() => {
                  setSettingsOpen(false)
                  setComposerDraft(`${skill.command} `)
                  setView('chat')
                  window.dispatchEvent(new Event('harness:focus-composer'))
                  pushToast(`已填入 ${skill.command}`, 'info')
                }}
              >
                <Play size={10} /> 运行
              </button>
              <Switch checked={skill.enabled} onChange={() => toggle(skill.id)} label={`${skill.enabled ? '停用' : '启用'} ${skill.name}`} />
            </div>
          ))}
        </div>
      </section>
      <button type="button" className="btn" onClick={() => pushToast('技能目录：~/.harness/skills', 'info')}>
        <PlusIcon /> 打开技能目录
      </button>
    </div>
  )
}

function HooksSection() {
  const hooks = useUIStore((state) => state.hooks)
  const toggle = useUIStore((state) => state.toggleHook)
  const runHook = useUIStore((state) => state.runHook)
  const pushToast = useUIStore((state) => state.pushToast)

  return (
    <div className="settings-stack">
      <section className="settings-card">
        <h3>钩子</h3>
        <div className="hook-list">
          {hooks.map((hook) => (
            <div className="hook-row" key={hook.id}>
              <div className="hook-event mono">{hook.event}</div>
              <div className="hook-main">
                <b>{hook.name}</b>
                <span>{hook.description}</span>
                <code>{hook.action}</code>
              </div>
              <span className="hook-last">最近 {hook.lastRun ?? '从未'}</span>
              <button
                type="button"
                className="btn btn-sm hook-run-btn"
                disabled={!hook.enabled}
                onClick={() => runHook(hook.id)}
              >
                <Play size={10} /> 运行
              </button>
              <Switch checked={hook.enabled} onChange={() => toggle(hook.id)} label={`${hook.enabled ? '停用' : '启用'} ${hook.name}`} />
            </div>
          ))}
        </div>
      </section>
      <button type="button" className="btn" onClick={() => pushToast('钩子编辑器需要后端权限层支持', 'info')}>
        <PlusIcon /> 新建钩子
      </button>
    </div>
  )
}

function ShortcutsSection() {
  const groups = [
    {
      title: '全局',
      items: [
        ['命令面板', modKey('K')],
        ['新建会话', modKey('N')],
        ['切换侧栏', modKey('B')],
        ['设置', modKey(',')],
        ['终端', modKey('`')],
      ],
    },
    {
      title: '会话',
      items: [
        ['发送消息', 'Enter'],
        ['换行', 'Shift Enter'],
        ['停止运行', 'Esc Esc'],
        ['搜索会话', modKey('F')],
        ['回到最新', modKey('↓')],
      ],
    },
    {
      title: '运行面板',
      items: [
        ['轨迹', `${altLabel} 1`],
        ['文件', `${altLabel} 2`],
        ['变更', `${altLabel} 3`],
        ['上下文', `${altLabel} 4`],
      ],
    },
  ]

  return (
    <div className="settings-stack">
      {groups.map((group) => (
        <section className="settings-card" key={group.title}>
          <h3>{group.title}</h3>
          <div className="shortcut-table">
            {group.items.map(([label, keys]) => (
              <div className="shortcut-row" key={label}>
                <span>{label}</span>
                <span className="shortcut-keys">
                  {keys.split(' ').map((key, index) => (
                    <span className="kbd" key={`${key}-${index}`}>{key}</span>
                  ))}
                </span>
              </div>
            ))}
          </div>
        </section>
      ))}
      <p className="settings-note">快捷键目前为固定布局，自定义绑定将在后续版本开放。</p>
    </div>
  )
}

function DataSection() {
  const sessions = useUIStore((state) => state.sessions)
  const projects = useUIStore((state) => state.projects)
  const notifications = useUIStore((state) => state.notifications)
  const resetDemo = useUIStore((state) => state.resetDemo)
  const pushToast = useUIStore((state) => state.pushToast)
  const [cacheCleared, setCacheCleared] = useState(() => {
    try {
      return localStorage.getItem('harness.cacheCleared') === '1'
    } catch {
      return false
    }
  })
  const messages = sessions.reduce((total, session) => total + session.messages.length, 0)
  const cacheSize = cacheCleared ? 0 : 4.8
  const totalSize = 18.4 - (cacheCleared ? 4.8 : 0)
  const exportAll = () => {
    downloadText(
      'harness-workspace-export.json',
      JSON.stringify({ exportedAt: new Date().toISOString(), projects, sessions, notifications }, null, 2),
      'application/json;charset=utf-8',
    )
    pushToast('工作区数据已导出', 'success')
  }

  return (
    <div className="settings-stack">
      <section className="settings-card">
        <h3>本地存储</h3>
        <div className="storage-hero">
          <span className="storage-icon"><HardDrive size={18} /></span>
          <div>
            <b className="mono">G:\work\harness\.local</b>
            <span>会话 {sessions.length} 个 · 消息 {messages} 条 · 约 {totalSize.toFixed(1)} MB</span>
          </div>
          <span className="chip mono">本地</span>
        </div>
        <div className="storage-bar">
          <span style={{ width: cacheCleared ? '48%' : '34%' }} />
          <span style={{ width: cacheCleared ? '30%' : '22%', opacity: 0.7 }} />
          <span style={{ width: cacheCleared ? '0%' : '12%', opacity: 0.4 }} />
        </div>
        <div className="storage-legend">
          <span><i style={{ background: 'var(--accent)' }} /> 会话与运行记录 · 8.2 MB</span>
          <span><i style={{ background: 'var(--info)' }} /> 检查点与快照 · 5.4 MB</span>
          <span><i style={{ background: 'var(--violet)' }} /> 缓存 · {cacheSize.toFixed(1)} MB</span>
        </div>
      </section>

      <section className="settings-card">
        <h3>导出与清理</h3>
        <SettingRow title="导出全部会话" description="JSON 包含项目、会话、消息与通知，不包含附件原始文件。">
          <button type="button" className="btn btn-sm" onClick={exportAll}>
            <Download size={12} /> 导出 JSON
          </button>
        </SettingRow>
        <SettingRow title="清理运行缓存" description="删除可重新生成的缓存文件，保留会话、检查点与变更记录。">
          <button
            type="button"
            className="btn btn-sm"
            disabled={cacheCleared}
            onClick={() => {
              try {
                localStorage.setItem('harness.cacheCleared', '1')
              } catch {
                /* storage might be unavailable */
              }
              setCacheCleared(true)
              pushToast('缓存已清理 · 释放 4.8 MB', 'success')
            }}
          >
            <RefreshCw size={12} /> {cacheCleared ? '已清理' : '清理'}
          </button>
        </SettingRow>
        <SettingRow title="删除所有本地数据" description="会话、设置、检查点与缓存都会被移除。">
          <button type="button" className="btn btn-sm btn-danger" onClick={() => {
            if (window.confirm('删除所有本地数据并恢复初始状态？')) resetDemo()
          }}>
            <Trash2 size={12} /> 删除
          </button>
        </SettingRow>
      </section>

      <section className="settings-card">
        <h3>关于</h3>
        <SettingRow title="Harness" description="独立 Agent Harness · 前端原型" badge="0.1.0">
          <span className="mono" style={{ fontSize: 10, color: 'var(--text-3)' }}>build 2026.11.14</span>
        </SettingRow>
        <SettingRow title="运行方式" description="没有后端连接；运行为本地演示。" badge="DEMO">
          <span className="mono" style={{ fontSize: 10, color: 'var(--text-3)' }}>offline</span>
        </SettingRow>
        <SettingRow title="最近写入" description="本地状态最后保存的时间。">
          <span className="mono" style={{ fontSize: 10, color: 'var(--text-3)' }}>{relativeTime(Date.now() - 4000)}</span>
        </SettingRow>
      </section>
    </div>
  )
}
