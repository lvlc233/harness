import type { ModeRouteUi } from './router'

/** “当前方式”表面的 id；路由的 `inspect-mode` 打开它。 */
export const MODE_INFO_SURFACE_ID = 'mode-info'

/** 路由界面动作的执行结论：打开哪张表面、是否换会话、这句话发不发、是否出确认条。 */
export interface UiIntentDecision {
  /** 要打开的表面 id；没有要打开的表面时不存在。 */
  readonly open?: string
  /** 模型要求打开、但注册表里没有的表面 id；界面必须把它显示给用户。 */
  readonly missingSurface?: string
  /** 先把这句话放进一个新会话再发。 */
  readonly newSession: boolean
  /** 这句话是否作为一条用户消息进入会话并跑一轮。 */
  readonly send: boolean
  /** 是否出“清空全部会话”的确认条。 */
  readonly confirmClear: boolean
}

/**
 * 把路由给出的界面动作翻译成界面要执行的结论。
 *
 * 界面是动作的投影：打开表面与把这句话发出去同时发生，投影不替代这句话。唯一
 * 例外是清空全部会话——破坏性、要确认，只出确认条，不发送也不动草稿。
 *
 * 表面 id 不在注册表里时不打开，但结论仍然要求发送：找不到表面是界面缺了那块
 * 面板，不是用户这句话没有意义。
 * @param ui - 路由器给出的界面动作。
 * @param surfaceIds - 客户端注册表里的表面 id。
 * @param hasSession - 发出这句话时是否已有会话。
 * @returns 打开、发送、确认三件事的结论。
 */
export function decideUiIntent(
  ui: ModeRouteUi,
  surfaceIds: readonly string[],
  hasSession: boolean,
): UiIntentDecision {
  if (ui.kind === 'clear-sessions') {
    return { newSession: false, send: false, confirmClear: true }
  }
  if (ui.kind === 'new-session') {
    // 没有会话时“开一个新会话”就是当前状态：不换会话，直接发。
    return { newSession: hasSession, send: true, confirmClear: false }
  }
  const surface = ui.kind === 'open-surface' ? ui.surface : MODE_INFO_SURFACE_ID
  if (!surfaceIds.includes(surface)) {
    return { missingSurface: surface, newSession: false, send: true, confirmClear: false }
  }
  return { open: surface, newSession: false, send: true, confirmClear: false }
}
