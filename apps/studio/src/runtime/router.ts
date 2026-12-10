import { useUIStore } from '@new-harness/client-ui-core/store'
import { request, setSessionPin } from '@new-harness/client-ui-core/harness-runtime'
import type { ChatItem } from '@new-harness/client-ui-core/types'

/** 模式路由的一次判定。 */
export interface ModeRoute {
  /** 选中的模式 id。 */
  readonly mode: string
  /** 模型给的一句话理由。 */
  readonly reason?: string
}

/**
 * 把最近几条对话压成路由上下文：只取 user / assistant 的文字，每条截断。
 *
 * @param messages - 当前会话消息。
 * @returns 供路由器理解的上下文；没有可用消息时为 undefined。
 */
export function routerContextOf(messages: readonly ChatItem[]): string | undefined {
  const lines: string[] = []
  for (const item of messages) {
    if (item.kind !== 'user' && item.kind !== 'assistant') continue
    const text = item.text.replace(/\s+/g, ' ').trim()
    if (text === '') continue
    lines.push(`${item.kind === 'user' ? '用户' : '助手'}：${text.slice(0, 400)}`)
  }
  if (lines.length === 0) return undefined
  return lines.slice(-8).join('\n').slice(0, 4000)
}

/**
 * 让宿主的路由器判定这条消息该由哪个模式接。
 *
 * 这是模型判定，不是前端关键词规则；失败抛服务端原文，由界面显示与重试。
 * 带上 `sessionId` 时按 `x-session-id` 对指定会话判定；新会话的第一句话没有
 * 会话可指，用宿主当前的模型选择判一次，判完再建会话发出去。
 * @param message - 用户消息。
 * @param context - 可选的最近对话摘要。
 * @param sessionId - 指定会话；省略时用运行时当前会话。
 * @returns 选中模式与理由。
 */
export async function routeMessage(
  message: string,
  context?: string,
  sessionId?: string,
): Promise<ModeRoute> {
  let body: { mode?: unknown; reason?: unknown }
  try {
    body = await request<{ mode?: unknown; reason?: unknown }>('/session/route', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(sessionId === undefined ? {} : { 'x-session-id': sessionId }),
      },
      body: JSON.stringify({
        message,
        ...(context === undefined ? {} : { context }),
      }),
      signal: AbortSignal.timeout(20_000),
    })
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new Error('模式路由超时，请重试')
    }
    throw error
  }
  if (typeof body.mode !== 'string' || body.mode.trim() === '') {
    throw new Error('模式路由没有返回模式')
  }
  return {
    mode: body.mode,
    ...(typeof body.reason === 'string' && body.reason !== '' ? { reason: body.reason } : {}),
  }
}

/**
 * 在指定会话上切换模式（宿主重建同一会话的 harness），并同步界面里的 mode。
 *
 * 只在空闲时调用；运行中切模式由界面阻止。没有会话时只记草稿模式。
 * `pin: true` 表示用户显式换方式（写 pinnedMode，之后不再路由）；路由器自动
 * 切方式必须用 `pin: false`，不能把一次自动判定变成用户的固定。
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
  // 显式钉住这次请求的会话：宿主的模式端点按 x-session-id 找会话，不看 active。
  const body = await request<{ mode?: unknown }>('/session/mode', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': state.activeSessionId },
    body: JSON.stringify({ mode, pin }),
  })
  if (typeof body.mode !== 'string' || body.mode === '') {
    throw new Error('宿主没有返回切换后的模式')
  }
  const applied = body.mode
  useUIStore.setState((current) => ({
    sessions: current.sessions.map((session) =>
      session.id === current.activeSessionId ? { ...session, mode: applied } : session,
    ),
  }))
}

/**
 * 清掉会话的固定方式（“跟随系统选择”），之后消息重新参与路由。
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
