/**
 * provider 的端点发现缓存：目录结构、规范化与结构校验。
 *
 * 缓存只由 `refreshModels()` 的成功结果写入；失败保留上一次的目录，只在
 * `error` 里留下这次失败的原因。形状词汇在 `types.ts`。
 *
 * @module @new-harness/llm/catalog
 */

import type { LlmModelInfo } from './types.ts'
import { isNonEmptyString } from './validate.ts'

/**
 * 一个 provider 的端点发现缓存。
 *
 * `models` 只由成功刷新写入；失败不改动它，只在 `error` 里留下这次失败的原因。
 */
export interface ProviderCatalog {
  /** 最近一次成功发现的模型目录；从未成功刷新过时为空数组。 */
  readonly models: readonly LlmModelInfo[]
  /** 最近一次发现失败的原因；成功刷新会清掉它。 */
  readonly error?: string
}

/** 空的发现缓存；冻结后共享，避免每次挂载时新建对象。 */
export const EMPTY_CATALOG: ProviderCatalog = Object.freeze({ models: Object.freeze([]) })

/**
 * 把一个模型的元数据复制成内部对象并冻结；未声明的可选字段不出现。
 * @param model - 端点发现或适配器返回的模型元数据。
 * @returns 冻结后的同形副本。
 */
export function normalizeModel(model: LlmModelInfo): LlmModelInfo {
  const efforts = model.reasoningEfforts?.map((effort) => Object.freeze({
    id: effort.id,
    ...(effort.label === undefined ? {} : { label: effort.label }),
  }))
  return Object.freeze({
    id: model.id,
    ...(model.label === undefined ? {} : { label: model.label }),
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
    ...(efforts === undefined ? {} : { reasoningEfforts: Object.freeze(efforts) }),
    ...(model.inputModalities === undefined
      ? {}
      : { inputModalities: Object.freeze([...model.inputModalities]) }),
    ...(model.priceIn === undefined ? {} : { priceIn: model.priceIn }),
    ...(model.priceOut === undefined ? {} : { priceOut: model.priceOut }),
    ...(model.systemPromptUpdate === undefined
      ? {}
      : { systemPromptUpdate: model.systemPromptUpdate }),
  })
}

/**
 * 校验一份模型目录，返回第一个问题；目录合法时返回 undefined。
 *
 * 只做结构校验：字段类型、正整数、枚举取值、同一模型内力度 id 不重复。
 * 唯一的使用者是 `refreshModels()`，校验的是端点发现的结果。
 * @param models - 待校验的目录；类型未知，按结构逐项检查。
 * @param field - 错误消息里该目录的路径名。
 * @returns 问题描述；合法时为 undefined。
 */
export function modelCatalogError(models: unknown, field: string): string | undefined {
  if (!Array.isArray(models)) return `${field} must be an array`
  for (const [index, model] of models.entries()) {
    const at = `${field}[${index}]`
    if (model === null || typeof model !== 'object') return `${at} must be a model object`
    const candidate = model as LlmModelInfo
    if (!isNonEmptyString(candidate.id)) return `${at}.id must be a non-empty string`
    if (candidate.label !== undefined && !isNonEmptyString(candidate.label)) {
      return `${at}.label must be a non-empty string`
    }
    if (
      candidate.contextWindow !== undefined
      && (!Number.isInteger(candidate.contextWindow) || candidate.contextWindow <= 0)
    ) {
      return `${at}.contextWindow must be a positive integer`
    }
    if (
      candidate.maxOutputTokens !== undefined
      && (!Number.isInteger(candidate.maxOutputTokens) || candidate.maxOutputTokens <= 0)
    ) {
      return `${at}.maxOutputTokens must be a positive integer`
    }
    for (const field of ['priceIn', 'priceOut'] as const) {
      const price = candidate[field]
      if (price !== undefined && (typeof price !== 'number' || !Number.isFinite(price) || price < 0)) {
        return `${at}.${field} must be a non-negative finite number`
      }
    }
    if (candidate.reasoningEfforts !== undefined) {
      if (!Array.isArray(candidate.reasoningEfforts)) return `${at}.reasoningEfforts must be an array`
      const seen = new Set<string>()
      for (const [effortIndex, effort] of candidate.reasoningEfforts.entries()) {
        const effortAt = `${at}.reasoningEfforts[${effortIndex}]`
        if (effort === null || typeof effort !== 'object') {
          return `${effortAt} must be a reasoning effort object`
        }
        if (!isNonEmptyString(effort.id)) return `${effortAt}.id must be a non-empty string`
        if (effort.label !== undefined && !isNonEmptyString(effort.label)) {
          return `${effortAt}.label must be a non-empty string`
        }
        if (seen.has(effort.id)) return `${effortAt}.id "${effort.id}" is duplicated`
        seen.add(effort.id)
      }
    }
    if (candidate.inputModalities !== undefined) {
      if (!Array.isArray(candidate.inputModalities)) {
        return `${at}.inputModalities must be an array`
      }
      for (const modality of candidate.inputModalities) {
        if (modality !== 'text' && modality !== 'image') {
          return `${at}.inputModalities may only contain "text" or "image"`
        }
      }
    }
    if (
      candidate.systemPromptUpdate !== undefined
      && candidate.systemPromptUpdate !== 'in-history'
      && candidate.systemPromptUpdate !== 'leading'
    ) {
      return `${at}.systemPromptUpdate must be "in-history" or "leading"`
    }
  }
  return undefined
}
