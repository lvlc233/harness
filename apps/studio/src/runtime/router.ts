import { useUIStore } from '@new-harness/client-ui-core/store'
import { request } from '@new-harness/client-ui-core/harness-runtime'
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
 * 让宿主的路由模型判定这条消息该由哪个模式接。
 *
 * 这是模型判定，不是前端关键词规则；失败抛服务端原文，由界面显示与重试。
 * @param message - 用户消息。
 * @param context - 可选的最近对话摘要。
 * @returns 选中模式与理由。
 */
export async function routeMessage(message: string, context?: string): Promise<ModeRoute> {
  let body: { mode?: unknown; reason?: unknown }
  try {
    body = await request<{ mode?: unknown; reason?: unknown }>('/session/route', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message, ...(context === undefined ? {} : { context }) }),
      signal: AbortSignal.timeout(20_000),
    })
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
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
