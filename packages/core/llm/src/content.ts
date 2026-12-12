/**
 * LLM 请求正文的形状：附件引用、图片块与文件块的最小结构，取内联图片字节，
 * 以及把图片/文件换成确定性文本占位。
 *
 * 只拦形状，不判语义：哪种角色能带图、某个端点接不接受图片由适配器决定；
 * 唯一按角色拦的是推理块——它只属于 assistant 历史。
 * 形状词汇在 `types.ts`。
 *
 * @module @new-harness/llm/content
 */

import type { FileBlock, ImageBlock, ResolvedImageBlock } from './types.ts'
import { invalid, isNonEmptyString } from './validate.ts'

/**
 * 判断一个附件引用是否具备最小形状；只拦明显笔误，不读存储。
 * @param value - 候选引用。
 * @returns 引用的 id/mediaType/sha256 非空且 size 为非负整数时为 true。
 */
function isAttachmentRef(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false
  const ref = value as { id?: unknown; mediaType?: unknown; size?: unknown; sha256?: unknown }
  return isNonEmptyString(ref.id)
    && isNonEmptyString(ref.mediaType)
    && isNonEmptyString(ref.sha256)
    && typeof ref.size === 'number'
    && Number.isInteger(ref.size)
    && ref.size >= 0
}

/**
 * 判断一个文件引用是否具备最小形状；文件比图片多一个必需的非空展示名。
 * @param value - 候选引用。
 * @returns 引用形状完整且 name 为非空字符串时为 true。
 */
function isFileAttachmentRef(value: unknown): boolean {
  if (!isAttachmentRef(value)) return false
  return isNonEmptyString((value as { name?: unknown }).name)
}

/**
 * 取出一张图片块里的内联字节。
 *
 * 适配器用它把「已解析的图片」和「还没解析的附件引用」在类型上分开：
 * 返回 undefined 表示这块必须由请求组装层先解析，adapter 不应直接发送。
 * @param block - 一条消息里的图片块。
 * @returns MIME 与 base64 字节；块只带附件引用时为 undefined。
 */
export function inlineImageData(
  block: ImageBlock | ResolvedImageBlock,
): { readonly mediaType: string; readonly data: string } | undefined {
  if (!('data' in block)) return undefined
  return { mediaType: block.mediaType, data: block.data }
}

/**
 * 一张图片在不支持图片的角色（`tool`、`assistant` 等）上的确定性占位文本。
 *
 * tool 结果与 assistant 回复的 wire 形状只接受文本，图片不能塞 base64，也不能
 * 被悄悄丢掉：两者都换成同一形状的文本——带附件引用时是 `[image <id>]`，兼容
 * 的内联块没有稳定 id，用 `[image <mediaType>]`。user 消息不走这里，仍按各
 * 适配器的图片块映射发送。
 * @param block - 一条消息里的图片块。
 * @returns 交给模型的占位文本。
 */
export function imagePlaceholderText(block: ImageBlock | ResolvedImageBlock): string {
  return 'attachment' in block ? `[image ${block.attachment.id}]` : `[image ${block.mediaType}]`
}

/**
 * 一份文件块在任意角色上的确定性占位文本。
 *
 * 文件字节不进请求：user 消息由 `buildRequest()` 先换成本函数的文本，其它角色
 * 由适配器换。文本给出两件事——用户起的名字，和字节在磁盘上的绝对路径；模型
 * 要读内容就按这个路径调文件工具。路径来自引用本身（`FileAttachmentRef.path`），
 * 所以日志里的引用能重建出同一个字符串，历史重放不依赖任何运行时上下文。
 * @param block - 一条消息里的文件块。
 * @returns 交给模型的占位文本。
 */
export function filePlaceholderText(block: FileBlock): string {
  const label = isNonEmptyString(block.attachment.name) ? block.attachment.name : block.attachment.id
  return `[file ${label} at ${block.attachment.path}]`
}

/**
 * 校验一条消息的正文：字符串直接通过，块数组必须非空且每块形状合法。
 *
 * 只拦形状，不判语义：哪种角色能带图、某个端点接不接受图片由适配器决定。
 * @param role - 该消息的角色，用于错误消息。
 * @param content - 待校验的正文。
 * @param resolved - 是否按「图片已解析」的边界校验图片块。
 */
export function assertValidContent(role: string, content: unknown, resolved = false): void {
  if (typeof content === 'string') return
  if (!Array.isArray(content)) {
    invalid(`role="${role}" content must be a string or an array of content blocks`)
  }
  if (content.length === 0) invalid('content blocks must not be empty')
  for (const block of content as readonly Record<string, unknown>[]) {
    if (block?.type === 'text') {
      if (typeof block.text !== 'string') invalid('text blocks require a string text')
      continue
    }
    if (block?.type === 'reasoning') {
      // 推理块只属于 assistant 历史；其它角色出现它说明调用方拼错了历史。
      if (role !== 'assistant') {
        invalid(`reasoning blocks are only valid on role="assistant", got role="${role}"`)
      }
      if (!isNonEmptyString(block.text)) invalid('reasoning blocks require a non-empty text')
      if (block.signature !== undefined && !isNonEmptyString(block.signature)) {
        invalid('reasoning block signature must be a non-empty string when present')
      }
      continue
    }
    if (block?.type === 'image') {
      if (resolved) {
        if (isNonEmptyString(block.mediaType) && isNonEmptyString(block.data)) continue
        if (role !== 'user' && isAttachmentRef(block.attachment)) continue
        invalid('resolved image blocks require a non-empty mediaType and base64 data')
      }
      // 公共请求只接受附件引用；内联字节是组装层交给 provider 的边界形状。
      if (isAttachmentRef(block.attachment)) continue
      invalid('image blocks require an attachment reference')
    }
    if (block?.type === 'file') {
      // 文件块只带附件引用；字节永远不进请求，适配器/组装层映射成文本占位。
      if (isFileAttachmentRef(block.attachment)) continue
      invalid('file blocks require a stored file attachment reference')
    }
    invalid(`unsupported content block type "${String(block?.type)}"`)
  }
}
