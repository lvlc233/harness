import { Copy, X } from 'lucide-react'
import type { McpServer } from '@new-harness/client-ui-core/types'
import { statusLabel } from '@new-harness/client-ui-core/format'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { Modal } from './Modal'

export function McpLogModal({
  server,
  onClose,
}: {
  server: McpServer | null
  onClose: () => void
}) {
  const pushToast = useUIStore((state) => state.pushToast)
  if (!server) return null

  const lines = [
    `[handshake] ${server.transport} · ${server.command ?? 'n/a'}`,
    `[status] ${statusLabel(server.status)} · ${server.tools.length} tools · ${server.resources} resources · ${server.prompts} prompts`,
    `[tools] ${server.tools.join(', ') || 'none'}`,
    ...(server.lastError ? [`[error] ${server.lastError}`] : []),
    `[end] keepalive · v${server.version}`,
  ]
  const text = lines.join('\n')

  return (
    <Modal
      open
      onClose={onClose}
      title={`${server.name} · 日志`}
      description={`${server.transport} · ${server.description}`}
      width={640}
    >
      <div className="mcp-log-head">
        <span className="status-dot" data-status={server.status} />
        <b>{server.name}</b>
        <span className="mono">{statusLabel(server.status)}</span>
        <span className="mono">v{server.version}</span>
      </div>
      <pre className="mcp-log">
        {lines.map((line, index) => (
          <span
            className={line.startsWith('[error]') ? 'mcp-log-line error' : 'mcp-log-line'}
            key={index}
          >
            {line}
          </span>
        ))}
      </pre>
      <div className="modal-actions">
        <button
          type="button"
          className="btn"
          onClick={() => {
            navigator.clipboard
              .writeText(text)
              .then(() => pushToast('MCP 日志已复制', 'success'))
              .catch(() => pushToast('无法访问剪贴板', 'warning'))
          }}
        >
          <Copy size={12} /> 复制日志
        </button>
        <button type="button" className="btn btn-primary" onClick={onClose}>
          <X size={12} /> 关闭
        </button>
      </div>
    </Modal>
  )
}
