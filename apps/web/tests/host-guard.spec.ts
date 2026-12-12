/**
 * Web host 的绑定与鉴权：默认 loopback；非 loopback 必须带 token。
 *
 * Host allowlist 与 DNS rebinding 的契约在 `packages/host/api/tests/host-guard.spec.ts`
 * 测，这里不重复。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request as rawRequest } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProviderFactory } from '@new-harness/llm'
import { startWebHost } from '../src/server.ts'
import { makeDistFixture } from './dist-fixture.ts'
import { withJudgeStub } from './judge-stub.ts'

// 这些用例只测绑定与鉴权；产物用夹具，不依赖仓库里是否构建过 dist/。
process.env.HARNESS_DIST = await makeDistFixture()

/** 固定回一段文本的 provider。 */
const factory: ProviderFactory = () => ({
  async *stream() {
    yield { type: 'text-delta', text: 'host ok' }
    yield { type: 'done', finishReason: 'stop' }
  },
})

/**
 * 用给定 Host 头请求页面。
 * @param host - 连接地址。
 * @param port - 端口。
 * @param hostHeader - 要伪造/发送的 Host 头。
 * @param authorization - 可选 Bearer 头。
 * @returns 状态码。
 */
function pageStatus(host: string, port: number, hostHeader: string, authorization?: string) {
  return new Promise<number>((resolvePromise, reject) => {
    const request = rawRequest({
      host,
      port,
      path: '/',
      headers: {
        host: hostHeader,
        ...(authorization === undefined ? {} : { authorization }),
      },
    }, (response) => {
      response.resume()
      response.on('end', () => resolvePromise(response.statusCode ?? 0))
    })
    request.on('error', reject)
    request.end()
  })
}

test('1) 非 loopback 绑定且没有 token 时启动失败', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-host-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-host-home-'))
  await assert.rejects(
    () => startWebHost({ port: 0, host: '0.0.0.0', cwd, home, llmFactory: withJudgeStub(factory) }),
    /refusing to bind 0\.0\.0\.0 without a token/,
  )
})

test('2) 非 loopback 绑定带 token 可以启动，页面仍要求 token', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-web-host-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-web-host-home-'))
  // 127.0.0.2 不是 allowlist 里的 loopback 名字，对启动校验来说等于「非 loopback」，
  // 但它仍落在本机回环网段，测试不会真的对外开端口。
  const host = await startWebHost({
    port: 0,
    host: '127.0.0.2',
    cwd,
    home,
    token: 'secret',
    llmFactory: withJudgeStub(factory),
  })
  try {
    const port = Number(new URL(host.url).port)
    assert.equal(await pageStatus('127.0.0.2', port, `127.0.0.2:${port}`), 401)
    assert.equal(await pageStatus('127.0.0.2', port, `127.0.0.2:${port}`, 'Bearer secret'), 200)
  } finally {
    await host.close()
  }
})
