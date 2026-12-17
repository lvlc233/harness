/**
 * 用假宿主跑真实定时器，验证 index.mjs 的契约与失败路径。
 * 运行：node verify.mjs（约 18 秒，主要是等 2 秒去抖与轮询）
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from './index.mjs'

const dir = mkdtempSync(join(tmpdir(), 'triggers-verify-'))
const file = join(dir, 'watched.txt')
writeFileSync(file, 'v1')

const tools = new Map()
const handles = new Map()
const sent = []
let effectCleanup

const ctx = {
  tools: {
    declare(definition) {
      tools.set(definition.name, definition)
      return () => {
        tools.delete(definition.name)
      }
    },
  },
  effect(fn) {
    effectCleanup = fn()
    return effectCleanup
  },
  agents: {
    handleOf(id) {
      return handles.get(id)
    },
  },
}
handles.set('agent-a', {
  send(input) {
    sent.push(input)
  },
})

const dispose = apply(ctx)
const defaultContext = { agent: { id: 'agent-a' }, cwd: dir }
const call = (name, input, context = defaultContext) => {
  const tool = tools.get(name)
  assert.ok(tool, 'tool declared: ' + name)
  return tool.execute(input, context)
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const touch = (content) => writeFileSync(file, content)
const list = () => {
  const result = call('trigger_list', {})
  assert.equal(result.isError, undefined)
  return result.content
}
const waitFire = () => sleep(2900)

const steps = []
const pass = (name) => {
  steps.push(name)
  console.log('ok - ' + name)
}

try {
  assert.deepEqual([...tools.keys()].sort(), ['trigger_cancel', 'trigger_create', 'trigger_list'])
  pass('声明三个工具')

  assert.equal(list(), '(no triggers)')
  pass('空列表返回 (no triggers)')

  assert.equal(call('trigger_create', { path: 'watched.txt', prompt: 'x', extra: 1 }).isError, true)
  assert.equal(call('trigger_create', { path: 'missing.txt', prompt: 'x' }).content.includes('ENOENT'), true)
  assert.equal(call('trigger_create', { path: '.', prompt: 'x' }).isError, true)
  assert.equal(call('trigger_create', { path: 'watched.txt', prompt: '   ' }).isError, true)
  assert.equal(call('trigger_create', { path: 'watched.txt', prompt: 'x', pollSeconds: 0.1 }).isError, true)
  assert.equal(call('trigger_create', { path: 'watched.txt', prompt: 'x', pollSeconds: 61 }).isError, true)
  assert.equal(call('trigger_create', { path: 'watched.txt', prompt: 'x', pollSeconds: '1' }).isError, true)
  assert.equal(call('trigger_create', { path: 'watched.txt', prompt: 'x' }, { cwd: dir }).isError, true)
  const missingHandle = call('trigger_create', { path: 'watched.txt', prompt: 'x' }, { agent: { id: 'agent-missing' }, cwd: dir })
  assert.equal(missingHandle.isError, true)
  assert.equal(missingHandle.content.includes('handle'), true)
  assert.equal(call('trigger_create', null).isError, true)
  pass('入参、文件、prompt、pollSeconds、agent、handle 的错误路径都返回 isError')

  const created = call('trigger_create', { path: 'watched.txt', prompt: '文件变了，看一下', pollSeconds: 0.2 })
  assert.equal(created.isError, undefined, created.content)
  assert.deepEqual(JSON.parse(created.content), {
    id: 'trigger-0001',
    path: file,
    prompt: '文件变了，看一下',
    agentId: 'agent-a',
  })
  let rows = JSON.parse(list())
  assert.equal(rows.length, 1)
  assert.equal(rows[0].lastFiredAt, null)
  assert.equal(rows[0].lastError, null)
  assert.equal(rows[0].firedCount, 0)
  pass('trigger_create 返回 id/path/prompt/agentId，初始 lastFiredAt=null、lastError=null、firedCount=0')

  await sleep(700)
  assert.equal(sent.length, 0)
  pass('文件未变时轮询不投递')

  touch('v2-longer')
  await sleep(150)
  touch('v3-longer-still')
  await waitFire()
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0], { content: '文件变了，看一下', source: 'trigger' })
  rows = JSON.parse(list())
  assert.equal(rows[0].firedCount, 1)
  assert.equal(rows[0].lastError, null)
  assert.equal(typeof rows[0].lastFiredAt, 'string')
  assert.equal(Number.isNaN(Date.parse(rows[0].lastFiredAt)), false)
  pass('去抖窗口内连续两次写入合并为一次投递，内容与 source 正确')

  handles.set('agent-a', {
    send() {
      throw new Error('boom')
    },
  })
  touch('v4-even-longer')
  await waitFire()
  rows = JSON.parse(list())
  assert.equal(rows[0].firedCount, 2)
  assert.equal(rows[0].lastError.includes('boom'), true)
  pass('send 抛错写入 lastError，不静默丢')

  handles.delete('agent-a')
  touch('v5-no-handle')
  await waitFire()
  rows = JSON.parse(list())
  assert.equal(rows[0].firedCount, 3)
  assert.equal(rows[0].lastError.includes('handle'), true)
  pass('触发时找不到 handle 写入 lastError')

  handles.set('agent-a', {
    send(input) {
      sent.push(input)
    },
  })
  touch('v6-recovered')
  await waitFire()
  rows = JSON.parse(list())
  assert.equal(rows[0].firedCount, 4)
  assert.equal(rows[0].lastError, null)
  assert.equal(sent.length, 2)
  pass('恢复后成功投递并清空 lastError')

  assert.equal(call('trigger_cancel', { id: 'trigger-9999' }).isError, true)
  assert.equal(call('trigger_cancel', {}).isError, true)
  assert.equal(call('trigger_cancel', { id: 'trigger-0001', extra: 1 }).isError, true)
  const cancelled = call('trigger_cancel', { id: 'trigger-0001' })
  assert.equal(cancelled.isError, undefined)
  assert.deepEqual(JSON.parse(cancelled.content), { id: 'trigger-0001', cancelled: true })
  assert.equal(list(), '(no triggers)')
  touch('v7-after-cancel')
  await sleep(2600)
  assert.equal(sent.length, 2)
  pass('trigger_cancel 清定时器并移除；之后的变化不再投递')

  const second = JSON.parse(call('trigger_create', { path: 'watched.txt', prompt: '二号', pollSeconds: 0.2 }).content)
  const third = JSON.parse(call('trigger_create', { path: 'watched.txt', prompt: '三号', pollSeconds: 0.2 }).content)
  assert.deepEqual([second.id, third.id], ['trigger-0002', 'trigger-0003'])
  rows = JSON.parse(list())
  assert.deepEqual(rows.map((row) => row.id), ['trigger-0002', 'trigger-0003'])
  pass('trigger_list 按 id 稳定排序')

  dispose()
  assert.equal(tools.size, 0)
  touch('v8-after-dispose')
  await sleep(2600)
  assert.equal(sent.length, 2)
  dispose()
  assert.equal(effectCleanup, dispose)
  pass('dispose 移除工具声明并清掉全部定时器；重复调用无副作用')

  console.log('\n' + steps.length + ' checks passed')
} finally {
  try {
    dispose()
  } catch (error) {
    console.error('dispose failed: ' + (error instanceof Error ? error.message : String(error)))
  }
  rmSync(dir, { recursive: true, force: true })
}
