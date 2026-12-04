import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Blocks,
  Check,
  Cpu,
  Database,
  Download,
  HardDrive,
  Keyboard,
  Monitor,
  Moon,
  Palette,
  Play,
  RotateCcw,
  Settings2,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Trash2,
  X,
  Zap,
} from 'lucide-react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import type { SettingsTab } from '@new-harness/client-ui-core/types'
import { deleteMode, listModes, readMode, saveMode, validateMode } from '@new-harness/client-ui-core/harness-runtime'
import type { ModeSummary, ModeValidation } from '@new-harness/client-ui-core/harness-runtime'
import { compactNumber, downloadText, formatTokens, statusLabel } from '@new-harness/client-ui-core/format'
import { altLabel, modKey } from '@new-harness/client-ui-core/platform'
import { Logo } from '@new-harness/client-ui-kit/Logo'
import { hasOpenModal } from '@new-harness/client-ui-kit/Modal'

const tabs: Array<{ id: SettingsTab; label: string; icon: typeof Settings2; title: string; description: string }> = [
  { id: 'general', label: '常规', icon: Settings2, title: '常规', description: '语言、默认工作区与启动行为。' },
  { id: 'appearance', label: '外观', icon: Palette, title: '外观', description: '主题、强调色、信息密度与动效。' },
  { id: 'models', label: '模型', icon: Cpu, title: '模型', description: '本地服务提供的模型目录，只读展示。' },
  { id: 'modes', label: '模式', icon: Blocks, title: '构成模式', description: '选择或编辑 Agent 的运行骨架；内置模式可被同名文件覆盖。' },
  { id: 'permissions', label: '权限与沙箱', icon: Shield, title: '权限与沙箱', description: '决定 Harness 可以执行什么，以及何时需要你的批准。' },
  { id: 'shortcuts', label: '快捷键', icon: Keyboard, title: '键盘快捷键', description: '不用离开键盘就能完成的操作。' },
  { id: 'data', label: '数据', icon: Database, title: '数据与存储', description: '服务存储、浏览器本地状态与导出。' },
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
              <span>设置分类</span>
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
            {tab === 'modes' && <ModesSection />}
            {tab === 'permissions' && <PermissionsSection />}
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
        <SettingRow title="默认模型" description="当前由本地服务配置决定；这里只读展示。">
          <span className="chip" style={{ height: 22 }}>{defaultModel?.name ?? '未配置'}</span>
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
            <h3>演示数据</h3>
            <p>任务、洞察、扩展、子代理与用量是只读演示数据，保存在浏览器本地；会话、文件与运行记录来自本地 Harness 服务。</p>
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

  return (
    <div className="settings-stack">
      <section className="settings-card">
        <h3>模型</h3>
        <div className="model-list">
          {models.map((model) => (
            <div className="model-row" key={model.id}>
              <span
                className="model-radio"
                data-active={model.isDefault}
                aria-hidden="true"
              >
                {model.isDefault && <Check size={10} />}
              </span>
              <div className="model-logo">{model.provider.slice(0, 1)}</div>
              <div className="model-info">
                <div className="model-info-top">
                  <b>{model.name}</b>
                  {model.isDefault && <span className="chip" data-tone="accent" style={{ height: 16 }}>默认</span>}
                </div>
                <div className="model-info-meta">
                  <span className="mono">{compactNumber(model.context)} ctx</span>
                </div>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}

function PlusIcon() {
  return <span style={{ fontSize: 13, lineHeight: 1 }}>＋</span>
}

/** 新建模式的起手模板：gate 路由 + react + stop。 */
const MODE_TEMPLATE = `---
description: 我的构成模式
skeleton:
  - id: gate
    gate:
      prompt: Decide whether this task needs tools.
      routes:
        act: work
        answer: done
  - id: work
    react: {}
  - id: done
    stop: {}
---
You solve the task. Follow the gate's conclusion.
`

/**
 * 构成模式作者面：列出模式、读原文、校验、保存、删除，并用某个模式新建会话。
 *
 * 内置模式没有文件，保存会写一个同名文件覆盖它；删除内置模式没有文件可删。
 */
function ModesSection() {
  const pushToast = useUIStore((state) => state.pushToast)
  const createSession = useUIStore((state) => state.createSession)
  const setSettingsOpen = useUIStore((state) => state.setSettingsOpen)
  const [modes, setModes] = useState<readonly ModeSummary[]>([])
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const [content, setContent] = useState('')
  const [validation, setValidation] = useState<ModeValidation | null>(null)
  const [error, setError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [newName, setNewName] = useState('')

  const open = async (name: string): Promise<void> => {
    setSelected(name)
    setValidation(null)
    setError(undefined)
    try {
      const file = await readMode(name)
      setContent(file.content)
    } catch (err) {
      setContent('')
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const load = async (pick?: string): Promise<void> => {
    try {
      const list = await listModes()
      setModes(list)
      const name = pick ?? selected ?? list[0]?.name
      if (name !== undefined) await open(name)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const run = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setError(undefined)
    try {
      await action()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const current = modes.find((mode) => mode.name === selected)
  const textStyle = {
    width: '100%',
    minHeight: 220,
    fontFamily: 'var(--mono, ui-monospace, monospace)',
    fontSize: 12,
    lineHeight: 1.55,
    background: 'var(--bg-sunken, transparent)',
    color: 'inherit',
    border: '1px solid var(--line)',
    borderRadius: 8,
    padding: 10,
    resize: 'vertical',
  } as const

  return (
    <div className="settings-stack">
      <section className="settings-card">
        <h3>构成模式</h3>
        <p className="form-hint">
          模式是 Agent 的运行骨架：节点（think / gate / react / stop）按顺序执行，gate 按输出路由。内置模式可以被同名文件覆盖。
        </p>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
          {modes.map((mode) => (
            <button
              key={mode.name}
              type="button"
              className="chip"
              data-tone={mode.name === selected ? 'accent' : undefined}
              style={{ height: 24 }}
              onClick={() => {
                void open(mode.name)
              }}
            >
              {mode.name}
              {mode.builtin ? ' · 内置' : ''}
              {mode.nodes === undefined ? '' : ` · ${mode.nodes} 节点`}
            </button>
          ))}
        </div>
      </section>

      {selected !== undefined && (
        <section className="settings-card">
          <h3>
            {selected}
            {current?.builtin === true ? '（内置）' : ''}
          </h3>
          <textarea
            aria-label="模式原文"
            value={content}
            spellCheck={false}
            onChange={(event) => {
              setContent(event.target.value)
              setValidation(null)
            }}
            style={textStyle}
          />
          <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => {
                void run(async () => {
                  const next = await validateMode(selected, content)
                  setValidation(next)
                  pushToast('模式校验通过', 'success')
                })
              }}
            >
              校验
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => {
                void run(async () => {
                  await saveMode(selected, content)
                  pushToast('模式已保存', 'success')
                  await load(selected)
                })
              }}
            >
              保存
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy || current?.builtin === true}
              onClick={() => {
                void run(async () => {
                  const deleted = await deleteMode(selected)
                  pushToast(deleted ? '模式已删除' : '内置模式没有文件可删', 'info')
                  setValidation(null)
                  await load()
                })
              }}
            >
              删除
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => {
                createSession(undefined, selected)
                setSettingsOpen(false)
                pushToast(`新会话将使用模式 ${selected}`, 'success')
              }}
            >
              用此模式新建会话
            </button>
          </div>
          {validation !== null && (
            <pre style={{ marginTop: 10, fontSize: 11.5, lineHeight: 1.55, whiteSpace: 'pre-wrap', maxHeight: 220, overflow: 'auto', border: '1px solid var(--line)', borderRadius: 8, padding: 10 }}>
              {validation.skeleton === null ? 'skeleton: 默认 react' : JSON.stringify(validation.skeleton, null, 2)}
            </pre>
          )}
          {error !== undefined && (
            <p style={{ color: 'var(--danger)', fontSize: 12, marginTop: 8 }}>{error}</p>
          )}
        </section>
      )}

      <section className="settings-card">
        <h3>新建模式</h3>
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            value={newName}
            aria-label="新模式名"
            placeholder="模式名，例如 my-gate"
            onChange={(event) => setNewName(event.target.value)}
          />
          <button
            type="button"
            className="btn"
            disabled={newName.trim() === ''}
            onClick={() => {
              const name = newName.trim()
              setNewName('')
              setSelected(name)
              setContent(MODE_TEMPLATE)
              setValidation(null)
              setError(undefined)
              pushToast('填好后点保存', 'info')
            }}
          >
            新建
          </button>
        </div>
      </section>
    </div>
  )
}

function PermissionsSection() {
  const sessions = useUIStore((state) => state.sessions)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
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
              <div
                key={option.id}
                className="permission-option"
                data-active={session?.permission === option.id}
                data-danger={option.id === 'full'}
              >
                <span className="permission-icon"><Icon size={15} /></span>
                <span className="permission-text">
                  <b>{option.label}</b>
                  <span>{option.desc}</span>
                </span>
                <span className="permission-check">
                  {session?.permission === option.id && <Check size={11} />}
                </span>
              </div>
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
          <span className="rule-chip allow mono">npm run test</span>
          <span className="rule-chip allow mono">git status</span>
          <span className="rule-chip ask mono">*</span>
          <span className="rule-chip deny mono">rm -rf *</span>
          <span className="rule-chip deny mono">format *</span>
        </div>
      </section>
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
    </div>
  )
}

function DataSection() {
  const sessions = useUIStore((state) => state.sessions)
  const projects = useUIStore((state) => state.projects)
  const notifications = useUIStore((state) => state.notifications)
  const service = useUIStore((state) => state.service)
  const resetDemo = useUIStore((state) => state.resetDemo)
  const pushToast = useUIStore((state) => state.pushToast)
  const messages = sessions.reduce((total, session) => total + session.messages.length, 0)
  const serviceLabel =
    service.status === 'connected' ? '已连接' : service.status === 'connecting' ? '连接中' : '未连接'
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
        <h3>存储</h3>
        <div className="storage-hero">
          <span className="storage-icon"><HardDrive size={18} /></span>
          <div>
            <b>本机 Harness 服务</b>
            <span>会话 {sessions.length} 个 · 界面已加载消息 {messages} 条 · 运行记录与检查点由服务管理</span>
          </div>
          <span className="chip mono">{serviceLabel}</span>
        </div>
        <div className="storage-legend">
          <span><i style={{ background: 'var(--accent)' }} /> 服务存储：会话、运行记录与检查点，归本机服务所有</span>
          <span><i style={{ background: 'var(--violet)' }} /> 浏览器本地：主题、偏好与演示视图数据</span>
        </div>
      </section>

      <section className="settings-card">
        <h3>导出与清理</h3>
        <SettingRow title="导出全部会话" description="导出当前界面已加载的会话与设置快照；模型服务端的运行原文不在其中。">
          <button type="button" className="btn btn-sm" onClick={exportAll}>
            <Download size={12} /> 导出 JSON
          </button>
        </SettingRow>
        <SettingRow title="删除所有本地数据" description="浏览器本地保存的设置、演示数据与缓存会被移除；服务运行记录不受影响。">
          <button type="button" className="btn btn-sm btn-danger" onClick={() => {
            if (window.confirm('删除所有本地数据并恢复初始状态？')) resetDemo()
          }}>
            <Trash2 size={12} /> 删除
          </button>
        </SettingRow>
      </section>

      <section className="settings-card">
        <h3>关于</h3>
        <SettingRow title="Harness" description="独立 Agent Harness · 本地工作台" badge="0.1.0">
          <span className="mono" style={{ fontSize: 10, color: 'var(--text-3)' }}>本地构建</span>
        </SettingRow>
        <SettingRow
          title="运行方式"
          description="运行由本机 Harness 服务执行；会话与运行记录归服务所有，界面从这里读取。"
          badge="本地服务"
        >
          <span className="mono" style={{ fontSize: 10, color: 'var(--text-3)' }}>
            {serviceLabel}{service.model ? ` · ${service.model}` : ''}
          </span>
        </SettingRow>
        <SettingRow title="本地偏好" description="主题、偏好与演示视图数据保存在浏览器 localStorage。">
          <span className="mono" style={{ fontSize: 10, color: 'var(--text-3)' }}>已保存</span>
        </SettingRow>
      </section>
    </div>
  )
}
