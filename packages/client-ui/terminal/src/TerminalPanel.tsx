import { useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  Plus,
  Terminal as TerminalIcon,
  Trash2,
  X,
} from 'lucide-react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import type { TerminalLine } from '@new-harness/client-ui-core/types'

const outputLines = [
  { text: '> harness-web@0.1.0 build', tone: 'cmd' },
  { text: '> tsc --noEmit && vite build', tone: 'cmd' },
  { text: '', tone: 'plain' },
  { text: 'vite v6.4.6 building for production...', tone: 'plain' },
  { text: '✓ 1742 modules transformed.', tone: 'ok' },
  { text: 'dist/index.html                   0.62 kB │ gzip:  0.38 kB', tone: 'plain' },
  { text: 'dist/assets/index-Dk29x.css      48.21 kB │ gzip:  9.84 kB', tone: 'plain' },
  { text: 'dist/assets/index-Cx81a.js      312.48 kB │ gzip: 98.12 kB', tone: 'plain' },
  { text: '✓ built in 2.41s', tone: 'ok' },
  { text: '', tone: 'plain' },
  { text: 'Warning: chunk size exceeds 300 kB after minification.', tone: 'warn' },
]

const lineTone = {
  input: 'term-input',
  output: 'term-output',
  error: 'term-error',
  success: 'term-success',
  meta: 'term-meta',
}

export function TerminalPanel() {
  const lines = useUIStore((state) => state.terminalLines)
  const runCommand = useUIStore((state) => state.runTerminalCommand)
  const clear = useUIStore((state) => state.clearTerminal)
  const close = useUIStore((state) => state.setTerminalOpen)
  const [tab, setTab] = useState<'terminal' | 'output' | 'problems'>('terminal')
  const [input, setInput] = useState('')
  const [history, setHistory] = useState<string[]>([])
  const [historyIndex, setHistoryIndex] = useState(-1)
  const bodyRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const el = bodyRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [lines, tab])

  const submit = () => {
    const command = input.trim()
    if (!command) return
    runCommand(command)
    if (command !== 'clear') setHistory((items) => [command, ...items].slice(0, 40))
    setHistoryIndex(-1)
    setInput('')
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      submit()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      const next = Math.min(history.length - 1, historyIndex + 1)
      if (history[next]) {
        setHistoryIndex(next)
        setInput(history[next])
      }
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      const next = historyIndex - 1
      setHistoryIndex(next)
      setInput(next >= 0 ? history[next] : '')
    } else if (event.key === 'Escape') {
      close(false)
    }
  }

  return (
    <section className="terminal-panel" aria-label="终端">
      <header className="terminal-head">
        <div className="terminal-tabs">
          <button
            type="button"
            className="terminal-tab"
            data-active={tab === 'terminal'}
            onClick={() => setTab('terminal')}
          >
            <TerminalIcon size={11} />
            终端
            <span className="terminal-count mono">1</span>
          </button>
          <button
            type="button"
            className="terminal-tab"
            data-active={tab === 'output'}
            onClick={() => setTab('output')}
          >
            输出
          </button>
          <button
            type="button"
            className="terminal-tab"
            data-active={tab === 'problems'}
            onClick={() => setTab('problems')}
          >
            问题
            <span className="terminal-badge">1</span>
          </button>
        </div>
        <div className="terminal-head-actions">
          <span className="terminal-path mono">G:\work\harness</span>
          <button type="button" className="icon-btn sm" onClick={clear} title="清空终端">
            <Trash2 size={12} />
          </button>
          <button type="button" className="icon-btn sm" title="新建终端" onClick={() => setInput('')}>
            <Plus size={13} />
          </button>
          <button type="button" className="icon-btn sm" onClick={() => close(false)} aria-label="关闭终端">
            <X size={13} />
          </button>
        </div>
      </header>

      <div className="terminal-body" ref={bodyRef} onClick={() => inputRef.current?.focus()}>
        {tab === 'terminal' && (
          <div className="terminal-lines">
            {lines.map((line: TerminalLine) => (
              <div className={`terminal-line ${lineTone[line.kind]}`} key={line.id}>
                {line.text || '\u00a0'}
              </div>
            ))}
            <div className="terminal-prompt">
              <span className="prompt-path">harness</span>
              <span className="prompt-branch">main</span>
              <span className="prompt-char">❯</span>
              <input
                ref={inputRef}
                value={input}
                onChange={(event) => setInput(event.target.value)}
                onKeyDown={onKeyDown}
                spellCheck={false}
                autoFocus
                aria-label="终端命令"
              />
            </div>
          </div>
        )}

        {tab === 'output' && (
          <div className="terminal-lines output-log">
            {outputLines.map((line, index) => (
              <div
                className={`terminal-line ${
                  line.tone === 'ok'
                    ? 'term-success'
                    : line.tone === 'warn'
                      ? 'term-error'
                      : line.tone === 'cmd'
                        ? 'term-meta'
                        : 'term-output'
                }`}
                key={index}
              >
                {line.text || '\u00a0'}
              </div>
            ))}
          </div>
        )}

        {tab === 'problems' && (
          <div className="problems-view">
            <div className="problem-row">
              <AlertTriangle size={12} style={{ color: 'var(--warning)' }} />
              <span className="problem-file mono">vite.config.ts</span>
              <span className="problem-desc">Chunk 超过 300 kB，建议拆分 markdown 渲染依赖。</span>
              <span className="problem-line mono">12:4</span>
            </div>
            <div className="problem-row ok">
              <ChevronDown size={12} style={{ color: 'var(--success)' }} />
              <span className="problem-file mono">TypeScript</span>
              <span className="problem-desc">0 errors · 0 warnings</span>
              <span className="problem-line mono">tsc</span>
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
