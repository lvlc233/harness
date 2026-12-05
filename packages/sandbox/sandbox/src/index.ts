/**
 * 沙箱子系统 seam：`ctx.sandbox` 的 service definition 与平台无关的词汇。
 *
 * 一个 provider 在 spawn 前为一次调用准备执行方式：它可以选择只做策略检查
 * （`sandbox-local`）、返回一段包好的命令（bwrap / sandbox-exec / Windows
 * restricted-token runner），或者直接拒绝。`SandboxPrepared` 报告这次调用的
 * 生效访问级别与强制执行强度；无法强制执行所请求访问级别时必须抛
 * `SandboxUnavailableError`，绝不静默无限制运行。
 *
 * @module @new-harness/sandbox
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'

/**
 * 一次调用的文件访问访问级别。
 *
 * - `read-only`：拒绝写入（必要的 sink 除外）；
 * - `workspace-write`：只允许写工作区根与 provider 定义的临时区；
 * - `danger-full-access`：不做隔离，直接 spawn。
 */
export type SandboxAccess = 'read-only' | 'workspace-write' | 'danger-full-access'

/**
 * provider 对请求访问级别的实际管辖程度。
 *
 * `full` 表示 access 承诺的每个文件操作都由 OS 机制管辖；`partial` 表示活动
 * backend 或较旧内核只管辖子集（Windows ACL / 低完整性档就是 partial）。
 * 消费方需要绝对边界时可以拒绝 partial。
 */
export type SandboxEnforcement = 'full' | 'partial'

/** 交给 sandbox 的命令请求。 */
export interface SandboxRequest {
  /** 命令原文。 */
  readonly command: string
  /** 解析后的执行目录。 */
  readonly cwd: string
  /**
   * 本次调用请求的访问级别；省略时使用 provider 的部署默认值。
   *
   * 请求比部署默认更宽的访问级别时，provider 必须拒绝（不能靠一次调用静默提权）；
   * 更窄的访问级别可以由 provider 选择支持或拒绝。
   */
  readonly access?: SandboxAccess
}

/**
 * 一次调用的执行计划。
 *
 * `command` 是默认要 spawn 的命令字符串（消费方可以继续用 `shell: true`）；
 * 平台 runner 需要 argv 前缀时两者都可以用：
 * - Windows 低完整性：`command` 已是 `powershell -File sandbox-run.ps1 ...`；
 * - Linux/macOS：`command` 已是 shell 安全的 `bwrap ... -- /bin/sh -c '<cmd>'`
 *   或 `sandbox-exec -p '<profile>' /bin/sh -c '<cmd>'`。
 */
export interface SandboxPrepared {
  /** 最终执行的命令（可能已被 provider 包好）。 */
  readonly command: string
  /** 最终执行目录。 */
  readonly cwd: string
  /** 本次调用生效的访问级别；旧 provider 可以省略。 */
  readonly access?: SandboxAccess
  /** 本次调用的强制执行强度；旧 provider 可以省略。 */
  readonly enforcement?: SandboxEnforcement
}

/** 命令被 sandbox 策略拒绝。 */
export class SandboxDeniedError extends Error {
  /** 机器可读的错误码。 */
  readonly code = 'SANDBOX_DENIED'

  /**
   * @param message - 拒绝原因，会进入工具结果。
   */
  constructor(message: string) {
    super(message)
    this.name = 'SandboxDeniedError'
  }
}

/**
 * 请求的访问级别在这台机器上无法强制执行。
 *
 * 抛出它意味着**没有 spawn**：调用方必须把消息交给模型/用户，绝不能退回到
 * 无限制运行。
 */
export class SandboxUnavailableError extends Error {
  /** 与 DSH 对齐的稳定错误码。 */
  readonly code = 'SANDBOX_UNAVAILABLE'
  /** 无法强制执行的访问级别。 */
  readonly access: SandboxAccess

  /**
   * @param access - 请求但无法执行的访问级别。
   * @param detail - 缺什么 runner/能力，以及可选的处理建议。
   */
  constructor(access: SandboxAccess, detail: string) {
    super(`sandbox access "${access}" is requested but no sandbox backend is usable on this host; refusing to run the command unconfined. ${detail}`)
    this.name = 'SandboxUnavailableError'
    this.access = access
  }
}

/**
 * sandbox provider 的接口。
 *
 * 一个 context 只有一个 provider；访问级别随调用传入，部署默认值由 provider 的
 * 选项决定。
 */
export abstract class SandboxService extends Service {
  /**
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'sandbox')
  }

  /**
   * 准备一条命令。
   * @param request - 命令、目录与可选访问级别。
   * @returns 放行后的命令、目录、访问级别与强制执行强度。
   */
  abstract prepare(request: SandboxRequest): Promise<SandboxPrepared>
}

declare module 'cordis' {
  interface Context {
    /** 由具体 provider 提供的沙箱服务。 */
    sandbox: SandboxService
  }
}
