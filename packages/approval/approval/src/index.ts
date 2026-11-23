/**
 * approval seam：`ctx.approval` 的 service definition。
 *
 * Consumer（shell、jobs）只问“这条命令能不能执行”；Provider 决定规则、交互
 * 与默认值。这样审批不再是每个工具自己的回调参数。
 *
 * @module @new-harness/approval
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'

/** 一次审批请求。 */
export interface ApprovalRequest {
  /** 请求类型；目前只有命令。 */
  readonly kind: 'command'
  /** 命令原文。 */
  readonly command: string
  /** 执行目录。 */
  readonly cwd: string
  /** 发起请求的工具名；provider 可用于区分。 */
  readonly tool?: string
}

/**
 * approval provider 的接口。
 */
export abstract class ApprovalService extends Service {
  /**
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'approval')
  }

  /**
   * 决定是否允许。
   * @param request - 审批请求。
   * @returns true 放行，false 拒绝。
   */
  abstract decide(request: ApprovalRequest): Promise<boolean>
}

declare module 'cordis' {
  interface Context {
    /** 由具体 provider 提供的审批服务。 */
    approval: ApprovalService
  }
}
