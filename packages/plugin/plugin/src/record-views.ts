/**
 * 插件可注册的只读 record 视图。
 *
 * 宿主只认识「名字 → 纯函数」这一层；具体看什么由插件决定。视图从传入的
 * record 事件算出结果，不写 record、不持有存储。调用方拿到的是视图返回值，
 * 不是一个会自行运行的能力。
 *
 * @module @new-harness/plugin
 */
import { Service } from 'cordis'
import type { Context } from 'cordis'

/** 一次视图请求：会话 id 与 URL 查询里除 sessionId 外的字符串参数。 */
export interface RecordViewRequest {
  readonly sessionId: string
  readonly args: Readonly<Record<string, string>>
}

/** 只读视图处理函数：拿到事件切片与请求，返回可 JSON 序列化的结果。 */
export type RecordViewHandler = (
  events: readonly unknown[],
  request: RecordViewRequest,
) => unknown | Promise<unknown>

/** 插件可注册的只读 record 视图服务：按名字登记视图函数，由宿主路由转发调用。 */
export class RecordViews extends Service {
  private readonly handlers = new Map<string, RecordViewHandler>()

  constructor(ctx: Context) {
    super(ctx, 'recordViews')
  }

  /**
   * 注册一个视图名。名字重复时直接失败；插件在 `ctx.effect` 里调用并把返回的
   * 清理函数交回去，卸载/重载作用域时自然撤回。
   * @param name - 视图名（URL 里使用，不能为空）。
   * @param handler - 只读处理函数。
   * @returns 清理函数。
   */
  register(name: string, handler: RecordViewHandler): () => void {
    if (name.trim() === '') throw new Error('record view name must be a non-empty string')
    if (this.handlers.has(name)) throw new Error(`record view "${name}" is already registered`)
    this.handlers.set(name, handler)
    return () => {
      if (this.handlers.get(name) === handler) this.handlers.delete(name)
    }
  }

  /**
   * 判断视图是否已注册。
   * @param name - 视图名。
   * @returns 已注册时为 true。
   */
  has(name: string): boolean {
    return this.handlers.has(name)
  }

  /**
   * 列出已注册的视图名，升序。
   * @returns 视图名数组。
   */
  list(): string[] {
    return [...this.handlers.keys()].sort()
  }

  /**
   * 运行一个已注册的视图。名字未知时抛出错误，由调用方决定怎样映射成 404/500。
   * @param name - 视图名。
   * @param events - record 事件切片。
   * @param request - 会话 id 与参数。
   * @returns 视图结果。
   */
  async run(name: string, events: readonly unknown[], request: RecordViewRequest): Promise<unknown> {
    const handler = this.handlers.get(name)
    if (handler === undefined) throw new Error(`record view "${name}" is not registered`)
    return await handler(events, request)
  }
}

declare module 'cordis' {
  interface Context {
    /** 插件可注册的只读 record 视图服务。 */
    recordViews: RecordViews
  }
}
