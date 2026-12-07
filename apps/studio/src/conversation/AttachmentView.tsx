import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  attachmentPreviewUrl,
  downloadAttachmentFile,
} from '@new-harness/client-ui-core/harness-runtime'
import { useUIStore } from '@new-harness/client-ui-core/store'
import type { Attachment, FileAttachmentRef, ImageAttachmentRef } from '@new-harness/client-ui-core/types'
import { Icon } from '../ui/icons'

/** 图片缩略图的属性。 */
export interface ImageThumbProps {
  /** 附件；需要带 `ref`。 */
  readonly attachment: Attachment
  /** 图片引用。 */
  readonly imageRef: ImageAttachmentRef
  /** 点击放大；不传时缩略图不可点。 */
  readonly onOpen?: (url: string, name: string) => void
  /** 额外类名。 */
  readonly className?: string
}

/**
 * 一张已上传图片的缩略图。
 *
 * 先按内容地址取回字节再显示；取不到时只显示“图片不可读”的降级块并把服务端
 * 原因放在 title 里，不用占位图假装成功。
 * @param props - 附件、图片引用与放大回调。
 * @returns 缩略图按钮或降级块。
 */
export function ImageThumb({ attachment, imageRef, onOpen, className }: ImageThumbProps) {
  const [url, setUrl] = useState<string | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const name = attachment.name
  const sha256 = imageRef.sha256

  useEffect(() => {
    let alive = true
    setUrl(undefined)
    setError(undefined)
    void attachmentPreviewUrl(imageRef).then(
      (next) => {
        if (alive) setUrl(next)
      },
      (failure: unknown) => {
        if (alive) setError(failure instanceof Error ? failure.message : String(failure))
      },
    )
    return () => {
      alive = false
    }
  }, [sha256])

  const classes = className === undefined ? 'att-thumb' : `att-thumb ${className}`

  if (error !== undefined) {
    return (
      <span className={`${classes} is-error`} title={`无法读取图片：${error}`}>
        <Icon name="image" size={18} />
        <span className="sr-only">图片不可读</span>
      </span>
    )
  }

  if (url === undefined) return <span className={`${classes} is-loading`} aria-hidden="true" />

  if (onOpen === undefined) {
    return (
      <span className={classes}>
        <img src={url} alt={name} loading="lazy" decoding="async" />
      </span>
    )
  }

  return (
    <button
      type="button"
      className={classes}
      onClick={() => onOpen(url, name)}
      title="放大查看"
      aria-label={`放大查看 ${name}`}
    >
      <img src={url} alt={name} loading="lazy" decoding="async" />
    </button>
  )
}

/** 文件 chip 的属性。 */
export interface FileChipProps {
  /** 附件；需要带 `fileRef`。 */
  readonly attachment: Attachment
  /** 文件引用。 */
  readonly fileRef: FileAttachmentRef
}

/**
 * 一个已上传文件的 chip：显示名字与大小，点击按原字节下载。
 * @param props - 附件与文件引用。
 * @returns 下载按钮。
 */
export function FileChip({ attachment, fileRef }: FileChipProps) {
  const [busy, setBusy] = useState(false)

  const download = () => {
    if (busy) return
    setBusy(true)
    void downloadAttachmentFile(fileRef)
      .catch((failure: unknown) => {
        useUIStore.getState().pushToast(
          `文件下载失败：${failure instanceof Error ? failure.message : String(failure)}`,
          'error',
        )
      })
      .finally(() => setBusy(false))
  }

  return (
    <button
      type="button"
      className="att-file"
      onClick={download}
      title={`下载 ${attachment.name}`}
      aria-busy={busy}
    >
      <Icon name="file" size={13} />
      <span className="att-file-name">{attachment.name}</span>
      {attachment.size === undefined ? null : <span className="att-file-size mono">{attachment.size}</span>}
      <Icon name="download" size={12} className="att-file-download" />
    </button>
  )
}

/** 图片灯箱的属性。 */
export interface LightboxProps {
  /** 已取回的图片 URL。 */
  readonly url: string
  /** 展示名。 */
  readonly name: string
  /** 关闭。 */
  readonly onClose: () => void
}

/**
 * 附件灯箱：全屏看一张图，Esc 或点背板关闭，关闭后焦点回到打开它的缩略图。
 *
 * 挂在 `.studio` 根上而不是消息里：消息入场动画会留下合成层，`position: fixed`
 * 的子元素会被那个层当成包含块，灯箱就会缩在消息框里。挂在根上还保持它低于
 * 表面（z-index 30 < 40），打开表面时不会被灯箱压住。
 * @param props - 图片、名字与关闭回调。
 * @returns 覆盖画布的对话框。
 */
export function Lightbox({ url, name, onClose }: LightboxProps) {
  const closeRef = useRef<HTMLButtonElement>(null)
  const host = document.querySelector('.studio') ?? document.body

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      previous?.focus()
    }
  }, [onClose])

  return createPortal(
    <div
      className="lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={`图片：${name}`}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <button
        type="button"
        className="lightbox-close"
        ref={closeRef}
        onClick={onClose}
        aria-label="关闭图片"
        title="关闭"
      >
        <Icon name="close" size={18} />
      </button>
      <figure className="lightbox-figure">
        <img src={url} alt={name} />
        <figcaption>{name}</figcaption>
      </figure>
    </div>,
    host,
  )
}

/** 消息附件的属性。 */
export interface MessageAttachmentsProps {
  /** 一条消息上的附件。 */
  readonly attachments: readonly Attachment[]
  /** 额外类名。 */
  readonly className?: string
}

/**
 * 消息里的附件：已上传图片排成缩略图（可放大），已上传文件排成可下载 chip，
 * 没有引用的本地附件只显示名字——它本来就不会上传，界面不假装它有内容。
 * @param props - 附件列表与类名。
 * @returns 图片块与文件 chip；没有附件时为 null。
 */
export function MessageAttachments({ attachments, className }: MessageAttachmentsProps) {
  const [lightbox, setLightbox] = useState<{ url: string; name: string } | null>(null)
  const closeLightbox = useCallback(() => setLightbox(null), [])

  const images = attachments.filter(
    (attachment): attachment is Attachment & { ref: ImageAttachmentRef } =>
      attachment.kind === 'image' && attachment.ref !== undefined,
  )
  const files = attachments.filter(
    (attachment): attachment is Attachment & { fileRef: FileAttachmentRef } =>
      attachment.kind === 'file' && attachment.fileRef !== undefined,
  )
  const labels = attachments.filter(
    (attachment) => attachment.ref === undefined && attachment.fileRef === undefined,
  )

  if (attachments.length === 0) return null

  return (
    <div className={className === undefined ? 'attachments' : `attachments ${className}`}>
      {images.length > 0 ? (
        <div className="att-images" data-count={Math.min(images.length, 3)}>
          {images.map((attachment) => (
            <ImageThumb
              key={attachment.id}
              attachment={attachment}
              imageRef={attachment.ref}
              onOpen={(url, name) => setLightbox({ url, name })}
            />
          ))}
        </div>
      ) : null}
      {files.length > 0 || labels.length > 0 ? (
        <div className="att-files">
          {files.map((attachment) => (
            <FileChip key={attachment.id} attachment={attachment} fileRef={attachment.fileRef} />
          ))}
          {labels.map((attachment) => (
            <span className="att-file is-label" key={attachment.id} title="只随消息显示，内容不会上传">
              <Icon name="file" size={13} />
              <span className="att-file-name">{attachment.name}</span>
            </span>
          ))}
        </div>
      ) : null}
      {lightbox === null ? null : (
        <Lightbox url={lightbox.url} name={lightbox.name} onClose={closeLightbox} />
      )}
    </div>
  )
}
