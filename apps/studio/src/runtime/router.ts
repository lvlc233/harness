import { useUIStore } from '@new-harness/client-ui-core/store'
import { request, setSessionPin } from '@new-harness/client-ui-core/harness-runtime'

/**
 * 在指定会话上切换模式（宿主重建同一会话的 harness），并同步界面里的 mode。
 *
 * 只在空闲时调用；运行中切模式由界面阻止。没有会话时只记草稿模式。
 * `pin: true` 表示用户显式换方式（写 pinnedMode，之后不再判定）；判定自动
 * 换方式用 `pin: false`，不能把一次自动判定变成用户的固定。
 * @param mode - 目标模式 id。
 * @param options - `pin` 是否为用户显式动作；缺省 false。
 */
export async function switchToMode(
  mode: string,
  options: { readonly pin?: boolean } = {},
): Promise<void> {
  const state = useUIStore.getState()
  if (state.activeSessionId === '') {
    state.setDraftMode(mode)
    return
  }
  const pin = options.pin === true
  const sessionId = state.activeSessionId
  // 显式钉住这次请求的会话：宿主的模式端点按 x-session-id 找会话，不看 active。
  const body = await request<{ mode?: unknown }>('/session/mode', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': sessionId },
    body: JSON.stringify({ mode, pin }),
  })
  if (typeof body.mode !== 'string' || body.mode === '') {
    throw new Error('宿主没有返回切换后的模式')
  }
  const applied = body.mode
  useUIStore.setState((current) => ({
    sessions: current.sessions.map((session) =>
      session.id === sessionId ? { ...session, mode: applied } : session,
    ),
  }))
}

/**
 * 清掉会话的固定方式（“跟随系统选择”），之后消息重新参与判定。
 *
 * 只写元数据，不切换当前方式；固定方式本身不入本地缓存，界面下次从会话头读。
 */
export async function followAutomaticMode(): Promise<void> {
  const sessionId = useUIStore.getState().activeSessionId
  await setSessionPin(null, sessionId === '' ? undefined : sessionId)
}

/**
 * 清空宿主上的全部会话记录，并重置本地会话列表到空态。
 *
 * 破坏性操作；调用方必须先让用户确认。宿主空闲时才会成功，运行中返回 409。
 * @returns 删除数量与新会话 id。
 */
export async function clearAllSessions(): Promise<{ removed: number; sessionId: string }> {
  const body = await request<{ removed?: unknown; sessionId?: unknown }>('/sessions', {
    method: 'DELETE',
  })
  const removed = typeof body.removed === 'number' ? body.removed : 0
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
  // 会话文件已删，本地列表必须清空；随后重新连一次宿主拿新会话。
  useUIStore.setState({ sessions: [], activeSessionId: '' })
  await useUIStore.getState().connectHarness()
  return { removed, sessionId }
}
