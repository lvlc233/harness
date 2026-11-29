/**
 * 图片的视觉 token 启发式估算。
 *
 * 提供两套口径：`estimateImageTokens()` 是固定 512×512 分块 × 85 token 的通用
 * 回落；`estimateImageTokensFor()` 按 provider 选择更贴近其公开口径的算式。
 * 两者都是本地预算用的启发式，不是 provider 回执的精确计费：真正账单以 provider
 * 返回的 usage 为准。没有尺寸的引用（旧日志、头部解析失败）估算不出来，返回
 * undefined。
 *
 * `@new-harness/loop` 的 `imageTokenBudget` 用它累计，没有尺寸时回落到
 * `imageBytesBudget`。
 *
 * @module @new-harness/attachment/image-tokens
 */

import type { ImageAttachmentRef } from './index.ts'

/** 估算用的分块边长（像素）：一张图按 512×512 切成若干块。 */
export const IMAGE_TOKEN_TILE_PX = 512

/** 每一块 512×512 计多少 token。 */
export const IMAGE_TOKENS_PER_TILE = 85

/** OpenAI 兼容 low detail 的固定 token 数：不随图片尺寸变化。 */
export const OPENAI_LOW_IMAGE_TOKENS = 85

/** OpenAI 兼容 high detail 每块 512×512 追加的 token 数。 */
export const OPENAI_HIGH_IMAGE_TILE_TOKENS = 170

/** Anthropic 口径里每个 token 对应的像素数（约数）。 */
export const ANTHROPIC_IMAGE_PIXELS_PER_TOKEN = 750

/** OpenAI 兼容图片的细节档位；缺省按 high（接近端点 auto 的默认行为）。 */
export type ImageTokenDetail = 'low' | 'high'

/**
 * 读取引用里可用的像素宽高。
 * @param ref - 带可选 `width` / `height` 的图片引用。
 * @returns 两个正整数；引用没有可用尺寸时为 undefined。
 */
function pixelsOf(
  ref: Pick<ImageAttachmentRef, 'width' | 'height'>,
): { readonly width: number; readonly height: number } | undefined {
  const { width, height } = ref
  if (typeof width !== 'number' || !Number.isInteger(width) || width <= 0) return undefined
  if (typeof height !== 'number' || !Number.isInteger(height) || height <= 0) return undefined
  return { width, height }
}

/**
 * 估算一张图片的视觉 token（通用口径）。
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
  const pixels = pixelsOf(ref)
  if (pixels === undefined) return undefined
  const columns = Math.ceil(pixels.width / IMAGE_TOKEN_TILE_PX)
  const rows = Math.ceil(pixels.height / IMAGE_TOKEN_TILE_PX)
  return columns * rows * IMAGE_TOKENS_PER_TILE
}

/**
 * 按 provider 估算一张图片的视觉 token。
 *
 * - `openai` / `deepseek`（OpenAI 兼容）：low detail 固定 85 token；high detail
 *   是 `85 + 170 × ceil(width/512) × ceil(height/512)`。适配器当前不发送
 *   `detail`，端点默认行为接近 high，所以缺省取 `high`。
 * - `anthropic`：`ceil(width × height / 750)`。
 * - 其它 provider：回落到 {@link estimateImageTokens} 的 512 分块 × 85。
 *
 * 这是本地预算的估算，不是 provider 回执的精确计费；没有可用尺寸时返回
 * undefined。
 * @param providerId - route 里的 provider 身份，大小写不敏感。
 * @param ref - 带可选 `width` / `height` 的图片引用。
 * @param options - 可选的 `detail`，只影响 OpenAI 兼容口径。
 * @returns 估算 token 数；引用没有可用尺寸时为 undefined。
 */
export function estimateImageTokensFor(
  providerId: string,
  ref: Pick<ImageAttachmentRef, 'width' | 'height'>,
  options: { readonly detail?: ImageTokenDetail } = {},
): number | undefined {
  const pixels = pixelsOf(ref)
  if (pixels === undefined) return undefined
  const provider = typeof providerId === 'string' ? providerId.toLowerCase() : ''
  if (provider === 'openai' || provider === 'deepseek') {
    if ((options.detail ?? 'high') === 'low') return OPENAI_LOW_IMAGE_TOKENS
    const tiles = Math.ceil(pixels.width / IMAGE_TOKEN_TILE_PX)
      * Math.ceil(pixels.height / IMAGE_TOKEN_TILE_PX)
    return OPENAI_LOW_IMAGE_TOKENS + OPENAI_HIGH_IMAGE_TILE_TOKENS * tiles
  }
  if (provider === 'anthropic') {
    return Math.ceil((pixels.width * pixels.height) / ANTHROPIC_IMAGE_PIXELS_PER_TOKEN)
  }
  return estimateImageTokens(ref)
}
