import { modKey } from '@new-harness/client-ui-core/platform'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { useSurfaces } from '../runtime/surfaces'
import { Composer } from './Composer'
import { ServiceNotice } from './ServiceNotice'

/**
 * 空态：只有一个输入框。
 *
 * 没有标题、没有模式/模型/计划/附件入口；下面最多一行极弱提示（已连接时是
 * 快捷键，断连时换成真实的服务状态与重连）。背景是纸白，没有装饰。
 * @returns 空态画面。
 */
export function Hero() {
  const surfaces = useSurfaces()
  const connected = useUIStore((state) => state.service.status === 'connected')

  return (
    <div className="hero">
      <div className="hero-inner">
        <Composer variant="hero" />
        <div className="hero-hint">
          {connected ? (
            <p className="hero-hint-line">
              <span>Enter 发送</span>
              <span className="hero-hint-sep" aria-hidden="true">·</span>
              <button
                type="button"
                className="hero-hint-link"
                onClick={() => surfaces.open('command-center')}
              >
                <kbd>{modKey('K')}</kbd>
                <span>命令</span>
              </button>
            </p>
          ) : (
            <ServiceNotice variant="hint" />
          )}
        </div>
      </div>
    </div>
  )
}
