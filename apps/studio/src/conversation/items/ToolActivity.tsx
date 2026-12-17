import { useEffect, useRef, useState } from 'react'
import type { ChatToolItem } from '@new-harness/client-ui-core/types'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { useSurfaces } from '../../runtime/surfaces'
import { Icon } from '../../ui/icons'
import { MessageAttachments } from '../AttachmentView'
import { CopyButton } from '../CopyButton'
import {
  openablePathOf,
  toolDisplayNameOf,
  toolDurationOf,
  toolIconOf,
  toolStatusText,
  toolSummaryOf,
} from '../tools'

/**
 * 工具参数的展示文本：能解析成 JSON 就缩进重排，否则原样给出。
 * @param input - 工具发起事件里的原始参数字符串。
 * @returns 展示文本；没有参数时 undefined。
 */
function prettyArguments(input: string | undefined): string | undefined {
  if (input === undefined || input.trim() === '') return undefined
  try {
    const value: unknown = JSON.parse(input)
    return JSON.stringify(value, null, 2)
  } catch {
    return input
  }
}

/**
 * 一条工具活动：默认一行，展开看参数与输出，失败时自动展开并标红。
 *
 * 名称用工具原名（等宽），摘要只取参数里的既有文本；结果指向文件时可以从这里
 * 召唤文件表面。没有输出就是没有输出，界面不编造「完成」之类的总结。
 * @param props - 一条工具卡。
 * @returns 工具活动行与展开区。
 */
export function ToolActivity({ item }: { item: ChatToolItem }) {
  const surfaces = useSurfaces()
  const tool = item.tool
  const [expanded, setExpanded] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const failed = tool.status === 'error'

  useEffect(() => {
    if (failed) setExpanded(true)
  }, [failed])

  useEffect(() => {
    const onReveal = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== item.id) return
      setExpanded(true)
      window.requestAnimationFrame(() => {
        rootRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      })
    }
    window.addEventListener('studio:reveal-tool', onReveal)
    return () => window.removeEventListener('studio:reveal-tool', onReveal)
  }, [item.id])

  const summary = toolSummaryOf(tool)
  const duration = toolDurationOf(tool)
  const statusText = toolStatusText(tool.status)
  const path = openablePathOf(item)
  const displayName = toolDisplayNameOf(item)
  const args = prettyArguments(tool.input)
  const output = tool.output === '' ? undefined : tool.output
  const addQuote = useUIStore((state) => state.addQuote)
  const attachments = tool.attachments ?? []
  const hasBody = args !== undefined || output !== undefined || attachments.length > 0 || path !== undefined

  return (
    <div
      className="tool"
      ref={rootRef}
      data-tool-id={item.id}
      data-status={tool.status}
      data-expanded={expanded ? 'true' : undefined}
    >
      <div className="tool-head">
        <button
          type="button"
          className="tool-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <span className="tool-icon" aria-hidden="true">
            <Icon name={toolIconOf(item)} size={14} />
          </span>
          <span className="tool-name">{displayName}</span>
          {summary === undefined ? null : <span className="tool-summary">{summary}</span>}
          <span className="tool-tail">
            {statusText === '' ? null : <span className="tool-status">{statusText}</span>}
            {duration === undefined ? null : <span className="tool-duration mono">{duration}</span>}
            <span className="tool-state" data-status={tool.status} aria-hidden="true" />
            <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={13} />
          </span>
        </button>
        {path === undefined ? null : (
          <button
            type="button"
            className="tool-open icon-button quiet"
            title={`在文件面中打开 ${path}`}
            aria-label={`在文件面中打开 ${path}`}
            onClick={() => surfaces.open('files', { path })}
          >
            <Icon name="external" size={13} />
          </button>
        )}
      </div>
      {expanded ? (
        <div className="tool-body">
          {displayName === tool.label ? null : (
            <div className="tool-raw">
              工具 <span className="mono">{tool.label}</span>
            </div>
          )}
          {args === undefined ? null : (
            <section className="tool-section">
              <header className="tool-section-head">
                <span>参数</span>
                <CopyButton text={args} label="复制参数" />
              </header>
              <pre className="tool-pre">{args}</pre>
            </section>
          )}
          {output === undefined ? null : (
            <section className="tool-section">
              <header className="tool-section-head">
                <span>输出</span>
                <button
                  type="button"
                  className="msg-sources-toggle"
                  onClick={() => {
                    addQuote({ label: `工具 ${displayName} 输出`, text: output })
                    window.dispatchEvent(new CustomEvent('studio:focus-composer'))
                  }}
                >
                  带入下一轮
                </button>
                <CopyButton text={output} label="复制输出" />
              </header>
              <pre className="tool-pre" data-tone={failed ? 'error' : undefined}>
                {output}
              </pre>
            </section>
          )}
          {attachments.length === 0 ? null : <MessageAttachments attachments={attachments} />}
          {hasBody ? null : <p className="tool-empty">这次调用没有可展示的参数或输出。</p>}
        </div>
      ) : null}
    </div>
  )
}
