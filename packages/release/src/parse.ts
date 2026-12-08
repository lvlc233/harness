/**
 * 读磁盘 JSON 的字段读取器。
 *
 * store 与 supervisor 读的是同一个根下的两份文件，字段缺失或形状不对都必须明确
 * 失败（`store-corrupt`），所以读法是同一份实现：多一层私有拷贝，坏文件的判定就
 * 会分叉。
 *
 * @module @new-harness/release/parse
 */

import { ReleaseError } from './error.ts'

/**
 * 断言一个值是对象。
 * @param value - 待检查的值。
 * @param where - 出错时点名的位置。
 * @returns 对象的字段表。
 */
export function objectAt(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ReleaseError('store-corrupt', `${where} must be an object`)
  }
  return value as Record<string, unknown>
}

/**
 * 读一个必填字符串字段。
 * @param record - 字段表。
 * @param field - 字段名。
 * @param where - 出错时点名的位置。
 * @returns 字段值。
 */
export function textAt(record: Record<string, unknown>, field: string, where: string): string {
  const value = record[field]
  if (typeof value !== 'string' || value === '') {
    throw new ReleaseError('store-corrupt', `${where}.${field} must be a non-empty string`)
  }
  return value
}

/**
 * 读一个可缺省字符串字段。
 * @param record - 字段表。
 * @param field - 字段名。
 * @param where - 出错时点名的位置。
 * @returns 字段值或 undefined。
 */
export function optionalTextAt(record: Record<string, unknown>, field: string, where: string): string | undefined {
  const value = record[field]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new ReleaseError('store-corrupt', `${where}.${field} must be a string`)
  return value
}

/**
 * 读一个必填数字字段。
 * @param record - 字段表。
 * @param field - 字段名。
 * @param where - 出错时点名的位置。
 * @returns 字段值。
 */
export function numberAt(record: Record<string, unknown>, field: string, where: string): number {
  const value = record[field]
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ReleaseError('store-corrupt', `${where}.${field} must be a finite number`)
  }
  return value
}
