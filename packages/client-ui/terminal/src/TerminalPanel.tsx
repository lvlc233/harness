import { Terminal as TerminalIcon } from 'lucide-react'

/** 终端面板：当前版本没有可用的本地 shell 通道，只显示说明，不执行命令。 */
export function TerminalPanel() {
  return (
    <section className="terminal-panel" aria-label="终端">
      <header className="terminal-head">
        <div className="terminal-tabs">
          <button type="button" className="terminal-tab" data-active>
            <TerminalIcon size={11} />
            终端
          </button>
        </div>
        <div className="terminal-head-actions">
          <span className="terminal-path mono">未接入</span>
        </div>
      </header>
      <div className="terminal-body">
        <div className="inspector-empty">终端未接入：当前版本没有可用的本地 shell 通道。</div>
      </div>
    </section>
  )
}
