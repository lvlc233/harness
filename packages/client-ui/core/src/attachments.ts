/**
 * 图片附件的页面侧纯函数：把待发送附件组装成 chat 内容块，把历史
 * `user/message` 的块还原成页面附件。
 *
 * 这里不碰网络与 React；上传与缩略图在 `harness-runtime.ts`，渲染在 chat 包。
 *
 * @module @new-harness/client-ui-core/attachments
 */

import type { Attachment, ImageAttachmentRef } from './types'

/** 文本内容块；与后端 `POST /api/chat` 的 blocks 条目同形。 */
export interface ChatTextBlock {
  readonly type: 'text'
  readonly text: string
}

/** 图片内容块；只带引用，字节由后端附件服务读取。 */
export interface ChatImageBlock {
  readonly type: 'image'
  readonly attachment: ImageAttachmentRef
}

/** `POST /api/chat` 可接受的一条内容块。 */
export type ChatContentBlock = ChatTextBlock | ChatImageBlock

/**
 * 判断值是否为普通对象。
 * @param value - 待判断的值。
 * @returns 是普通对象时为 true。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 从待发送附件里挑出已上传的图片。
 * @param attachments - composer 里的附件。
 * @returns 带引用的图片附件；顺序不变。
 */
export function imageAttachmentsOf(attachments: readonly Attachment[] | undefined): Attachment[] {
  return (attachments ?? []).filter((attachment) => attachment.kind === 'image' && attachment.ref !== undefined)
}

/**
 * 把文本与待发送附件组装成 chat blocks。
 *
 * 有图片时才需要 blocks；调用方仍可同时发 `message`，但纯文本路径保持原样。
 * 空文本不生成文本块，图片按附件顺序跟在文本块之后。
 * @param text - 用户输入或附件占位文本。
 * @param attachments - composer 里的附件。
 * @returns 文本块（非空时）与图片块；没有图片时为空数组。
 */
export function chatBlocksFromComposer(
  text: string,
  attachments: readonly Attachment[] | undefined,
): ChatContentBlock[] {
  const images = imageAttachmentsOf(attachments)
  if (images.length === 0) return []
  const blocks: ChatContentBlock[] = []
  if (text !== '') blocks.push({ type: 'text', text })
  for (const attachment of images) {
    if (attachment.ref === undefined) continue
    blocks.push({ type: 'image', attachment: attachment.ref })
  }
  return blocks
}

/**
 * 把历史事件（`user/message` 或 `tool/result`）的 `blocks` 还原成页面附件。
 *
 * 只认识带完整引用的图片块；形状不合法或旧的内联 base64 块直接跳过，历史里
 * 没有可渲染的缩略图。`size` 转成与 composer 一致的展示文本。实时 SSE 与历史
 * 回放共用它，所以工具卡的图片附件在两处形状一致。
 * @param blocks - 历史事件里的内容块。
 * @returns 图片附件；顺序与原块一致。
 */
export function attachmentsFromBlocks(blocks: unknown): Attachment[] {
  if (!Array.isArray(blocks)) return []
  const attachments: Attachment[] = []
  for (const block of blocks) {
    if (!isRecord(block) || block.type !== 'image') continue
    const ref = imageRefOf(block.attachment)
    if (ref === undefined) continue
    attachments.push({
      id: ref.id,
      name: ref.name ?? ref.id.slice(0, 8),
      kind: 'image',
      size: formatAttachmentBytes(ref.size),
      ref,
    })
  }
  return attachments
}

/**
 * 校验历史块里的图片引用形状。
 * @param value - 待校验的引用。
 * @returns 收窄后的引用；形状不合法时为 undefined。
 */
function imageRefOf(value: unknown): ImageAttachmentRef | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.id !== 'string' || value.id === '') return undefined
  if (typeof value.mediaType !== 'string' || value.mediaType === '') return undefined
  if (typeof value.size !== 'number' || !Number.isFinite(value.size) || value.size < 0) return undefined
  if (typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256)) return undefined
  if (value.name !== undefined && typeof value.name !== 'string') return undefined
  const width = pixelOf(value.width)
  const height = pixelOf(value.height)
  return {
    id: value.id,
    mediaType: value.mediaType,
    size: value.size,
    sha256: value.sha256,
    ...(value.name === undefined ? {} : { name: value.name }),
    ...(width === undefined || height === undefined ? {} : { width, height }),
  }
}

/**
 * 把可选字段读成正整数像素；形状不对时整项丢掉。
 * @param value - 待读取的字段。
 * @returns 正整数；不是正整数时为 undefined。
 */
function pixelOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

/**
 * 字节数转展示文本；与 composer 的附件标签使用同一格式。
 * @param bytes - 解码后的字节数。
 * @returns 例如 `286 KB`；非法值返回空串。
 */
export function formatAttachmentBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}
