import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { cn } from '@new-harness/client-ui-core/format'
import { attachmentPreviewUrl } from '@new-harness/client-ui-core/harness-runtime'
import type { Attachment } from '@new-harness/client-ui-core/types'

/**
 * 全屏图片遮罩：点背景或按 Esc 关闭，只显示原图，不做缩放与手势。
 *
 * 用 portal 挂到 `document.body`，不改变缩略图所在容器的布局；Esc 的监听挂在
 * document 上并阻止冒泡，避免同一个按键同时触发页面级快捷键。
 * @param props.url - 原图的 blob URL。
 * @param props.name - 展示名，用作 alt 与无障碍标签。
 * @param props.onClose - 关闭回调。
 */
function ImageLightbox({
  url,
  name,
  onClose,
}: {
  url: string
  name: string
  onClose: () => void
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      event.preventDefault()
      onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  return createPortal(
    <div
      className="image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={`查看图片 ${name}`}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <button type="button" className="image-lightbox-close" onClick={onClose} aria-label="关闭图片">
        <X size={18} />
      </button>
      <img className="image-lightbox-img" src={url} alt={name} />
    </div>,
    document.body,
  )
}

/**
 * 一张已上传图片的缩略图。
 *
 * 浏览器 `<img>` 不能带鉴权头，所以这里通过运行时把字节取成 blob URL；同一
 * sha256 的图片在运行时里缓存，列表与历史回放重复引用不会重复下载。
 * 仍在取图时渲染占位块，失败时退回文件名文本。`zoomable` 为真时缩略图变成
 * 按钮，点击打开全屏灯箱；默认不改变原有渲染。
 * @param props.attachment - 带 `ref` 的图片附件。
 * @param props.className - 图片元素的类名（尺寸由调用方所在布局决定）。
 * @param props.zoomable - 是否允许点击放大；消息与工具卡传 true。
 */
export function AttachmentThumb({
  attachment,
  className,
  zoomable = false,
}: {
  attachment: Attachment
  className?: string
  zoomable?: boolean
}) {
  const ref = attachment.ref
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (ref === undefined) {
      setFailed(true)
      return
    }
    let active = true
    setUrl(null)
    setFailed(false)
    attachmentPreviewUrl(ref)
      .then((value) => {
        if (active) setUrl(value)
      })
      .catch(() => {
        if (active) setFailed(true)
      })
    return () => {
      active = false
    }
  }, [ref])

  if (failed || ref === undefined) {
    return <span className={cn(className, 'attachment-thumb-fallback')}>{attachment.name}</span>
  }
  if (url === null) {
    return <span className={cn(className, 'attachment-thumb-placeholder')} aria-hidden="true" />
  }
  if (!zoomable) {
    return <img className={className} src={url} alt={attachment.name} loading="lazy" />
  }
  return (
    <>
      <button
        type="button"
        className="attachment-zoom"
        onClick={() => setOpen(true)}
        aria-label={`查看图片 ${attachment.name}`}
        title="查看大图"
      >
        <img className={className} src={url} alt={attachment.name} loading="lazy" />
      </button>
      {open && <ImageLightbox url={url} name={attachment.name} onClose={() => setOpen(false)} />}
    </>
  )
}
