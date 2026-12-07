import { useUIStore } from '@new-harness/client-ui-core/store'

/**
 * toast：store 里 3.6 秒自清的短提示。只做状态播报，不承载操作。
 */
export function ToastStack() {
  const toasts = useUIStore((state) => state.toasts)
  const dismissToast = useUIStore((state) => state.dismissToast)

  if (toasts.length === 0) return null

  return (
    <div className="toast-stack" aria-live="polite" aria-atomic="false">
      {toasts.map((toast) => (
        <button
          key={toast.id}
          type="button"
          className="toast"
          data-tone={toast.tone}
          onClick={() => dismissToast(toast.id)}
          title="点击关闭"
        >
          {toast.text}
        </button>
      ))}
    </div>
  )
}
