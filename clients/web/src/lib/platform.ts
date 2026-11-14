const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent
const platform = typeof navigator === 'undefined' ? '' : navigator.platform

export const isMac = /Mac|iPhone|iPad|iPod/i.test(ua) || /^Mac/i.test(platform)
export const modLabel = isMac ? '⌘' : 'Ctrl'
export const altLabel = isMac ? '⌥' : 'Alt'

export function modKey(key: string) {
  return isMac ? `${modLabel}${key}` : `${modLabel} ${key}`
}
