/**
 * 对话主区域：会话栏、消息流、输入框、工具/审批/提问/产物卡片。
 *
 * @module @new-harness/client-ui-chat
 */

import { ChatView } from './ChatView'

export { ChatView }
export { AttachmentThumb } from './AttachmentImage'

/** 主区域的对话行。 */
export const manifest = { id: 'chat', slot: 'stage', title: '对话', component: ChatView } as const
