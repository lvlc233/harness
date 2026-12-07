/**
 * 审批经纪人：把 `ctx.approval` 的 ask 与计划评审挂起，等待 HTTP 客户端回应。
 *
 * 只在 host-api 内使用；它不执行命令，也不决定策略。prompt 通过监听器推给
 * 当前 chat 的 SSE，客户端 POST 回来后才 resolve。超时、聊天结束或会话不符都
 * 拒绝。
 *
 * id 用随机 UUID 而不是自增序号：HTTP 客户端只要拿到 id 就能批准一条挂起命令，
 * 可枚举的 id 等于把「批准」交给任何能发 POST 的本机进程。回应的请求还必须带上
 * 挂起时绑定的会话，否则跨会话（或跨站）的回应也能命中。
 *
 * 命令审批与计划评审共用一份挂起表与 `resolve()`，但提示形状分开：命令提示带
 * `command`/`cwd`，计划评审带 `kind: 'plan'` 与 `plan` 原文；客户端按事件里的
 * `kind` 区分渲染。`allow: true` 在计划评审里表示批准计划。
 *
 * @module @new-harness/host-api/approval
 */

import { randomUUID } from 'node:crypto'
import type { ApprovalRequest } from '@new-harness/approval'

/** 推给客户端的命令审批提示。 */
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

/** 推给客户端的计划评审提示。 */
export interface PlanApprovalPrompt {
  /** 本次评审 id；随机 UUID，不可枚举。 */
  readonly id: string
  /** 提示类型：计划评审。 */
  readonly kind: 'plan'
  /** 待批准的计划原文（markdown）。 */
  readonly plan: string
  /** 发起评审的会话。 */
  readonly sessionId?: string
}

/** 一次命令审批请求；可带发起会话。 */
export type ApprovalAsk = ApprovalRequest & { readonly sessionId?: string }

/** 一次计划评审请求；可带发起会话。 */
export interface PlanAsk {
  /** 待批准的计划原文。 */
  readonly plan: string
  /** 发起评审的会话。 */
  readonly sessionId?: string
}

/** 审批经纪人。 */
export interface ApprovalBroker {
  /**
   * 发起一次命令审批并等待回应。
   * @param request - 命令请求。
   * @returns 是否允许。
   */
  ask(request: ApprovalAsk): Promise<boolean>
  /**
   * 发起一次计划评审并等待回应。
   *
   * 与命令审批共用同一份挂起表与 `resolve()`：`allow: true` 表示批准计划。
   * @param request - 计划评审请求。
   * @returns 是否批准。
   */
  askPlan(request: PlanAsk): Promise<boolean>
  /**
   * 监听待审批命令提示。
   * @param listener - 新提示回调。
   * @returns 取消监听。
   */
  onPrompt(listener: (prompt: ApprovalPrompt) => void): () => void
  /**
   * 监听待评审计划提示。
   * @param listener - 新提示回调。
   * @returns 取消监听。
   */
  onPlanPrompt(listener: (prompt: PlanApprovalPrompt) => void): () => void
  /**
   * 回应一次审批或评审。
   * @param id - 提示 id。
   * @param allow - 是否允许/批准。
   * @param sessionId - 回应方声明的会话；挂起项绑定了会话时必须一致。
   * @returns 是否找到了挂起项并解决；会话不符时不解决、返回 false。
   */
  resolve(id: string, allow: boolean, sessionId?: string): boolean
  /**
   * 当前仍在等待回应的提示。
   *
   * 提示只在发起时广播一次，刷新页面或换一个客户端就会错过；重连方用这里拿
   * 完整清单，按 `sessionId` 过滤出自己的那几条。
   * @returns 挂起中的提示，按发起顺序。
   */
  pending(): readonly (ApprovalPrompt | PlanApprovalPrompt)[]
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
  /** 挂起项绑定的会话；回应必须来自同一会话。 */
  readonly sessionId?: string
  /** 推给客户端的提示原文，重连方按它重建界面。 */
  readonly prompt: ApprovalPrompt | PlanApprovalPrompt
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
  const planListeners = new Set<(prompt: PlanApprovalPrompt) => void>()

  /**
   * 登记一个挂起项并广播提示。
   * @param id - 挂起项 id。
   * @param sessionId - 绑定的会话。
   * @param prompt - 推给客户端的提示。
   * @param broadcast - 把提示推给监听器。
   * @returns 等待回应；超时按拒绝解决。
   */
  const enqueue = (
    id: string,
    sessionId: string | undefined,
    prompt: ApprovalPrompt | PlanApprovalPrompt,
    broadcast: () => void,
  ): Promise<boolean> => new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      resolve(false)
    }, timeoutMs)
    pending.set(id, {
      ...(sessionId === undefined ? {} : { sessionId }),
      prompt,
      resolve,
      timer,
    })
    broadcast()
  })

  return {
    ask(request: ApprovalAsk): Promise<boolean> {
      const id = randomUUID()
      const prompt: ApprovalPrompt = {
        id,
        command: request.command,
        cwd: request.cwd,
        ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
      }
      return enqueue(id, request.sessionId, prompt, () => {
        for (const listener of listeners) {
          try {
            listener(prompt)
          } catch {
            // 单个监听器失败不影响审批。
          }
        }
      })
    },
    askPlan(request: PlanAsk): Promise<boolean> {
      const id = randomUUID()
      const prompt: PlanApprovalPrompt = {
        id,
        kind: 'plan',
        plan: request.plan,
        ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
      }
      return enqueue(id, request.sessionId, prompt, () => {
        for (const listener of planListeners) {
          try {
            listener(prompt)
          } catch {
            // 单个监听器失败不影响评审。
          }
        }
      })
    },
    onPrompt(listener: (prompt: ApprovalPrompt) => void): () => void {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    onPlanPrompt(listener: (prompt: PlanApprovalPrompt) => void): () => void {
      planListeners.add(listener)
      return () => planListeners.delete(listener)
    },
    resolve(id: string, allow: boolean, sessionId?: string): boolean {
      const entry = pending.get(id)
      if (entry === undefined) return false
      // 挂起项绑定了会话时，回应必须来自同一会话；不匹配不解决，保持挂起。
      if (entry.sessionId !== undefined && entry.sessionId !== sessionId) return false
      pending.delete(id)
      clearTimeout(entry.timer)
      entry.resolve(allow)
      return true
    },
    pending(): readonly (ApprovalPrompt | PlanApprovalPrompt)[] {
      return [...pending.values()].map((entry) => entry.prompt)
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
