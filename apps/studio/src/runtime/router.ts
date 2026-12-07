import { useUIStore } from '@new-harness/client-ui-core/store'
import { request } from '@new-harness/client-ui-core/harness-runtime'
import type { ChatItem } from '@new-harness/client-ui-core/types'

/** 路由器可以顺带执行的一个界面动作。 */
export type ModeRouteUi =
  | { readonly kind: 'open-surface'; readonly surface: string }
  | { readonly kind: 'clear-sessions' }
  | { readonly kind: 'new-session' }
  | { readonly kind: 'inspect-mode' }

/** 模式路由的一次判定。 */
export interface ModeRoute {
  /** 选中的模式 id。 */
  readonly mode: string
  /** 模型给的一句话理由。 */
  readonly reason?: string
  /** 这条消息同时要求的一个界面动作。 */
  readonly ui?: ModeRouteUi
}

/** 传给路由器的可召唤表面。 */
export interface SurfaceChoice {
  /** 表面 id。 */
  readonly id: string
  /** 表面标题。 */
  readonly title: string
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
 * 把路由结果里的 ui 字段校验成客户端动作；形状不对时忽略这一项。
 * @param value - 响应里的 ui。
 * @returns 合法的界面动作；没有或形状不对时为 undefined。
 */
function uiOf(value: unknown): ModeRouteUi | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (record.kind === 'open-surface' && typeof record.surface === 'string' && record.surface !== '') {
    return { kind: 'open-surface', surface: record.surface }
  }
  if (record.kind === 'clear-sessions') return { kind: 'clear-sessions' }
  if (record.kind === 'new-session') return { kind: 'new-session' }
  if (record.kind === 'inspect-mode') return { kind: 'inspect-mode' }
  return undefined
}

/**
 * 让宿主的路由器判定这条消息该由哪个模式接，或该执行哪个界面动作。
 *
 * 这是模型判定，不是前端关键词规则；失败抛服务端原文，由界面显示与重试。
 * @param message - 用户消息。
 * @param context - 可选的最近对话摘要。
 * @param surfaces - 当前可召唤的表面，供“看会话”这类界面请求匹配。
 * @returns 选中模式、理由与可选的界面动作。
 */
export async function routeMessage(
  message: string,
  context?: string,
  surfaces?: readonly SurfaceChoice[],
): Promise<ModeRoute> {
  let body: { mode?: unknown; reason?: unknown; ui?: unknown }
  try {
    body = await request<{ mode?: unknown; reason?: unknown; ui?: unknown }>('/session/route', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message,
        ...(context === undefined ? {} : { context }),
        ...(surfaces === undefined || surfaces.length === 0 ? {} : { surfaces }),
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
  const ui = uiOf(body.ui)
  return {
    mode: body.mode,
    ...(typeof body.reason === 'string' && body.reason !== '' ? { reason: body.reason } : {}),
    ...(ui === undefined ? {} : { ui }),
  }
}

/**
 * 在当前会话上切换模式（宿主重建同一会话的 harness），并同步本地会话的 mode。
 *
 * 只在空闲时调用；运行中切模式由界面阻止。没有会话时只记草稿模式。
 * @param mode - 目标模式 id。
 */
export async function switchToMode(mode: string): Promise<void> {
  const state = useUIStore.getState()
  if (state.activeSessionId === '') {
    state.setDraftMode(mode)
    return
  }
  const body = await request<{ mode?: unknown }>('/session/mode', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode }),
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
