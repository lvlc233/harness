import { modKey } from '@new-harness/client-ui-core/platform'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { useSurfaces } from '../runtime/surfaces'
import { Icon } from '../ui/icons'
import { Composer } from './Composer'
import { ServiceNotice } from './ServiceNotice'
import { modeDisplayName } from './mode-name'

/**
 * 首次进入或新建会话：文本框仍然是主要入口，同时让人知道正在使用哪个工作区、
 * 如何查看真实的运行方式和已经装配的界面；不预先执行任务或选择模式。
 * @returns 开始工作画面。
 */
export function Hero() {
  const surfaces = useSurfaces()
  const connected = useUIStore((state) => state.service.status === 'connected')
  const providers = useUIStore((state) => state.modelCatalog?.providers)
  const models = useUIStore((state) => state.models)
  const modelsLoaded = useUIStore((state) => state.modelsLoaded)
  const modelsError = useUIStore((state) => state.modelsError)
  const modes = useUIStore((state) => state.modes)
  const modesLoaded = useUIStore((state) => state.modesLoaded)
  const modesError = useUIStore((state) => state.modesError)
  const project = useUIStore((state) => state.projects.find((item) => item.id === state.activeProjectId))

  // 目录只来自宿主；不把未配置的模型端点当成可以立即运行的能力。
  const modelIssue = modelsError !== undefined
    ? `模型目录读取失败：${modelsError}`
    : modelsLoaded && models.length === 0
      ? '还没有可选模型，请先配置模型端点。'
      : modelsLoaded && providers !== undefined && providers.length > 0 && providers.every((provider) => !provider.configured)
        ? '还没有配置模型端点的凭证。'
        : undefined

  const modesCaption = modesError !== undefined
    ? '读取方式失败，查看原因'
    : !modesLoaded
      ? '按任务选择组织方式'
      : modes.length === 0
        ? '宿主未报告可用方式'
        : modes.filter((mode) => mode.routable === true).map((mode) => modeDisplayName(mode.id)).slice(0, 3).join(' · ') || '查看模式及可用状态'

  // 可见入口直接投影自同一个表面注册表，不维护另一个插件清单。
  const extensionSurfaces = surfaces.defs.filter((def) => (
    !def.hidden && (def.id.startsWith('capability:') || def.id.startsWith('plugin:'))
  ))

  const workspaceName = project?.path.split(/[\\/]/).filter(Boolean).at(-1) ?? project?.name

  return (
    <div className="hero">
      <div className="hero-inner">
        <div className="hero-masthead">
          <div className="hero-brand" aria-label="New Harness Studio">
            <img src="/studio.svg" alt="" width="30" height="30" />
            <span className="hero-brand-name">New Harness</span>
            <span className="hero-brand-divider" aria-hidden="true" />
            <span className="hero-brand-edition">Studio</span>
          </div>
          <div className="hero-global-actions" aria-label="工作台操作">
            <button
              type="button"
              className="hero-entry"
              onClick={() => surfaces.open('command-center')}
              title={`命令中心（${modKey('K')}）`}
            >
              <Icon name="command" size={15} />
              <span>命令</span>
              <kbd>{modKey('K')}</kbd>
            </button>
            <button
              type="button"
              className="hero-entry is-icon"
              onClick={() => surfaces.open('settings')}
              title={`设置（${modKey(',')}）`}
              aria-label="设置"
            >
              <Icon name="settings" size={17} />
            </button>
          </div>
        </div>

        <header className="hero-intro">
          <h1>今天，想做些什么？</h1>
          <p>给出目标，按任务展开合适的工作方式与工具。</p>
        </header>

        <div className="hero-workspace">
          <button
            type="button"
            className="hero-workspace-button"
            onClick={() => surfaces.open('files')}
            title={project?.path ?? '查看工作区文件'}
            disabled={project === undefined}
          >
            <Icon name="folder" size={15} />
            <span>{workspaceName ?? '未选择工作区'}</span>
            {project === undefined ? null : <Icon name="chevron-right" size={13} />}
          </button>
          {connected ? <span className="hero-workspace-status"><span aria-hidden="true" />宿主已连接</span> : <ServiceNotice variant="hint" />}
        </div>

        <Composer variant="hero" />

        {modelIssue === undefined ? null : (
          <p className="hero-model-issue" role="status">
            <Icon name="alert" size={14} />
            <span className="hero-model-issue-text" title={modelIssue}>{modelIssue}</span>
            <button type="button" className="hero-link" onClick={() => surfaces.open('settings', { tab: 'models' })}>
              管理端点
            </button>
          </p>
        )}

        <nav className="hero-start" aria-label="工作台入口">
          <button type="button" className="hero-start-action" onClick={() => surfaces.open('mode-info')}>
            <span className="hero-start-icon"><Icon name="branch" size={19} /></span>
            <span className="hero-start-copy">
              <span className="hero-start-title">工作方式</span>
              <span className="hero-start-detail" title={modesCaption}>{modesCaption}</span>
            </span>
            <Icon name="chevron-right" className="hero-start-arrow" size={16} />
          </button>
          <button type="button" className="hero-start-action" onClick={() => surfaces.open('extensions')}>
            <span className="hero-start-icon"><Icon name="extensions" size={19} /></span>
            <span className="hero-start-copy">
              <span className="hero-start-title">组合我的 Harness</span>
              <span className="hero-start-detail">管理模式和插件</span>
            </span>
            <Icon name="chevron-right" className="hero-start-arrow" size={16} />
          </button>
          <button type="button" className="hero-start-action" onClick={() => surfaces.open('sessions')}>
            <span className="hero-start-icon"><Icon name="sessions" size={19} /></span>
            <span className="hero-start-copy">
              <span className="hero-start-title">继续工作</span>
              <span className="hero-start-detail">查看已有会话</span>
            </span>
            <Icon name="chevron-right" className="hero-start-arrow" size={16} />
          </button>
        </nav>

        {extensionSurfaces.length === 0 ? null : (
          <section className="hero-extension-area" aria-label="已装配的界面">
            <span className="hero-extension-label">已装配的界面</span>
            <div className="hero-extensions">
              {extensionSurfaces.map((def) => (
                <button key={def.id} type="button" className="hero-extension" onClick={() => surfaces.open(def.id)}>
                  <Icon name={def.icon ?? 'extensions'} size={15} />
                  <span>{def.title}</span>
                  <Icon name="chevron-right" size={12} />
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  )
}
