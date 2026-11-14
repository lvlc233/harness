import { useState } from 'react'
import {
  ArrowUpRight,
  Blocks,
  Check,
  ChevronRight,
  Code2,
  ExternalLink,
  FileCode2,
  MoreHorizontal,
  Plug,
  Plus,
  Power,
  RefreshCw,
  Sparkles,
  Webhook,
  Wrench,
  X,
} from 'lucide-react'
import { useUIStore } from '../../lib/store'
import type { McpServer } from '../../types'
import { McpLogModal } from '../ui/McpLogModal'
import { Modal } from '../ui/Modal'

type ExtTab = 'mcp' | 'skills' | 'hooks'

export function ExtensionsView() {
  const servers = useUIStore((state) => state.mcpServers)
  const skills = useUIStore((state) => state.skills)
  const hooks = useUIStore((state) => state.hooks)
  const [tab, setTab] = useState<ExtTab>('mcp')
  const [addOpen, setAddOpen] = useState(false)
  const [logServerId, setLogServerId] = useState<string | null>(null)

  const connected = servers.filter((server) => server.status === 'connected').length
  const tools = servers.reduce((total, server) => total + server.tools.length, 0)
  const enabledSkills = skills.filter((skill) => skill.enabled).length
  const enabledHooks = hooks.filter((hook) => hook.enabled).length

  return (
    <div className="view-shell">
      <header className="view-head">
        <div className="view-title">
          <span className="view-eyebrow">EXTENSIONS</span>
          <h1>扩展</h1>
          <span className="view-path">MCP 服务器、技能与钩子</span>
        </div>
        <div className="view-actions">
          <span className="chip mono">{connected} / {servers.length} 已连接</span>
          <span className="chip mono">{tools} 个工具</span>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => setAddOpen(true)}>
            <Plus size={12} /> 添加
          </button>
        </div>
      </header>

      <div className="view-scroll">
        <div className="extensions-inner">
          <div className="ext-toolbar">
            <div className="view-tabs">
              <button type="button" data-active={tab === 'mcp'} onClick={() => setTab('mcp')}>
                <Plug size={13} /> MCP 服务器 <span className="tab-count">{servers.length}</span>
              </button>
              <button type="button" data-active={tab === 'skills'} onClick={() => setTab('skills')}>
                <Sparkles size={13} /> 技能 <span className="tab-count">{skills.length}</span>
              </button>
              <button type="button" data-active={tab === 'hooks'} onClick={() => setTab('hooks')}>
                <Webhook size={13} /> 钩子 <span className="tab-count">{hooks.length}</span>
              </button>
            </div>
            <div className="ext-summary mono">
              {enabledSkills} 技能启用 · {enabledHooks} 钩子启用
            </div>
          </div>

          {tab === 'mcp' && (
            <>
              <div className="ext-note">
                <Plug size={13} />
                <span>MCP 服务器为 Harness 提供工具与资源。写入与网络类工具受权限层约束。</span>
                <button type="button" onClick={() => useUIStore.getState().setSettingsOpen(true, 'permissions')}>
                  查看权限规则 <ChevronRight size={10} />
                </button>
              </div>
              <div className="mcp-grid">
                {servers.map((server) => (
                  <McpCard server={server} key={server.id} onLog={() => setLogServerId(server.id)} />
                ))}
                <button type="button" className="mcp-add" onClick={() => setAddOpen(true)}>
                  <span className="mcp-add-icon"><Plus size={16} /></span>
                  <b>添加 MCP 服务器</b>
                  <span>stdio / HTTP / SSE</span>
                </button>
              </div>
            </>
          )}

          {tab === 'skills' && (
            <div className="skills-grid">
              {skills.map((skill) => {
                const toggle = useUIStore.getState().toggleSkill
                const setDraft = useUIStore.getState().setComposerDraft
                const setView = useUIStore.getState().setView
                const pushToast = useUIStore.getState().pushToast
                return (
                  <div className="skill-card" key={skill.id} data-enabled={skill.enabled}>
                    <div className="skill-card-head">
                      <span className="skill-icon"><Sparkles size={14} /></span>
                      <div className="skill-title">
                        <b>{skill.name}</b>
                        <span className="mono">{skill.command}</span>
                      </div>
                      <span className="chip mono">{skill.category}</span>
                    </div>
                    <p className="skill-desc">{skill.description}</p>
                    <div className="skill-meta">
                      <span className="mono">{skill.source}</span>
                      <span>·</span>
                      <span>{skill.uses} 次使用</span>
                      <span>·</span>
                      <span>{skill.updatedAt}</span>
                    </div>
                    <div className="skill-foot">
                      <button
                        type="button"
                        className="skill-toggle"
                        data-on={skill.enabled}
                        onClick={() => toggle(skill.id)}
                      >
                        <Power size={11} />
                        {skill.enabled ? '已启用' : '已停用'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={!skill.enabled}
                        onClick={() => {
                          setDraft(`${skill.command} `)
                          setView('chat')
                          window.dispatchEvent(new Event('harness:focus-composer'))
                          pushToast(`已填入 ${skill.command}`, 'info')
                        }}
                      >
                        在会话中运行 <ArrowUpRight size={11} />
                      </button>
                    </div>
                  </div>
                )
              })}
              <button type="button" className="skill-add" onClick={() => useUIStore.getState().pushToast('技能目录：~/.harness/skills', 'info')}>
                <Plus size={16} />
                <b>添加技能</b>
                <span>从本地目录或 Git 仓库安装</span>
              </button>
            </div>
          )}

          {tab === 'hooks' && (
            <div className="hooks-list">
              {hooks.map((hook) => {
                const toggle = useUIStore.getState().toggleHook
                return (
                  <div className="hook-card" key={hook.id} data-enabled={hook.enabled}>
                    <span className="hook-icon"><Webhook size={14} /></span>
                    <div className="hook-card-main">
                      <div className="hook-card-top">
                        <b>{hook.name}</b>
                        <span className="hook-event mono">{hook.event}</span>
                        {hook.enabled ? <span className="chip" data-tone="success" style={{ height: 18 }}>运行中</span> : <span className="chip" style={{ height: 18 }}>已停用</span>}
                      </div>
                      <p>{hook.description}</p>
                      <code className="hook-action">{hook.action}</code>
                    </div>
                    <div className="hook-card-side">
                      <span className="mono">最近 {hook.lastRun ?? '从未'}</span>
                      <button
                        type="button"
                        className={hook.enabled ? 'switch' : 'switch'}
                        data-on={hook.enabled}
                        onClick={() => toggle(hook.id)}
                        role="switch"
                        aria-checked={hook.enabled}
                        aria-label={`${hook.enabled ? '停用' : '启用'} ${hook.name}`}
                      >
                        <span />
                      </button>
                    </div>
                  </div>
                )
              })}
              <button type="button" className="hook-add" onClick={() => useUIStore.getState().pushToast('钩子编辑器需要事件与动作', 'info')}>
                <Plus size={14} /> 新建钩子
              </button>
            </div>
          )}
        </div>
      </div>

      <AddMcpModal open={addOpen} onClose={() => setAddOpen(false)} />
      <McpLogModal
        server={servers.find((server) => server.id === logServerId) ?? null}
        onClose={() => setLogServerId(null)}
      />
    </div>
  )
}

function McpCard({ server, onLog }: { server: McpServer; onLog: () => void }) {
  const toggle = useUIStore((state) => state.toggleMcp)
  const restart = useUIStore((state) => state.restartMcp)
  const remove = useUIStore((state) => state.removeMcpServer)
  const pushToast = useUIStore((state) => state.pushToast)
  const enabled = server.status !== 'disabled'

  return (
    <div className="mcp-card" data-status={server.status}>
      <div className="mcp-head">
        <span className="status-dot" data-status={server.status} />
        <div className="mcp-title">
          <b>{server.name}</b>
          <span className="mono">{server.transport} · v{server.version}</span>
        </div>
        <span className="mcp-state mono">
          {server.status === 'connected' ? 'CONNECTED' : server.status === 'error' ? 'ERROR' : server.status === 'connecting' ? 'CONNECTING' : 'DISABLED'}
        </span>
        <button
          type="button"
          className="switch"
          data-on={enabled}
          onClick={() => toggle(server.id)}
          role="switch"
          aria-checked={enabled}
          aria-label={`${enabled ? '停用' : '启用'} ${server.name}`}
        >
          <span />
        </button>
      </div>
      <p className="mcp-desc">{server.description}</p>
      <pre className="mcp-command">{server.command}</pre>
      <div className="mcp-stats">
        <span><Wrench size={10} /> {server.tools.length} tools</span>
        <span><FileCode2 size={10} /> {server.resources} resources</span>
        <span><Code2 size={10} /> {server.prompts} prompts</span>
      </div>
      <div className="mcp-tools">
        {server.tools.slice(0, 5).map((tool) => (
          <span className="mcp-tool mono" key={tool}>{tool}</span>
        ))}
        {server.tools.length > 5 && <span className="mcp-tool mono">+{server.tools.length - 5}</span>}
      </div>
      {server.lastError && (
        <div className="mcp-error">
          <X size={11} />
          <span>{server.lastError}</span>
        </div>
      )}
      <div className="mcp-actions">
        <button type="button" className="btn btn-sm" onClick={() => restart(server.id)}>
          <RefreshCw size={11} /> 重启
        </button>
        <button type="button" className="btn btn-sm" onClick={onLog}>
          日志
        </button>
        <span className="mcp-actions-space" />
        <button type="button" className="icon-btn sm" onClick={() => pushToast('MCP 服务器配置已复制', 'info')} title="复制配置">
          <ExternalLink size={12} />
        </button>
        <button type="button" className="icon-btn sm" onClick={() => remove(server.id)} title="移除服务器">
          <X size={12} />
        </button>
      </div>
    </div>
  )
}

function AddMcpModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const add = useUIStore((state) => state.addMcpServer)
  const [name, setName] = useState('')
  const [command, setCommand] = useState('')
  const [transport, setTransport] = useState<McpServer['transport']>('stdio')

  const submit = () => {
    if (!name.trim() || !command.trim()) return
    add(name.trim(), command.trim(), transport)
    setName('')
    setCommand('')
    onClose()
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="添加 MCP 服务器"
      description="连接一个本地进程或远程端点。服务器会在添加后自动握手并列出工具。"
      width={520}
    >
      <div className="form-field">
        <label htmlFor="mcp-name">名称</label>
        <input id="mcp-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="例如 sentry" autoFocus />
      </div>
      <div className="form-field">
        <label htmlFor="mcp-command">启动命令或 URL</label>
        <input
          id="mcp-command"
          className="mono"
          value={command}
          onChange={(event) => setCommand(event.target.value)}
          placeholder="npx -y @modelcontextprotocol/server-sentry"
          onKeyDown={(event) => {
            if (event.key === 'Enter') submit()
          }}
        />
      </div>
      <div className="form-field">
        <label>传输方式</label>
        <div className="segmented" style={{ width: 'fit-content' }}>
          {(['stdio', 'http', 'sse'] as const).map((item) => (
            <button type="button" key={item} data-active={transport === item} onClick={() => setTransport(item)}>
              {item}
            </button>
          ))}
        </div>
      </div>
      <div className="modal-actions">
        <button type="button" className="btn" onClick={onClose}>取消</button>
        <button type="button" className="btn btn-primary" onClick={submit} disabled={!name.trim() || !command.trim()}>
          添加并连接
        </button>
      </div>
    </Modal>
  )
}
