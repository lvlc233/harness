import { useState } from 'react'
import { Loader2 } from 'lucide-react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import type { McpServer } from '@new-harness/client-ui-core/types'
import { Modal } from './Modal'

export function AddMcpModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const add = useUIStore((state) => state.addMcpServer)
  const [name, setName] = useState('')
  const [command, setCommand] = useState('')
  const [transport, setTransport] = useState<McpServer['transport']>('stdio')
  const [connecting, setConnecting] = useState(false)

  const submit = () => {
    if (!name.trim() || !command.trim() || connecting) return
    add(name.trim(), command.trim(), transport)
    setConnecting(true)
    window.setTimeout(() => {
      setConnecting(false)
      setName('')
      setCommand('')
      onClose()
    }, 1000)
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="添加 MCP 服务器"
      description="连接一个本地进程或远程端点。添加后会先经历握手，再列出可用工具。"
      width={520}
    >
      <div className="form-field">
        <label htmlFor="mcp-name">名称</label>
        <input
          id="mcp-name"
          aria-label="MCP 服务器名称"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="例如 sentry"
          autoFocus
          disabled={connecting}
        />
      </div>
      <div className="form-field">
        <label htmlFor="mcp-command">启动命令或 URL</label>
        <input
          id="mcp-command"
          className="mono"
          aria-label="MCP 启动命令或 URL"
          value={command}
          onChange={(event) => setCommand(event.target.value)}
          placeholder="npx -y @modelcontextprotocol/server-sentry"
          disabled={connecting}
          onKeyDown={(event) => {
            if (event.key === 'Enter') submit()
          }}
        />
      </div>
      <div className="form-field">
        <label>传输方式</label>
        <div className="segmented" style={{ width: 'fit-content' }}>
          {(['stdio', 'http', 'sse'] as const).map((item) => (
            <button
              type="button"
              key={item}
              data-active={transport === item}
              disabled={connecting}
              onClick={() => setTransport(item)}
            >
              {item}
            </button>
          ))}
        </div>
      </div>
      {connecting && (
        <div className="mcp-connect-progress">
          <Loader2 size={12} className="spin" />
          正在启动服务器并握手…
        </div>
      )}
      <div className="modal-actions">
        <button type="button" className="btn" onClick={onClose} disabled={connecting}>
          取消
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={!name.trim() || !command.trim() || connecting}
          onClick={submit}
        >
          {connecting ? <Loader2 size={12} className="spin" /> : null}
          {connecting ? '连接中…' : '添加并连接'}
        </button>
      </div>
    </Modal>
  )
}
