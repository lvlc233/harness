/**
 * 设置浮层：外观、模型、权限、MCP 与高级选项。
 *
 * @module @new-harness/client-ui-settings
 */

import { lazy } from 'react'

/** 设置浮层；按需加载。 */
export const SettingsModal = lazy(() => import('./SettingsModal').then((module) => ({ default: module.SettingsModal })))

export { ModeEditor } from './ModeEditor.tsx'
export type { ModeEditorProps } from './ModeEditor.tsx'

/** 全局浮层的 settings 行。 */
export const manifest = { id: 'settings', slot: 'overlay', title: '设置', component: SettingsModal } as const
