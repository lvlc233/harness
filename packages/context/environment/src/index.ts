/**
 * 环境上下文：时区、工作目录与平台进入 system，当前时间随本次请求注入。
 *
 * @module @new-harness/environment-context
 */

import type { Context } from 'cordis'
import type { AssemblyDraft } from '@new-harness/context'

/** `mountEnvironmentContext()` 的选项。 */
export interface EnvironmentContextOptions {
  /** 工作目录，显示为绝对路径。 */
  readonly cwd: string
  /** 当前时间来源；测试可注入固定值。 */
  readonly now?: () => Date
  /** IANA 时区；缺省取运行环境。 */
  readonly timeZone?: string
  /** 平台标签；缺省取 `process.platform`。 */
  readonly platform?: string
}

/**
 * 按同一个时区生成环境说明与当前时间。
 * @param options - 目录、时间与时区。
 * @returns 稳定的系统段和本次请求的时间行。
 */
export function environmentText(options: EnvironmentContextOptions): { system: string; currentTime: string } {
  const now = (options.now ?? (() => new Date()))()
  const timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const platform = options.platform ?? process.platform
  const formatted = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    dateStyle: 'medium',
    timeStyle: 'long',
  }).format(now)
  return {
    system: [
      `Time zone: ${timeZone}`,
      `Working directory: ${options.cwd}`,
      `Platform: ${platform}`,
    ].join('\n'),
    currentTime: `Current time: ${formatted}`,
  }
}

/**
 * 挂载环境上下文 hook。
 * @param ctx - 拥有 context 服务的 context。
 * @param options - 目录、时间与时区。
 * @returns 移除 hook 的 disposer。
 */
export function mountEnvironmentContext(ctx: Context, options: EnvironmentContextOptions): () => void {
  return ctx.context.registerHook({
    name: 'environment',
    order: 50,
    apply(assembly: AssemblyDraft): AssemblyDraft {
      const { system: text, currentTime } = environmentText(options)
      return {
        ...assembly,
        system: assembly.system.length === 0 ? text : `${assembly.system}\n\n${text}`,
        dynamic: [...assembly.dynamic, currentTime],
        sections: Object.freeze([
          ...assembly.sections,
          Object.freeze({ name: 'environment', order: 50, text }),
        ]),
      }
    },
  })
}
