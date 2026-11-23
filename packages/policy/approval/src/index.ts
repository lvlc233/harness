/**
 * 命令审批策略：把一条命令判定为 allow、deny 或 ask。
 *
 * 规则是正则，顺序固定：deny 优先，其次 allow，都没有命中时用 fallback。
 * 策略本身不执行命令、不询问用户；宿主把 ask 接到自己的提示上。
 *
 * @module @new-harness/approval-policy
 */

import type { Context } from 'cordis'
import { ApprovalService } from '@new-harness/approval'
import type { ApprovalRequest } from '@new-harness/approval'

/** 一条命令的审批结果。 */
export type ApprovalDecision = 'allow' | 'deny' | 'ask'

/** 审批规则。 */
export interface ApprovalRule {
  /** 匹配整条命令行的正则。 */
  readonly pattern: RegExp
  /** 命中后的决定；只允许 allow 或 deny。 */
  readonly decision: 'allow' | 'deny'
}

/** `createApprovalPolicy()` 的选项。 */
export interface ApprovalPolicyOptions {
  /** 允许的命令正则。 */
  readonly allow?: readonly RegExp[]
  /** 拒绝的命令正则；优先于 allow。 */
  readonly deny?: readonly RegExp[]
  /** 没有规则命中时的决定；默认 `ask`。 */
  readonly fallback?: ApprovalDecision
}

/** 审批策略。 */
export interface ApprovalPolicy {
  /**
   * 判定一条命令。
   * @param command - 完整命令行。
   * @returns 审批决定。
   */
  decide(command: string): ApprovalDecision
}

/**
 * 创建审批策略。
 * @param options - 允许/拒绝规则与兜底决定。
 * @returns 策略对象。
 */
export function createApprovalPolicy(options: ApprovalPolicyOptions = {}): ApprovalPolicy {
  const allow = (options.allow ?? []).map((pattern) => ({ pattern, decision: 'allow' as const }))
  const deny = (options.deny ?? []).map((pattern) => ({ pattern, decision: 'deny' as const }))
  const fallback = options.fallback ?? 'ask'
  return {
    decide(command: string): ApprovalDecision {
      for (const rule of deny) {
        if (rule.pattern.test(command)) return 'deny'
      }
      for (const rule of allow) {
        if (rule.pattern.test(command)) return 'allow'
      }
      return fallback
    },
  }
}

/** `PolicyApprovalProvider` 的选项。 */
export interface PolicyApprovalProviderOptions extends ApprovalPolicyOptions {
  /** ask 决定时调用的交互；缺省拒绝。 */
  readonly ask?: (request: ApprovalRequest) => boolean | Promise<boolean>
}

/** 把纯策略接到 `ctx.approval` 的 provider。 */
export class PolicyApprovalProvider extends ApprovalService {
  private readonly policy: ApprovalPolicy
  private readonly ask: ((request: ApprovalRequest) => boolean | Promise<boolean>) | undefined

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param options - 规则与 ask 回调。
   */
  constructor(ctx: Context, options: PolicyApprovalProviderOptions = {}) {
    super(ctx)
    this.policy = createApprovalPolicy(options)
    this.ask = options.ask
  }

  /**
   * 判定一条命令。
   * @param request - 审批请求。
   * @returns 是否允许。
   */
  async decide(request: ApprovalRequest): Promise<boolean> {
    const decision = this.policy.decide(request.command)
    if (decision === 'allow') return true
    if (decision === 'deny') return false
    return this.ask === undefined ? false : await this.ask(request)
  }
}