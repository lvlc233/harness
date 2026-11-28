import { LayoutTemplate, Plug, ScrollText, ShieldCheck } from 'lucide-react'
import { suggestions } from '@new-harness/client-ui-core/seed'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { modKey } from '@new-harness/client-ui-core/platform'
import type { Project } from '@new-harness/client-ui-core/types'
import { Logo } from '@new-harness/client-ui-kit/Logo'
import { WorkspacePicker } from './ChatSessions'

const icons = {
  shield: ShieldCheck,
  layout: LayoutTemplate,
  summary: ScrollText,
  plug: Plug,
}

export function EmptyState({ project, hero = false, showDemoFeatures = true }: {
  project: Project | undefined
  hero?: boolean
  showDemoFeatures?: boolean
}) {
  const setDraft = useUIStore((state) => state.setComposerDraft)
  const sessions = useUIStore((state) => state.sessions)
  const jobs = useUIStore((state) => state.jobs)

  const pick = (prompt: string) => {
    setDraft(prompt)
    window.dispatchEvent(new Event('harness:focus-composer'))
  }

  return (
    <div className="empty-state" data-hero={hero ? 'true' : undefined}>
      <div className="empty-emblem">
        <span className="empty-ring r1" />
        <span className="empty-ring r2" />
        <Logo size={46} />
      </div>
      <h1>把下一件事交给 Harness</h1>
      <p className="empty-sub">
        描述目标，Harness 会读取工作区、<span className="nowrap">拆解计划</span>、调用工具，并在需要时停下来问你。
      </p>

      {hero && (
        <div className="hero-workspace">
          <WorkspacePicker compact />
        </div>
      )}

      <div className="empty-meta">
        {!hero && <span className="mono">{project?.path}</span>}
        {!hero && <span className="empty-dot" />}
        <span>{sessions.filter((session) => session.projectId === project?.id).length} 个会话</span>
        {showDemoFeatures && <>
          <span className="empty-dot" />
          <span>{jobs.filter((job) => job.status === 'running').length} 个后台任务</span>
        </>}
        <span className="empty-dot" />
        <span className="empty-local">本地 · 无云端同步</span>
      </div>

      <div className="suggestion-grid">
        {suggestions.map((suggestion) => {
          const Icon = icons[suggestion.icon as keyof typeof icons] ?? ScrollText
          return (
            <button
              type="button"
              className="suggestion-card"
              key={suggestion.id}
              onClick={() => pick(suggestion.prompt)}
            >
              <span className="suggestion-icon">
                <Icon size={15} />
              </span>
              <span className="suggestion-body">
                <b>{suggestion.title}</b>
                <span>{suggestion.detail}</span>
              </span>
            </button>
          )
        })}
      </div>

      <div className="empty-hints">
        <span>
          <span className="kbd">/</span> 命令
        </span>
        <span>
          <span className="kbd">@</span> 引用文件
        </span>
        {showDemoFeatures && <span>
          <span className="kbd">{modKey('K')}</span> 命令面板
        </span>}
        <span>
          <span className="kbd">{modKey('N')}</span> 新会话
        </span>
      </div>
    </div>
  )
}
