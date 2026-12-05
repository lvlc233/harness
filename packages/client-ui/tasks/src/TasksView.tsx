/**
 * 任务页容器：接 core 数据层（持久任务来自 `/api/tasks`，后台进程来自
 * `/api/jobs`），映射成展示模型并轮询。
 *
 * 这是两种对象：持久任务列表失败不影响后台进程列表的展示，两个读取互不覆盖。
 *
 * @module @new-harness/client-ui-tasks/TasksView
 */

import { useCallback, useEffect, useState } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import {
  cancelTask,
  listTasks,
  retryTask,
  startTask,
} from '@new-harness/client-ui-core/harness-runtime'
import { TasksPanel } from './TasksPanel.tsx'
import type { TaskAttemptView, TaskViewRow } from './task-view.ts'

/** 刷新间隔：job 输出环与任务结算都在宿主进程里，页面用轮询观察。 */
const REFRESH_MS = 2_000

/** core 返回的持久任务行。 */
type CoreTaskRow = Awaited<ReturnType<typeof listTasks>>['tasks'][number]

/**
 * 把 core 的持久任务映射成展示行；只搬后端报了的字段。
 * @param task - core 行。
 * @returns 展示行。
 */
function toTaskRow(task: CoreTaskRow): TaskViewRow {
  const history: TaskAttemptView[] = task.history.map((attempt) => ({
    attempt: attempt.attempt,
    status: attempt.status,
    ...(attempt.jobId === undefined ? {} : { jobId: attempt.jobId }),
    ...(attempt.startedAt === undefined ? {} : { startedAt: attempt.startedAt }),
    ...(attempt.endedAt === undefined ? {} : { endedAt: attempt.endedAt }),
    ...(attempt.error === undefined ? {} : { error: attempt.error }),
    ...(attempt.result === undefined ? {} : { result: attempt.result }),
  }))
  return {
    id: task.id,
    kind: task.kind,
    title: task.title,
    instruction: task.instruction,
    status: task.status,
    attempts: task.attempts,
    history,
    ...(task.owner === undefined ? {} : { owner: task.owner }),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.jobId === undefined ? {} : { jobId: task.jobId }),
    ...(task.error === undefined ? {} : { error: task.error }),
    ...(task.result === undefined ? {} : { result: task.result }),
  }
}

/**
 * 把未知异常转成可显示文本。
 * @param error - 异常。
 * @returns 文本。
 */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 任务页容器。
 * @returns 页面。
 */
export function TasksView() {
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const jobs = useUIStore((state) => state.jobs)
  const jobsError = useUIStore((state) => state.jobsError)
  const jobsLoaded = useUIStore((state) => state.jobsLoaded)
  const refreshJobs = useUIStore((state) => state.refreshJobs)
  const killJob = useUIStore((state) => state.killJob)
  const readJobOutput = useUIStore((state) => state.readJobOutput)
  const pushToast = useUIStore((state) => state.pushToast)

  const [tasks, setTasks] = useState<readonly TaskViewRow[]>([])
  const [tasksAvailable, setTasksAvailable] = useState(true)
  const [tasksLoading, setTasksLoading] = useState(true)
  const [tasksError, setTasksError] = useState<string | undefined>(undefined)
  const [busyKey, setBusyKey] = useState<string | undefined>(undefined)
  const [actionError, setActionError] = useState<string | undefined>(undefined)

  const refreshTasks = useCallback(async (signal?: AbortSignal): Promise<void> => {
    setTasksLoading(true)
    try {
      const payload = await listTasks(signal)
      if (signal?.aborted === true) return
      setTasksAvailable(payload.available)
      setTasks(payload.tasks.map(toTaskRow))
      setTasksError(undefined)
    } catch (error) {
      if (signal?.aborted === true) return
      setTasksError(errorText(error))
    } finally {
      if (signal?.aborted !== true) setTasksLoading(false)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void refreshTasks(controller.signal)
    void refreshJobs()
    const timer = window.setInterval(() => {
      void refreshTasks(controller.signal)
      void refreshJobs()
    }, REFRESH_MS)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [refreshTasks, refreshJobs, activeSessionId])

  const runTask = async (key: string, action: () => Promise<unknown>, success: string): Promise<void> => {
    setBusyKey(key)
    setActionError(undefined)
    try {
      await action()
      await refreshTasks()
      pushToast(success, 'success')
    } catch (error) {
      const message = errorText(error)
      setActionError(message)
      pushToast(`任务操作失败：${message}`, 'error')
    } finally {
      setBusyKey(undefined)
    }
  }

  return (
    <TasksPanel
      tasks={tasks}
      tasksLoading={tasksLoading}
      tasksError={tasksError}
      tasksAvailable={tasksAvailable}
      jobs={jobs}
      jobsLoading={!jobsLoaded && jobsError === undefined}
      jobsError={jobsError}
      busyKey={busyKey}
      actionError={actionError}
      onRefresh={() => {
        void refreshTasks()
        void refreshJobs()
      }}
      onStartTask={(id) => void runTask(`start:${id}`, () => startTask(id), '持久任务已启动')}
      onRetryTask={(id) => void runTask(`retry:${id}`, () => retryTask(id), '持久任务已重试')}
      onCancelTask={(id) => void runTask(`cancel:${id}`, () => cancelTask(id), '持久任务已取消')}
      onKillJob={(id) => {
        // store 的 killJob 自己把失败写进错误 toast 并刷新列表，不让容器再报一次成功。
        setBusyKey(`kill:${id}`)
        void killJob(id).finally(() => setBusyKey(undefined))
      }}
      onReadJobOutput={readJobOutput}
      onNotify={pushToast}
    />
  )
}
