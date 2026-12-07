import { useUIStore } from '@new-harness/client-ui-core/store'
import { Composer } from './Composer'
import { ServiceNotice } from './ServiceNotice'

/**
 * 空态：只有一个输入框。
 *
 * 没有标题、没有模式/模型/计划/附件入口，也不教快捷键；下面最多一行极弱的
 * 发送提示（断连时换成真实的服务状态与重连）。背景是纸白，没有装饰。
 * @returns 空态画面。
 */
export function Hero() {
  const connected = useUIStore((state) => state.service.status === 'connected')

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
      </div>
    </div>
  )
}
