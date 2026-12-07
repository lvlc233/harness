/**
 * tool 结果修剪：把一条过长的工具结果切成「头 + 标记 + 尾」，并保证替换后
 * 严格更短、且不超过 `pruneTokens`。
 *
 * 切片按码点累积字符权重（ASCII 每 4 字符 1 token，其余每字符 1 token），
 * 不切断代理对。原文只比阈值略大、头尾加标记装不下正收益时返回 undefined，
 * 宁可不修也不让结果变长。
 *
 * @module @new-harness/compaction/prune
 */

import { TEXT_CHARS_PER_TOKEN, estimateTextTokens } from '@new-harness/llm-token-meter'

/** 替换文本中间插入的确定性标记。 */
export const PRUNE_MARKER = '\n\n[... 工具结果中间段已修剪 ...]\n\n'

/** 标记本身的估算 token 价；挂载期校验与运行期预算共用。 */
export const PRUNE_MARKER_TOKENS = estimateTextTokens(PRUNE_MARKER)

/** 一次修剪的计划：替换正文与前后文本价。 */
export interface PrunePlan {
  /** 替换后的正文。 */
  readonly content: string
  /** 原文的估算 token 价。 */
  readonly beforeTokens: number
  /** 替换后的估算 token 价。 */
  readonly afterTokens: number
}

/**
 * 单个码点的估算 token 权重。
 * @param codePoint - 码点值。
 * @returns ASCII 为 `1/TEXT_CHARS_PER_TOKEN`，其余为 1。
 */
function weightOf(codePoint: number): number {
  return codePoint < 128 ? 1 / TEXT_CHARS_PER_TOKEN : 1
}

/**
 * 从开头按 token 预算切一段。
 * @param text - 原文。
 * @param budget - 这段最多占用的估算 token。
 * @returns 不超过预算的前缀，不切断代理对。
 */
function headSlice(text: string, budget: number): string {
  let used = 0
  let out = ''
  for (const char of text) {
    const weight = weightOf(char.codePointAt(0) ?? 0)
    if (used + weight > budget) break
    used += weight
    out += char
  }
  return out
}

/**
 * 从末尾按 token 预算切一段。
 * @param text - 原文。
 * @param budget - 这段最多占用的估算 token。
 * @returns 不超过预算的后缀，不切断代理对。
 */
function tailSlice(text: string, budget: number): string {
  const chars = Array.from(text)
  let used = 0
  let start = chars.length
  for (let index = chars.length - 1; index >= 0; index -= 1) {
    const weight = weightOf(chars[index]!.codePointAt(0) ?? 0)
    if (used + weight > budget) break
    used += weight
    start = index
  }
  return chars.slice(start).join('')
}

/**
 * 计划一次修剪。
 *
 * 预算里先扣掉标记自身的价格，剩下的按 `headRatio` 分给头尾。切完再复核
 * 「不超过 `pruneTokens`」与「严格小于原文」；任一不成立就不修剪。
 * @param content - 原始工具结果正文。
 * @param pruneTokens - 修剪阈值；0 或负数表示关闭。
 * @param headRatio - 预算里留给开头的比例，必须在 (0,1)。
 * @returns 修剪计划；没有正收益或参数无效时为 undefined。
 */
export function planPrune(
  content: string,
  pruneTokens: number,
  headRatio: number,
): PrunePlan | undefined {
  if (pruneTokens <= 0) return undefined
  const beforeTokens = estimateTextTokens(content)
  if (beforeTokens <= pruneTokens) return undefined
  const budget = pruneTokens - PRUNE_MARKER_TOKENS
  if (budget <= 0) return undefined
  const headTarget = Math.floor(budget * headRatio)
  const tailTarget = budget - headTarget
  const head = headSlice(content, headTarget)
  const tail = tailSlice(content, tailTarget)
  const replacement = `${head}${PRUNE_MARKER}${tail}`
  const afterTokens = estimateTextTokens(replacement)
  if (afterTokens > pruneTokens || afterTokens >= beforeTokens) return undefined
  return Object.freeze({ content: replacement, beforeTokens, afterTokens })
}
