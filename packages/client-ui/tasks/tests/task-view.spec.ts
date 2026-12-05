/**
 * 任务展示模型的纯函数契约：状态标签、色调、可用动作与统计。
 *
 * 动作判定必须与后端合法转移一致：pending 只能 start/cancel，running 只能
 * cancel，failed/interrupted/cancelled 只能 retry，completed 没有动作。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { taskActions, taskCardStatus, taskCounts, taskStatusLabel, taskStatusTone } from '../src/task-view.ts'
import type { TaskViewRow } from '../src/task-view.ts'

/** 构造一行任务。 */
function row(status: TaskViewRow['status'], id = status): TaskViewRow {
  return {
    id,
    kind: 'shell',
    title: id,
    instruction: 'echo',
    status,
    attempts: 0,
    history: [],
    createdAt: 1,
    updatedAt: 2,
  }
}

test('状态标签与色调覆盖全部任务状态', () => {
  assert.equal(taskStatusLabel('pending'), '等待启动')
  assert.equal(taskStatusLabel('running'), '运行中')
  assert.equal(taskStatusLabel('completed'), '已完成')
  assert.equal(taskStatusLabel('failed'), '失败')
  assert.equal(taskStatusLabel('interrupted'), '已中断')
  assert.equal(taskStatusLabel('cancelled'), '已取消')
  assert.equal(taskStatusLabel('weird'), 'weird')

  assert.equal(taskStatusTone('running'), 'info')
  assert.equal(taskStatusTone('completed'), 'success')
  assert.equal(taskStatusTone('failed'), 'danger')
  assert.equal(taskStatusTone('interrupted'), 'warning')
  assert.equal(taskCardStatus('pending'), 'queued')
  assert.equal(taskCardStatus('interrupted'), 'failed')
})

test('可用动作就是后端的合法转移，不多给也不少给', () => {
  assert.deepEqual(taskActions('pending'), { start: true, retry: false, cancel: true })
  assert.deepEqual(taskActions('running'), { start: false, retry: false, cancel: true })
  for (const status of ['failed', 'interrupted', 'cancelled'] as const) {
    assert.deepEqual(taskActions(status), { start: false, retry: true, cancel: false })
  }
  assert.deepEqual(taskActions('completed'), { start: false, retry: false, cancel: false })
})

test('统计只数真实行，cancelled 不混进完成或失败', () => {
  const counts = taskCounts([
    row('running', 'a'),
    row('running', 'b'),
    row('pending', 'c'),
    row('failed', 'd'),
    row('interrupted', 'e'),
    row('completed', 'f'),
    row('cancelled', 'g'),
  ])
  assert.deepEqual(counts, { running: 2, pending: 1, failed: 2, completed: 1 })
  assert.deepEqual(taskCounts([]), { running: 0, pending: 0, failed: 0, completed: 0 })
})
