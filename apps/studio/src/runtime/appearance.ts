import { useSyncExternalStore } from 'react'

/** Studio 自己的外观选择：纸白是默认，暗色是一等选项，不跟随旧工作台的偏好。 */
export type StudioTheme = 'light' | 'dark'

/** 一套外观偏好。 */
export interface StudioAppearance {
  /** 纸白（light）或暗色（dark）。 */
  readonly theme: StudioTheme
  /** 是否使用动效。 */
  readonly motion: boolean
}

const STORAGE_KEY = 'harness.studio.appearance'

/** 缺省外观：纸白 + 动效。 */
const defaults: StudioAppearance = { theme: 'light', motion: true }

/** 从 localStorage 读一次；坏数据按缺省处理，不猜旧格式。 */
function load(): StudioAppearance {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw === null) return defaults
    const parsed = JSON.parse(raw) as { theme?: unknown; motion?: unknown }
    return {
      theme: parsed.theme === 'dark' ? 'dark' : 'light',
      motion: parsed.motion !== false,
    }
  } catch {
    return defaults
  }
}

let current: StudioAppearance = load()
const listeners = new Set<() => void>()

/** 把当前外观写到 documentElement；CSS 只认 data-theme / data-motion。 */
export function applyStudioAppearance(): void {
  const root = document.documentElement
  root.dataset.theme = current.theme
  root.dataset.motion = current.motion ? 'full' : 'reduced'
  root.style.colorScheme = current.theme
}

function emit(): void {
  applyStudioAppearance()
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function snapshot(): StudioAppearance {
  return current
}

/**
 * Studio 的外观 hook。
 *
 * `setTheme` / `toggleMotion` 立即写 DOM 与 localStorage；组件不各自维护一份。
 */
export function useStudioAppearance(): StudioAppearance & {
  setTheme(theme: StudioTheme): void
  toggleMotion(): void
} {
  const state = useSyncExternalStore(subscribe, snapshot, snapshot)
  return {
    ...state,
    setTheme(theme) {
      if (current.theme === theme) return
      current = { ...current, theme }
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(current))
      } catch {
        // 隐私模式下 localStorage 不可写：本次会话仍然生效。
      }
      emit()
    },
    toggleMotion() {
      current = { ...current, motion: !current.motion }
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(current))
      } catch {
        // 同上。
      }
      emit()
    },
  }
}
