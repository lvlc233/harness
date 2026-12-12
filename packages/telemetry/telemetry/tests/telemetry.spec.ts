/**
 * 遥测的契约测试：记录 phase/error/record、计数、flush 与 close。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import type { Agent, AgentDriver, AgentDriverHost } from '@new-harness/agent'
import RecordStore from '@new-harness/record'
import { attachTelemetry } from '../src/index.ts'

/** 什么都不做的 driver。 */
class StubDriver implements AgentDriver {
  /**
   * @param _agent - 只读视图。
   * @param _host - driver host。
   */
  start(_agent: Agent, _host: AgentDriverHost): void {}
}

test('1) 记录事件、计数并落盘', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-telemetry-'))
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  await ctx.use(RecordStore)
  ctx.agents.registerDriver(() => new StubDriver())
  const telemetry = attachTelemetry(ctx, { home, now: () => 7 })
  const agent = await ctx.agents.create({})
  const record = ctx.records.create({ kind: 'memory' })
  await record.append('user/message', { content: 'hi' })
  ctx.emit('agent/error', agent.agent, new Error('boom'))
  await telemetry.flush()

  const lines = (await readFile(telemetry.path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
  assert.ok(lines.some((line) => line.type === 'event' && line.eventType === 'user/message'))
  assert.ok(lines.some((line) => line.type === 'error' && line.message === 'boom'))
  assert.equal(telemetry.counts.event, 1)
  assert.equal(telemetry.counts['event:user/message'], 1)
  assert.equal(telemetry.counts.error, 1)
  await telemetry.close()
  await ctx.fiber.dispose()
})

test('2) close 后不再记录', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-telemetry-'))
  const ctx = new Context()
  await ctx.use(RecordStore)
  const telemetry = attachTelemetry(ctx, { home })
  const record = ctx.records.create({ kind: 'memory' })
  await telemetry.close()
  await record.append('user/message', { content: 'late' })
  await telemetry.flush()
  assert.equal(telemetry.counts.event, undefined)
  await ctx.fiber.dispose()
})
