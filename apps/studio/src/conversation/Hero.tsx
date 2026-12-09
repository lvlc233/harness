import { modKey } from '@new-harness/client-ui-core/platform'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { useSurfaces } from '../runtime/surfaces'
import { Icon } from '../ui/icons'
import { Composer } from './Composer'
import { ServiceNotice } from './ServiceNotice'

/**
 * 空态：一个输入框，加一行极简入口。
 *
 * 不恢复整条导航：入口只有「模型状态（打开设置→模型）」「命令中心」「设置」三个，
 * 都在输入框下；模型读不到时多一行原因与「打开设置」。没有标题、没有模式/计划/
 * 附件入口；背景是纸白，没有装饰。
 * @returns 空态画面。
 */
export function Hero() {
  const surfaces = useSurfaces()
  const connected = useUIStore((state) => state.service.status === 'connected')
  const models = useUIStore((state) => state.models)
  const modelsLoaded = useUIStore((state) => state.modelsLoaded)
  const modelsError = useUIStore((state) => state.modelsError)

  const defaultModel = models.find((model) => model.isDefault) ?? models[0]
  const modelLabel = defaultModel === undefined
    ? (modelsLoaded ? '没有可用模型' : '模型未读到')
    : (defaultModel.provider === '' ? defaultModel.name : `${defaultModel.provider} / ${defaultModel.name}`)

  // 只在真的读到“没有模型”或读取失败时出现；未连接时交给 ServiceNotice，不猜原因。
  const modelIssue = modelsError !== undefined
    ? `模型目录读取失败：${modelsError}`
    : modelsLoaded && models.length === 0
      ? '宿主没有读到任何模型：发消息前先在设置里确认 provider 配置。'
      : undefined

  const openModels = () => surfaces.open('settings', { tab: 'models' })

  return (
    <div className="hero">
      <div className="hero-inner">
        <Composer variant="hero" />
        <div className="hero-hint">
          {connected ? (
            <p className="hero-hint-line">Enter 发送</p>
          ) : (
            <ServiceNotice variant="hint" />
          )}
        </div>
        {modelIssue === undefined ? null : (
          <p className="hero-model-issue" role="status">
            <Icon name="alert" size={13} />
            <span className="hero-model-issue-text" title={modelIssue}>{modelIssue}</span>
            <button type="button" className="hero-link" onClick={openModels}>打开设置</button>
          </p>
        )}
        <div className="hero-entries" aria-label="入口">
          <button
            type="button"
            className="hero-entry"
            onClick={openModels}
            title="模型与 provider 配置（打开设置）"
          >
            <span
              className="hero-entry-dot"
              data-tone={modelIssue === undefined && modelsLoaded ? 'ok' : 'error'}
              aria-hidden="true"
            />
            <span className="hero-entry-text">{modelLabel}</span>
          </button>
          <button
            type="button"
            className="hero-entry"
            onClick={() => surfaces.open('command-center')}
            title={`命令中心（${modKey('K')}）`}
          >
            <Icon name="command" size={14} />
            <span className="hero-entry-text">命令</span>
            <kbd>{modKey('K')}</kbd>
          </button>
          <button
            type="button"
            className="hero-entry is-icon"
            onClick={() => surfaces.open('settings')}
            title={`设置（${modKey(',')}）`}
            aria-label="设置"
          >
            <Icon name="settings" size={15} />
          </button>
        </div>
      </div>
    </div>
  )
}
