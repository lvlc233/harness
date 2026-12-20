/**
 * action 服务（`ctx.action`）：把「模型发起一次能力动作」变成轮内的一条可执行通道。
 *
 * 模型在正文里写 `<action>{"action":"<id>","args":{…}}</action>`；loop 把块从可见
 * 正文里剥掉，把解析结果交给本服务。服务只做四件事：动作存在、属于模型可发起、
 * 不需要用户确认、参数满足 input schema；都通过后交给宿主侧的执行器（capability
 * runtime）。每次执行无论成功失败都写一条 session 记录事件，对话里因此有一条
 * 可见的执行结果。
 *
 * 目录由宿主现读：每次组装系统提示词都重新问一遍执行器「现在哪些动作由模型
 * 发起」，不缓存。执行器是宿主的能力清单（manifest），本包不碰能力的加载与执行。
 *
 * @module @new-harness/action
 */

import type { Context } from 'cordis'
import { Service } from 'cordis'
import type { AssemblyDraft } from '@new-harness/context'
import type { Record as RecordLog } from '@new-harness/record'
import { ActionSplitter, parseActionPayload, type ActionPayload } from './protocol.ts'

export * from './protocol.ts'

/** 动作输入 schema 的最小形状：与 capability manifest 的 `action.input` 同形。 */
export interface ActionInputSchema {
  readonly type: 'object'
  readonly properties: Record<string, unknown>
  readonly required?: readonly string[]
  readonly additionalProperties?: false
}

/**
 * 一个可供模型发起的动作。
 *
 * 这是 capability manifest 动作声明的只读投影：`authority` 与 `confirmation`
 * 决定它能不能被模型发起、要不要用户确认；`input` 与 `examples` 进目录。
 */
export interface ActionDescriptor {
  /** 动作 id，例如 `harness.notes.search`。 */
  readonly id: string
  /** 人读的标题。 */
  readonly title: string
  /** 动作做什么。 */
  readonly description: string
  /** 输入 schema；服务按它校验参数。 */
  readonly input: ActionInputSchema
  /** 示例说法，进目录帮模型判断该不该用这个动作。 */
  readonly examples: readonly string[]
  /** 谁能发起：`user` / `model`。 */
  readonly authority: readonly string[]
  /** 执行前要不要用户确认。 */
  readonly confirmation: 'none' | 'required' | 'typed'
  /** 确认时给用户看的一句话。 */
  readonly confirmationMessage?: string
}

/** 一次成功执行的结果；由宿主执行器给出。 */
export interface ActionExecution {
  /** 动作回执正文，例如「找到 2 条笔记」。 */
  readonly receipt?: string
  /** 动作结果；形状由动作自己解释。 */
  readonly result?: unknown
  /** 写出的状态版本；没有写状态时省略。 */
  readonly stateVersion?: number
}

/** 宿主侧的动作事实与执行入口。 */
export interface ActionHost {
  /**
   * 当前全部动作声明（含不能由模型发起的）；服务据此判「不存在 / 未授权 /
   * 需要确认 / 参数不对」。目录只把可发起的动作给模型看。
   * @returns 动作声明，按能力清单顺序。
   */
  actions(): readonly ActionDescriptor[]
  /**
   * 校验动作参数；实现与 capability runtime 的 `invoke()` 共用同一份规则。
   * @param input - 动作的输入 schema。
   * @param args - 模型给出的参数。
   * @returns 失败原因；参数满足 schema 时为 undefined。
   */
  validateArgs(input: ActionInputSchema, args: Record<string, unknown>): string | undefined
  /**
   * 执行一次已通过服务校验的动作；走 capability runtime，不在这里解释能力。
   * @param recordId - 动作所属会话的 record id。
   * @param actionId - 动作 id。
   * @param args - 已校验的参数。
   * @returns 执行结果；失败时抛出，由服务写成可见的失败记录。
   */
  execute(recordId: string, actionId: string, args: Record<string, unknown>): Promise<ActionExecution>
}

/** 目录里的一条：只含模型判断该不该发起所需的事实。 */
export interface ActionCatalogEntry {
  /** 动作 id。 */
  readonly id: string
  /** 人读的标题。 */
  readonly title: string
  /** 动作做什么。 */
  readonly description: string
  /** 输入 schema。 */
  readonly input: ActionInputSchema
  /** 示例说法。 */
  readonly examples: readonly string[]
}

declare module '@new-harness/record/types' {
  interface RecordEventMap {
    /**
     * 一次成功的动作执行：动作 id、标题、参数与回执/结果。
     *
     * 它只进日志与对话留痕，不投影进模型可见历史；replay 与 resume 用它恢复
     * 对话里出现过哪次执行。
     */
    'action/result': {
      readonly action: string
      readonly title: string
      readonly args: Readonly<Record<string, unknown>>
      readonly receipt?: string
      readonly result?: unknown
      readonly stateVersion?: number
    }
    /**
     * 一次动作即将执行：它在执行器被调用**之前**提交。
     *
     * 外部副作用不可回滚，所以触发它的那条事件必须先成立。恢复时看到
     * `action/started` 却没有 `action/result` 也没有 `action/failed`，就知道这次
     * 执行的结果未知——与工具的 `TOOL_OUTCOME_UNKNOWN` 同一个问题。
     */
    'action/started': {
      readonly action: string
      readonly title: string
      readonly args: Readonly<Record<string, unknown>>
    }
    /**
     * 一次没执行的动作：协议不合法、动作不存在、不能由模型发起、需要用户确认、
     * 参数不对，或执行器失败。失败是系统的一等事实，同样进日志与对话。
     */
    'action/failed': {
      readonly action?: string
      readonly title?: string
      readonly args?: Readonly<Record<string, unknown>>
      readonly error: string
    }
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `ActionService` 提供的模型动作执行通道。 */
    action: ActionService
  }
}

/** action 服务的选项。 */
export interface ActionServiceOptions {
  /** 宿主侧的动作目录与执行器。 */
  readonly host: ActionHost
}

/**
 * 把动作目录渲染成给模型看的一段文本。
 *
 * 一行一个动作：id、标题、说明、input schema、示例。后面是块的写法与边界：
 * 不存在、需要确认、参数不对都当场失败，重试与换动作由模型自己决定，程序不替
 * 它挑。
 * @param entries - 现读出来的目录。
 * @returns system 里的一段文本。
 */
export function actionCatalogText(entries: readonly ActionCatalogEntry[]): string {
  const lines = [
    '## 能力动作（action）',
    '这些动作可以由你在这一轮里发起；目录是现读的，只列出模型可发起的动作：',
  ]
  if (entries.length === 0) {
    lines.push('（当前没有你可以发起的动作；不要写 <action> 块。）')
    return lines.join('\n')
  }
  for (const entry of entries) {
    lines.push(
      `- ${entry.id}「${entry.title}」：${entry.description}；参数 ${JSON.stringify(entry.input)}；示例：${entry.examples.join(' / ')}`,
    )
  }
  lines.push(
    '要执行一个动作，在回复里写一段 <action>…</action>，里面是一行 JSON：',
    '{"action":"<id>","args":{…}}',
    '- 没有参数就写 {}；参数必须满足上面那个动作的 input schema。',
    '- 一次可以写多段，按出现顺序执行。',
    '- 它不是工具调用，不需要工具面：没有工具的模式（chat）也能用。',
    '- 成功与失败都会在对话里留一条可见的执行记录。失败不会重试、不会自动换动作，也不会回头问你。',
    '- 执行结果只在宿主的执行记录里；你的正文不要复述、不要猜测结果，也不要把没执行的说成做完了。',
    '- 需要用户确认的动作不会由你执行：你会看到一条「这个动作需要你在扩展里确认」的失败记录。',
    '- 目录里没有的动作直接失败；不要编造动作 id 或参数。',
  )
  return lines.join('\n')
}

/**
 * 模型动作执行服务。
 *
 * 目录由执行器现读（每次组装都重问），一次动作的结果是两类事件之一：
 * `action/result` 或 `action/failed`。两类都写进 record，都能 replay。
 */
export class ActionService extends Service {
  static inject = ['context', 'records']

  private readonly host: ActionHost

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param options - 宿主侧的动作目录与执行器。
   */
  constructor(ctx: Context, options: ActionServiceOptions) {
    super(ctx, 'action')
    this.host = options.host
  }

  /**
   * 现读一次目录：只列 `authority` 含 `model` 的动作，不缓存。
   * @returns 按 manifest 顺序的目录。
   */
  catalog(): readonly ActionCatalogEntry[] {
    return this.host.actions()
      .filter((action) => action.authority.includes('model'))
      .map((action) => Object.freeze({
        id: action.id,
        title: action.title,
        description: action.description,
        input: action.input,
        examples: action.examples,
      }))
  }

  /**
   * 结算一段解析好的动作：校验通过就执行，并把结果写成一条记录事件。
   *
   * 校验失败、需要确认、执行失败都写 `action/failed`，不抛给 loop：一次动作失败
   * 是这一轮里的一个事实，不是这一轮本身失败。写事件失败（持久化）照常上抛。
   * @param record - 当前会话的 record。
   * @param payload - 从模型正文里拆出来的一段 action。
   */
  async accept(record: RecordLog, payload: ActionPayload): Promise<void> {
    if (!payload.ok) {
      await record.append('action/failed', { error: payload.error })
      return
    }
    const { action: actionId, args } = payload.action
    const action = this.host.actions().find((entry) => entry.id === actionId)
    if (action === undefined) {
      await record.append('action/failed', {
        action: actionId,
        args,
        error: `没有「${actionId}」这个动作；现在能发起的是 ${this.catalog().map((entry) => entry.id).join('、')}`,
      })
      return
    }
    if (!action.authority.includes('model')) {
      await record.append('action/failed', {
        action: actionId,
        title: action.title,
        args,
        error: `「${action.title}」不能由 agent 发起；它只接受用户操作`,
      })
      return
    }
    if (action.confirmation !== 'none') {
      await record.append('action/failed', {
        action: actionId,
        title: action.title,
        args,
        error: `这个动作需要你在扩展里确认：「${action.title}」${action.confirmationMessage === undefined ? '' : `——${action.confirmationMessage}`} agent 不能替你确认。`,
      })
      return
    }
    const invalid = this.host.validateArgs(action.input, args)
    if (invalid !== undefined) {
      await record.append('action/failed', {
        action: actionId,
        title: action.title,
        args,
        error: `「${action.title}」的参数不对：${invalid}`,
      })
      return
    }
    // 执行之前先提交：动作一旦执行就不可回滚，日志必须先承认它开始过。这条提交
    // 失败时动作不执行，直接上抛——不能把它当成执行失败写进 action/failed。
    await record.append('action/started', { action: actionId, title: action.title, args })
    let execution: ActionExecution
    try {
      execution = await this.host.execute(record.id, actionId, args)
    } catch (error) {
      await record.append('action/failed', {
        action: actionId,
        title: action.title,
        args,
        error: error instanceof Error ? error.message : String(error),
      })
      return
    }
    await record.append('action/result', {
      action: actionId,
      title: action.title,
      args,
      ...(execution.receipt === undefined ? {} : { receipt: execution.receipt }),
      ...(execution.result === undefined ? {} : { result: execution.result }),
      ...(execution.stateVersion === undefined ? {} : { stateVersion: execution.stateVersion }),
    })
  }

  /**
   * 把目录与协议挂进系统提示词；每个模式都挂，单次推理的 chat 也在内。
   * @returns 移除 hook 的 disposer。
   */
  mountContext(): () => void {
    return this.ctx.context.registerHook({
      name: 'action',
      order: 61,
      apply: (assembly: AssemblyDraft): AssemblyDraft => {
        const text = actionCatalogText(this.catalog())
        return {
          ...assembly,
          system: assembly.system.length === 0 ? text : `${assembly.system}\n\n${text}`,
          sections: Object.freeze([
            ...assembly.sections,
            Object.freeze({ name: 'action', order: 61, text }),
          ]),
        }
      },
    })
  }
}

/**
 * 挂载模型动作通道并把目录接进系统提示词。
 *
 * 它不注册工具：动作不是工具调用，`single` 组织（chat）没有工具面也能用。
 * @param ctx - 拥有 context 与 records 的 context。
 * @param options - 宿主侧的动作目录与执行器。
 * @returns 移除通道的 disposer。
 */
export function mountAction(ctx: Context, options: ActionServiceOptions): () => void {
  const service = new ActionService(ctx, options)
  return service.mountContext()
}

export { ActionSplitter, parseActionPayload }
