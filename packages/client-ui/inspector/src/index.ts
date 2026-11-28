/**
 * 右侧活动面板：活动、文件、变更、上下文四个标签页。
 *
 * @module @new-harness/client-ui-inspector
 */

import { Inspector } from './Inspector'

export { Inspector }

/** 右侧活动面板的 inspector 行。 */
export const manifest = { id: 'inspector', slot: 'inspector', title: '活动面板', component: Inspector } as const
