import { useEffect, useState } from 'react'
import { cn } from '@new-harness/client-ui-core/format'
import { attachmentPreviewUrl } from '@new-harness/client-ui-core/harness-runtime'
import type { Attachment } from '@new-harness/client-ui-core/types'

/**
 * 一张已上传图片的缩略图。
 *
 * 浏览器 `<img>` 不能带鉴权头，所以这里通过运行时把字节取成 blob URL；同一
 * sha256 的图片在运行时里缓存，列表与历史回放重复引用不会重复下载。
 * 仍在取图时渲染占位块，失败时退回文件名文本。
 * @param props.attachment - 带 `ref` 的图片附件。
 * @param props.className - 图片元素的类名（尺寸由调用方所在布局决定）。
 */
export function AttachmentThumb({
  attachment,
  className,
}: {
  attachment: Attachment
  className?: string
}) {
  const ref = attachment.ref
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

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
  return <img className={className} src={url} alt={attachment.name} loading="lazy" />
}
