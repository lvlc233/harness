import { useEffect, useRef, useState } from 'react'
import { Icon } from '../ui/icons'

/** 复制按钮的属性。 */
export interface CopyButtonProps {
  /** 要复制的文本；传函数时在点击那一刻取（例如从 DOM 读代码块正文）。 */
  readonly text: string | (() => string)
  /** 无障碍标签，例如「复制正文」；不显示文字时它是唯一的可读名称。 */
  readonly label: string
  /** 是否显示「复制 / 已复制」文字。 */
  readonly withText?: boolean
  /** 额外类名。 */
  readonly className?: string
}

/**
 * 复制按钮：写入剪贴板成功后短暂显示已复制，失败时什么也不声称。
 *
 * 剪贴板权限可能被浏览器拒绝；这里不伪造成功，也不弹全局提示。
 * @param props - 文本来源、标签与外观。
 * @returns 一个带 aria-label 的按钮。
 */
export function CopyButton({ text, label, withText = false, className }: CopyButtonProps) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | undefined>(undefined)

  useEffect(() => () => {
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
  }, [])

  const onCopy = () => {
    const value = typeof text === 'function' ? text() : text
    if (value === '') return
    void (async () => {
      try {
        await navigator.clipboard.writeText(value)
        setCopied(true)
        if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
        timerRef.current = window.setTimeout(() => setCopied(false), 1400)
      } catch {
        setCopied(false)
      }
    })()
  }

  return (
    <button
      type="button"
      className={className === undefined ? 'copy-button' : `copy-button ${className}`}
      data-copied={copied ? 'true' : undefined}
      onClick={onCopy}
      title={label}
      aria-label={label}
    >
      <Icon name={copied ? 'check' : 'copy'} size={13} />
      {withText ? <span>{copied ? '已复制' : '复制'}</span> : null}
    </button>
  )
}
