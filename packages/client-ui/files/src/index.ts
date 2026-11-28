/**
 * 文件浏览视图：目录树、文件预览与改动列表。
 *
 * @module @new-harness/client-ui-files
 */

import { lazy } from 'react'

/** 文件视图；主区域与右侧文件面板共用，按需加载以保留载入占位。 */
export const FilesView = lazy(() => import('./FilesView').then((module) => ({ default: module.FilesView })))

/** 主区域的 files 行。 */
export const manifest = { id: 'files', slot: 'stage', title: '文件', component: FilesView } as const
