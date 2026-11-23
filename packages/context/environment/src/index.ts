/**
 * 环境上下文：每次组装时把当前时间、时区、工作目录与平台追加到 system。
 *
 * 用 assembly hook 而不是静态 section，因为时间每轮都在变；hook 不读
 * record、不调模型，只根据注入的 `now()` 与选项生成一段文本。
 *
 * @module @new-harness/environment-context
 */

import type { Context } from 'cordis'
import type { Assembly } from '@new-harness/context'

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
 * 生成环境文本。
 * @param options - 目录、时间与时区。
 * @returns 多行文本。
 */
export function environmentText(options: EnvironmentContextOptions): string {
  const now = (options.now ?? (() => new Date()))()
  const timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const platform = options.platform ?? process.platform
  const formatted = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    dateStyle: 'medium',
    timeStyle: 'long',
  }).format(now)
  return [
    `Current time: ${formatted}`,
    `Time zone: ${timeZone}`,
    `Working directory: ${options.cwd}`,
    `Platform: ${platform}`,
  ].join('\n')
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
    apply(assembly: Assembly): Assembly {
      const text = environmentText(options)
      return {
        ...assembly,
        system: assembly.system.length === 0 ? text : `${assembly.system}\n\n${text}`,
        sections: Object.freeze([
          ...assembly.sections,
          Object.freeze({ name: 'environment', order: 50, text }),
        ]),
      }
    },
  })
}
