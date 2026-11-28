/**
 * 扩展视图：MCP 服务器、技能、钩子与自动化。
 *
 * @module @new-harness/client-ui-extensions
 */

import { lazy } from 'react'

/** 扩展视图；按需加载以保留载入占位。 */
export const ExtensionsView = lazy(() => import('./ExtensionsView').then((module) => ({ default: module.ExtensionsView })))

/** 主区域的 extensions 行。 */
export const manifest = { id: 'extensions', slot: 'stage', title: '扩展', component: ExtensionsView } as const
