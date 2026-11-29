/**
 * fs seam 的契约测试：服务注册名、访问器与随 context 释放。
 *
 * 读取、写入、列目录与 stat 的具体行为属于 provider 包；这里只钉住定义包
 * 的接口形状：provider 以 `fs` 名注册，消费方通过 `ctx.fs` 拿到它。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import { FsService } from '../src/index.ts'
import type { FsEntry, FsStat } from '../src/index.ts'

/** 不读盘的最小 provider；只用来验证 seam 的注册契约。 */
class StubFsProvider extends FsService {
  /**
   * @param _path - 绝对路径。
   * @param _maxBytes - 最大字节数。
   * @returns 空内容。
   */
  async read(_path: string, _maxBytes: number): Promise<Uint8Array> {
    return new Uint8Array()
  }

  /**
   * @param _path - 绝对路径。
   * @param _data - 内容。
   */
  async write(_path: string, _data: Uint8Array): Promise<void> {}

  /**
   * @param _path - 绝对路径。
   * @returns 空目录。
   */
  async list(_path: string): Promise<readonly FsEntry[]> {
    return []
  }

  /**
   * @param _path - 绝对路径。
   * @returns 空文件的 stat。
   */
  async stat(_path: string): Promise<FsStat> {
    return { isFile: false, isDirectory: false, size: 0 }
  }
}

test('1) provider 以 fs 名注册到 ctx，访问器与 Service 类型一致', async () => {
  const ctx = new Context()
  const provider = new StubFsProvider(ctx)
  assert.equal(provider instanceof Service, true)
  // cordis 的访问器返回 service 的代理对象，能通过 `instanceof` 认出 provider。
  assert.equal(ctx.fs instanceof FsService, true)
  assert.equal(ctx.get('fs') instanceof FsService, true)
  assert.equal(typeof ctx.fs.read, 'function')
  await ctx.fiber.dispose()
})

test('2) 一个 context 释放不影响另一个 context 的 fs provider', async () => {
  const first = new Context()
  const second = new Context()
  new StubFsProvider(first)
  new StubFsProvider(second)
  await first.fiber.dispose()
  assert.equal(first.get('fs'), undefined)
  assert.equal(second.get('fs') instanceof FsService, true)
  await second.fiber.dispose()
})

test('3) context 释放后 fs 服务随之卸载', async () => {
  const ctx = new Context()
  new StubFsProvider(ctx)
  await ctx.fiber.dispose()
  assert.equal(ctx.get('fs'), undefined)
})
