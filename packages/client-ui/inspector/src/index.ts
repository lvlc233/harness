/**
 * 右侧活动面板：活动、轨迹、文件、变更、上下文与子代理标签页。
 *
 * @module @new-harness/client-ui-inspector
 */

import { Inspector } from './Inspector'

export { Inspector }

/** 右侧活动面板的 inspector 行。 */
export const manifest = { id: 'inspector', slot: 'inspector', title: '活动面板', component: Inspector } as const
