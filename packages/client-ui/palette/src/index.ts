/**
 * 命令面板：⌘K 打开，按关键词跳转视图、会话与命令。
 *
 * @module @new-harness/client-ui-palette
 */

import { lazy } from 'react'

/** 命令面板；按需加载。 */
export const CommandPalette = lazy(() => import('./CommandPalette').then((module) => ({ default: module.CommandPalette })))

/** 全局浮层的 palette 行。 */
export const manifest = { id: 'palette', slot: 'overlay', title: '命令面板', component: CommandPalette } as const
