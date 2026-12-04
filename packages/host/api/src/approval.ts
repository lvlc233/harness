/**
 * 审批经纪人：把 `ctx.approval` 的 ask 挂起，等待 HTTP 客户端回应。
 *
 * 只在 host-api 内使用；它不执行命令，也不决定策略。prompt 通过监听器推给
 * 当前 chat 的 SSE，客户端 POST 回来后才 resolve。超时、聊天结束或会话不符都
 * 拒绝。
 *
 * id 用随机 UUID 而不是自增序号：HTTP 客户端只要拿到 id 就能批准一条挂起命令，
 * 可枚举的 id 等于把「批准」交给任何能发 POST 的本机进程。回应的请求还必须带上
 * 挂起时绑定的会话，否则跨会话（或跨站）的回应也能命中。
 *
 * @module @new-harness/host-api/approval
 */

import { randomUUID } from 'node:crypto'
import type { ApprovalRequest } from '@new-harness/approval'

/** 推给客户端的审批提示。 */
export interface ApprovalPrompt {
  /** 本次审批 id；随机 UUID，不可枚举。 */
  readonly id: string
  /** 命令原文。 */
  readonly command: string
  /** 执行目录。 */
  readonly cwd: string
  /** 发起审批的会话；老调用方省略。 */
  readonly sessionId?: string
}

/** 一次审批请求；可带发起会话。 */
export type ApprovalAsk = ApprovalRequest & { readonly sessionId?: string }

/** 审批经纪人。 */
export interface ApprovalBroker {
  /**
   * 发起一次审批并等待回应。
   * @param request - 命令请求。
   * @returns 是否允许。
   */
  ask(request: ApprovalAsk): Promise<boolean>
  /**
   * 监听待审批提示。
   * @param listener - 新提示回调。
   * @returns 取消监听。
   */
  onPrompt(listener: (prompt: ApprovalPrompt) => void): () => void
  /**
   * 回应一次审批。
   * @param id - 提示 id。
   * @param allow - 是否允许。
   * @param sessionId - 回应方声明的会话；挂起项绑定了会话时必须一致。
   * @returns 是否找到了挂起项并解决；会话不符时不解决、返回 false。
   */
  resolve(id: string, allow: boolean, sessionId?: string): boolean
  /** 拒绝所有挂起项。 */
  denyAll(): void
}

/** `createApprovalBroker()` 的选项。 */
export interface ApprovalBrokerOptions {
  /** 等待上限；默认 2 分钟。 */
  readonly timeoutMs?: number
}

/** 一个挂起项。 */
interface PendingApproval {
  readonly prompt: ApprovalPrompt
  readonly resolve: (allow: boolean) => void
  readonly timer: NodeJS.Timeout
}

/**
 * 创建审批经纪人。
 * @param options - 超时设置。
 * @returns 经纪人。
 */
export function createApprovalBroker(options: ApprovalBrokerOptions = {}): ApprovalBroker {
  const timeoutMs = options.timeoutMs ?? 120_000
  const pending = new Map<string, PendingApproval>()
  const listeners = new Set<(prompt: ApprovalPrompt) => void>()

  return {
    ask(request: ApprovalAsk): Promise<boolean> {
      const id = randomUUID()
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          resolve(false)
        }, timeoutMs)
        const prompt: ApprovalPrompt = {
          id,
          command: request.command,
          cwd: request.cwd,
          ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
        }
        pending.set(id, {
          prompt,
          resolve,
          timer,
        })
        for (const listener of listeners) {
          try {
            listener(prompt)
          } catch {
            // 单个监听器失败不影响审批。
          }
        }
      })
    },
    onPrompt(listener: (prompt: ApprovalPrompt) => void): () => void {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    resolve(id: string, allow: boolean, sessionId?: string): boolean {
      const entry = pending.get(id)
      if (entry === undefined) return false
      // 挂起项绑定了会话时，回应必须来自同一会话；不匹配不解决，保持挂起。
      if (entry.prompt.sessionId !== undefined && entry.prompt.sessionId !== sessionId) return false
      pending.delete(id)
      clearTimeout(entry.timer)
      entry.resolve(allow)
      return true
    },
    denyAll(): void {
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer)
        entry.resolve(false)
        pending.delete(id)
      }
    },
  }
}
