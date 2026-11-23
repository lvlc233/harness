/**
 * JSON 文件存储：读取、原子写入（temp + rename）与一个带默认值的小 store。
 *
 * 原子写入避免读到半截文件；JSON 损坏会报错而不是返回空值。写入前会创建
 * 父目录。
 *
 * @module @new-harness/storage
 */

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/**
 * 读取一个 JSON 文件。
 * @param path - 文件路径。
 * @returns 解析后的值；文件不存在时为 undefined。
 */
export async function readJson<T>(path: string): Promise<T | undefined> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    return JSON.parse(text) as T
  } catch (error) {
    throw new Error(`JSON file "${path}" is invalid: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * 原子写入一个 JSON 文件。
 * @param path - 文件路径。
 * @param value - 要写入的值。
 */
export async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  try {
    await rename(temp, path)
  } catch (error) {
    // Windows 上目标存在时 rename 可能失败；退化为先删再 rename。
    if ((error as NodeJS.ErrnoException).code === 'EEXIST' || (error as NodeJS.ErrnoException).code === 'EPERM') {
      await unlink(path).catch(() => {})
      await rename(temp, path)
      return
    }
    await unlink(temp).catch(() => {})
    throw error
  }
}

/** 一个带默认值的 JSON store。 */
export class JsonStore<T> {
  /** 文件路径。 */
  readonly path: string

  private readonly fallback: T

  /**
   * @param path - 文件路径。
   * @param fallback - 文件不存在时的默认值。
   */
  constructor(path: string, fallback: T) {
    this.path = path
    this.fallback = fallback
  }

  /**
   * 读取当前值。
   * @returns 文件内容；不存在时是 fallback。
   */
  async load(): Promise<T> {
    const value = await readJson<T>(this.path)
    return value === undefined ? this.fallback : value
  }

  /**
   * 写入新值。
   * @param value - 新值。
   */
  async save(value: T): Promise<void> {
    await writeJson(this.path, value)
  }

  /**
   * 读取、修改、写回。
   * @param update - 接收当前值的函数。
   * @returns 写入后的值。
   */
  async update(update: (current: T) => T): Promise<T> {
    const next = update(await this.load())
    await this.save(next)
    return next
  }
}
