/**
 * 任务队列视图：任务分组、状态与导出。
 *
 * @module @new-harness/client-ui-tasks
 */

import { lazy } from 'react'

/** 任务视图；按需加载以保留载入占位。 */
export const TasksView = lazy(() => import('./TasksView').then((module) => ({ default: module.TasksView })))

/** 主区域的 tasks 行。 */
export const manifest = { id: 'tasks', slot: 'stage', title: '任务', component: TasksView } as const
