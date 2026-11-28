/**
 * 终端面板：底部浮层里的一行行终端输出。
 *
 * @module @new-harness/client-ui-terminal
 */

import { lazy } from 'react'

/** 终端面板；按需加载。 */
export const TerminalPanel = lazy(() => import('./TerminalPanel').then((module) => ({ default: module.TerminalPanel })))

/** 全局浮层的 terminal 行。 */
export const manifest = { id: 'terminal', slot: 'overlay', title: '终端', component: TerminalPanel } as const
