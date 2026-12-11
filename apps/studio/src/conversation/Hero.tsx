import { modKey } from '@new-harness/client-ui-core/platform'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { useSurfaces } from '../runtime/surfaces'
import { Icon } from '../ui/icons'
import { Composer } from './Composer'
import { ModelPicker } from './ModelPicker'
import { ServiceNotice } from './ServiceNotice'

/**
 * 空态：一个输入框，加一行极简入口。
 *
 * 入口只有「模型」「命令中心」「设置」三个，都在输入框下。模型那一项是可切换的
 * 端点/模型，不是打开设置：空态也要能选首条消息用什么跑。模型读不到时多一行
 * 原因与「管理端点」。没有标题、没有模式/计划/附件入口；背景是纸白，没有装饰。
 * @returns 空态画面。
 */
export function Hero() {
  const surfaces = useSurfaces()
  const connected = useUIStore((state) => state.service.status === 'connected')
  const models = useUIStore((state) => state.models)
  const modelsLoaded = useUIStore((state) => state.modelsLoaded)
  const modelsError = useUIStore((state) => state.modelsError)

  // 只在真的读到“没有模型”或读取失败时出现；未连接时交给 ServiceNotice，不猜原因。
  const modelIssue = modelsError !== undefined
    ? `模型目录读取失败：${modelsError}`
    : modelsLoaded && models.length === 0
      ? '宿主没有读到任何模型：先配置一个端点的凭证。'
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
            <button type="button" className="hero-link" onClick={openModels}>管理端点</button>
          </p>
        )}
        <div className="hero-entries" aria-label="入口">
          <ModelPicker variant="hero" />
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
