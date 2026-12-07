import { useRef } from 'react'
import type { ComponentProps, ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import { languageDefs } from '@new-harness/client-ui-core/highlight'
import { CopyButton } from './CopyButton'

/**
 * 从代码块子节点读语言名：`react-markdown` 把 `<code class="language-ts">` 交给 `pre`。
 * @param children - `pre` 的子节点。
 * @returns 语言名；没有语言标记时为 `text`。
 */
function languageOf(children: ReactNode): string {
  const list = Array.isArray(children) ? children : [children]
  for (const child of list) {
    if (child === null || typeof child !== 'object' || !('props' in child)) continue
    const className = (child as { props?: { className?: unknown } }).props?.className
    if (typeof className !== 'string') continue
    const match = /language-([\w-]+)/.exec(className)
    if (match !== null) return match[1]
  }
  return 'text'
}

/**
 * 代码块：语言标签 + 复制，正文交给 rehype-highlight 的高亮结果。
 * @param props - `pre` 的标准属性与子节点。
 * @returns 带头的代码块。
 */
function CodeBlock({ children }: ComponentProps<'pre'>) {
  const wrapRef = useRef<HTMLDivElement>(null)

  return (
    <div className="md-code" ref={wrapRef}>
      <div className="md-code-head">
        <span className="md-code-lang">{languageOf(children)}</span>
        <CopyButton
          text={() => wrapRef.current?.querySelector('pre')?.textContent ?? ''}
          label="复制代码"
          withText
          className="md-code-copy"
        />
      </div>
      <pre>{children}</pre>
    </div>
  )
}

/** markdown 渲染的属性。 */
export interface MarkdownProps {
  /** markdown 原文。 */
  readonly source: string
  /** 额外类名。 */
  readonly className?: string
}

/**
 * 助手的 markdown 正文渲染：GFM 表格/任务列表、代码高亮、外链新窗口。
 *
 * 语言注册只有一处：`@new-harness/client-ui-core/highlight` 的 `languageDefs`；
 * 未注册的语言按纯文本显示，不高亮、不报错。
 * @param props - 原文与类名。
 * @returns 渲染后的正文。
 */
export function Markdown({ source, className }: MarkdownProps) {
  return (
    <div className={className === undefined ? 'md' : `md ${className}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true, languages: languageDefs }]]}
        components={{
          pre: CodeBlock,
          a: ({ children, href }) => (
            <a href={href} target="_blank" rel="noreferrer noopener">
              {children}
            </a>
          ),
          table: ({ children }) => (
            <div className="md-table-wrap">
              <table>{children}</table>
            </div>
          ),
        }}
      >
        {source}
      </ReactMarkdown>
    </div>
  )
}
