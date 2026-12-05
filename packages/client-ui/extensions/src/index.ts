/**
 * 插件视图：列表、安装（本地目录）、删除、启停与重载。
 *
 * @module @new-harness/client-ui-extensions
 */

import { lazy } from 'react'

/** 插件视图；按需加载以保留载入占位。 */
export const ExtensionsView = lazy(() => import('./ExtensionsView').then((module) => ({ default: module.ExtensionsView })))

/** 主区域的 extensions 行。 */
export const manifest = { id: 'extensions', slot: 'stage', title: '扩展', component: ExtensionsView } as const
