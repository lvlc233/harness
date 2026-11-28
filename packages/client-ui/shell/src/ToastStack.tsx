import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react'
import { useUIStore } from '@new-harness/client-ui-core/store'

const toneIcon = {
  success: CheckCircle2,
  warning: AlertTriangle,
  error: XCircle,
  info: Info,
}

export function ToastStack() {
  const toasts = useUIStore((state) => state.toasts)
  const dismiss = useUIStore((state) => state.dismissToast)
  const overModal = useUIStore(
    (state) => state.settingsOpen || state.paletteOpen || state.notificationsOpen,
  )
  const overTerminal = useUIStore((state) => state.terminalOpen)

  return (
    <div
      className="toast-stack"
      data-over-modal={overModal}
      data-over-terminal={overTerminal}
      aria-live="polite"
    >
      {toasts.map((toast) => {
        const Icon = toneIcon[toast.tone]
        return (
          <div className="toast" data-tone={toast.tone} key={toast.id}>
            <Icon size={15} style={{ marginTop: 1, flex: 'none' }} />
            <span className="toast-text">{toast.text}</span>
            <button
              type="button"
              className="toast-close"
              onClick={() => dismiss(toast.id)}
              aria-label="关闭提示"
            >
              <X size={12} />
            </button>
          </div>
        )
      })}
    </div>
  )
}
