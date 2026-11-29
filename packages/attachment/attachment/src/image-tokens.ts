/**
 * 图片的视觉 token 启发式估算。
 *
 * 算式固定、纯函数、不读字节：把图片按 512×512 像素分块，每块固定 85 token，
 * 向上取整到整块。85 是 OpenAI 低细节图（low detail）512×512 一块的公开口径，
 * 这里只借用它的数量级——真正计费仍以 provider 返回的 usage 为准。没有尺寸的
 * 引用（旧日志、头部解析失败）估算不出来，返回 undefined。
 *
 * 这是请求预算的计价单位：`@new-harness/loop` 的 `imageTokenBudget` 用它累计，
 * 没有尺寸时回落到 `imageBytesBudget`。
 *
 * @module @new-harness/attachment/image-tokens
 */

import type { ImageAttachmentRef } from './index.ts'

/** 估算用的分块边长（像素）：一张图按 512×512 切成若干块。 */
export const IMAGE_TOKEN_TILE_PX = 512

/** 每一块 512×512 计多少 token。 */
export const IMAGE_TOKENS_PER_TILE = 85

/**
 * 估算一张图片的视觉 token。
 *
 * 算式：`ceil(width / 512) * ceil(height / 512) * 85`，即按 512×512 分块、每块
 * 85 token；最小一张 1×1 也占一块（85 token），1024×512 与 512×1024 都是
 * 170 token。宽高缺失、非正数或不是整数时返回 undefined，表示「估算不出」，
 * 调用方应回落到按字节计。
 * @param ref - 带可选 `width` / `height` 的图片引用。
 * @returns 估算 token 数；引用没有可用尺寸时为 undefined。
 */
export function estimateImageTokens(
  ref: Pick<ImageAttachmentRef, 'width' | 'height'>,
): number | undefined {
  const { width, height } = ref
  if (typeof width !== 'number' || !Number.isInteger(width) || width <= 0) return undefined
  if (typeof height !== 'number' || !Number.isInteger(height) || height <= 0) return undefined
  const columns = Math.ceil(width / IMAGE_TOKEN_TILE_PX)
  const rows = Math.ceil(height / IMAGE_TOKEN_TILE_PX)
  return columns * rows * IMAGE_TOKENS_PER_TILE
}
