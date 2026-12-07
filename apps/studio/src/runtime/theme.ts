import { useEffect } from 'react'
import { applyStudioAppearance, useStudioAppearance } from './appearance'

/**
 * 把 Studio 的外观偏好写到 documentElement。
 *
 * Studio 用自己的纸白/暗色偏好，不读旧工作台的 theme；CSS 只认 dataset。
 */
export function useStudioTheme(): void {
  const appearance = useStudioAppearance()

  useEffect(() => {
    applyStudioAppearance()
  }, [appearance.theme, appearance.motion])
}
