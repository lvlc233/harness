/**
 * 计划模式（v1）：会话级「先计划、经人批准再执行」的状态。
 *
 * 状态只进会话头（`SessionMeta.plan`），不出新事件：它和模型选择一样是会话级
 * 选择，恢复与 fork 都靠 header 折叠出状态；每一步是否生效可以从
 * `request/snapshot.system` 里看到（计划策略段在不在）。激活时注册一个系统
 * 提示词段，是**软约束**——工具目录不变，`exit_plan_mode` 两种状态下都在。
 *
 * 退出只能经人评审：入口通过 `HarnessOptions.reviewPlan` 提供通道（CLI 终端
 * 提问、Web 审批弹层）；没有通道或通道抛错时工具失败关闭，不自动通过。
 *
 * @module @new-harness/bundle-core/plan-mode
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'
import type { ToolResult } from '@new-harness/tools'
import type { PlanReviewer } from './types.ts'

/**
 * 计划模式激活时追加到系统提示词里的策略段。
 *
 * 固定文本而不是可配置项：v1 只验证这条路径，部署要换措辞时再抽成行 config。
 * 段名与排序见 {@link PlanModeService}。
 */
export const PLAN_POLICY_SECTION = `Plan mode is active. Explore the codebase and design the solution first; do not implement it or modify the workspace yet.

When the plan is complete, write it in markdown starting with a heading, then call exit_plan_mode with the full plan text. A human reviews the plan: approval leaves plan mode and lets you execute; rejection keeps plan mode and returns feedback you should use to revise the plan.`

/** 计划策略段的注册名。 */
const PLAN_SECTION_NAME = 'plan-policy'

/** 计划策略段的排序：排在主 system（0）、项目指令（10）与 MCP 段（20）之后。 */
const PLAN_SECTION_ORDER = 30

/** {@link PlanModeService} 的选项。 */
export interface PlanModeOptions {
  /** 计划评审通道；省略时 `exit_plan_mode` 失败关闭。 */
  readonly reviewPlan?: PlanReviewer
}

/**
 * 会话级计划模式服务（`ctx.planMode`）。
 *
 * 由 core 的 `plan-mode` 行创建；`createHarness()` 在打开会话后调用
 * {@link attach}，把会话 id、初始状态与评审通道接起来。`set()` 先写会话头再改
 * 内存状态，写失败时状态不变；策略段的注册/撤销跟着状态走，所以下一次请求
 * （下一步组装）就会看到新的系统提示词。
 */
export class PlanModeService extends Service {
  /** 依赖：context 服务用于注册策略段，tools 用于声明退出工具，持久化用于写头。 */
  static inject = ['context', 'tools', 'sessionPersistence']

  private readonly reviewer: PlanReviewer | undefined
  private activeState = false
  private sessionKey: string | undefined
  private sectionDisposer: (() => void) | undefined

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param options - 评审通道。
   */
  constructor(ctx: Context, options: PlanModeOptions = {}) {
    super(ctx, 'planMode')
    this.reviewer = options.reviewPlan
    // 退出工具始终注册：进入/离开计划模式只改提示词，不改变请求的工具目录。
    this.ctx.effect(
      () => this.ctx.tools.declare({
        name: 'exit_plan_mode',
        description: 'Submit the completed plan for human review. Only available while plan mode is active; approval leaves plan mode and rejection returns feedback.',
        parameters: {
          type: 'object',
          properties: {
            plan: {
              type: 'string',
              description: 'The complete plan in markdown, starting with a heading.',
            },
          },
          required: ['plan'],
          additionalProperties: false,
        },
        execute: (input) => this.runExit(input),
      }),
      'planMode.declare(exit_plan_mode)',
    )
  }

  /** 计划模式是否处于激活状态。 */
  get active(): boolean {
    return this.activeState
  }

  /**
   * 绑定会话并应用恢复出来的初始状态。
   *
   * 由 `createHarness()` 在打开会话后调用一次，之后 `set()` 才有会话可写。
   * @param sessionId - 当前会话 id。
   * @param initial - 会话头恢复出来的状态；新会话是 false。
   */
  attach(sessionId: string, initial: boolean): void {
    if (typeof initial !== 'boolean') {
      throw new Error('plan mode initial state must be a boolean')
    }
    this.sessionKey = sessionId
    this.applyState(initial)
  }

  /**
   * 切换计划模式：先写会话头，写成功后再改内存状态与策略段。
   * @param active - 是否激活。
   * @returns 生效后的状态。
   */
  async set(active: boolean): Promise<boolean> {
    if (typeof active !== 'boolean') {
      throw new Error('plan mode must be toggled with a boolean')
    }
    const sessionId = this.sessionKey
    if (sessionId === undefined) {
      throw new Error('plan mode is not attached to a session yet')
    }
    await this.ctx.sessionPersistence.updateMeta(sessionId, { plan: active })
    this.applyState(active)
    return this.activeState
  }

  /**
   * 更新内存状态与策略段；重复设置同一状态不重复注册。
   * @param active - 目标状态。
   */
  private applyState(active: boolean): void {
    if (this.activeState === active) return
    this.activeState = active
    if (active) {
      this.sectionDisposer = this.ctx.context.registerSection({
        name: PLAN_SECTION_NAME,
        order: PLAN_SECTION_ORDER,
        text: PLAN_POLICY_SECTION,
      })
      return
    }
    this.sectionDisposer?.()
    this.sectionDisposer = undefined
  }

  /**
   * `exit_plan_mode` 的执行体。
   *
   * 非计划模式、缺少评审通道、评审拒绝都返回失败结果而不是静默通过；批准时
   * 先退出计划模式，再把规范值 `{"approved":true}` 写进工具结果。
   * @param input - 工具入参，必须带非空 `plan` 字符串。
   * @returns 工具结果。
   */
  private async runExit(input: unknown): Promise<ToolResult> {
    if (!this.activeState) {
      throw new Error('exit_plan_mode is only available while plan mode is active')
    }
    if (typeof input !== 'object' || input === null) {
      throw new Error('exit_plan_mode input must be an object with a plan string')
    }
    const plan = (input as Record<string, unknown>).plan
    if (typeof plan !== 'string' || plan.trim() === '') {
      throw new Error('exit_plan_mode input.plan must be a non-empty string')
    }
    const review = this.reviewer
    if (review === undefined) {
      // 失败关闭：不能因为没有评审通道就自动退出计划模式。
      return {
        content: 'exit_plan_mode failed: this host has no plan review channel; leave plan mode with /plan off and review the plan before executing',
        isError: true,
      }
    }
    const decision = await review({ plan })
    if (decision.approved) {
      await this.set(false)
      return { content: JSON.stringify({ approved: true }) }
    }
    const feedback = decision.feedback === undefined || decision.feedback.trim() === ''
      ? 'plan not approved by the user; keep planning'
      : `plan not approved: ${decision.feedback}`
    return { content: feedback, isError: true }
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 core 的 `plan-mode` 行提供的计划模式服务。 */
    planMode: PlanModeService
  }
}
