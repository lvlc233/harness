/**
 * present 服务（`ctx.present`）：把「状态上屏」变成一条可执行的通道。
 *
 * 一条 present 只带三样东西：一组状态（id + 参数）、一种形态、一句理由。程序
 * 只做三件事：现读目录、按目录校验、把结果写成 session 事件。它不决定该看
 * 什么，也不替模型挑状态——该看什么由模型在目录里判断。
 *
 * 每次组装现读一次目录。状态声明与协议进入 system，owner 现算的内容标记和
 * 详情随本次请求注入。
 *
 * @module @new-harness/present
 */

import type { Context } from 'cordis'
import { Service } from 'cordis'
import { brandString } from '@new-harness/brand'
import type { AssemblyDraft } from '@new-harness/context'
import type { Record as RecordLog, RecordId } from '@new-harness/record'
import {
  parsePresentPayload,
  PresentSplitter,
  type PresentForm,
  type PresentPayload,
} from './protocol.ts'

export * from './protocol.ts'

/** 状态活多久：`task` 结束就走，`session` 会话在就在。 */
export type PresentLifetime = 'task' | 'session'

/**
 * 状态 owner 现算的可用性。
 *
 * `hasContent` 只是给模型看的判断依据，不是上屏的门：没有内容的状态照样可以
 * present（打开后是空态或读不到的真实原因）。
 */
export interface PresentInspection {
  /** 此刻有没有内容。 */
  readonly hasContent: boolean
  /** 一行补充，例如「3 个在运行」；模型据此判断值不值得带上来。 */
  readonly detail?: string
}

/**
 * 一次 present 执行时 owner 能看到的会话事实。
 *
 * 目录是现读的，所以 owner 每次拿到的是这一刻的 record 与会话根，不缓存。
 */
export interface PresentOwnerContext {
  /** 会话 id；record id 与会话 id 相同。 */
  readonly sessionId: string
  /** 当前会话的 record；恢复出来的会话也在这里。 */
  readonly record: RecordLog | undefined
  /** 工作目录绝对路径。 */
  readonly cwd: string
}

/**
 * 一个状态 owner：声明 id、标题、可用形态、寿命，并现算「有没有内容」与
 * 环境形态那一行。
 *
 * owner 只回答自己那件事；它不碰别的状态，也不认识界面。
 */
export interface PresentOwner {
  /** 状态 id，同时也是壳里那张表面的 id。 */
  readonly state: string
  /** 人读的标题。 */
  readonly title: string
  /**
   * 这个状态能用哪种块形态。
   *
   * 只列 `inline` 与 `focused`：环境形态不在这里声明，见 {@link PresentOwner.ambient}。
   * 两处都写一遍就是同一个事实两个来源，改一处忘了另一处，界面就把一个既没有
   * 渲染也点不开的状态摆到边上。
   */
  readonly forms: readonly ('inline' | 'focused')[]
  /** 状态寿命。 */
  readonly lifetime: PresentLifetime
  /** 参数提示，进目录文本；没有参数时不写。 */
  readonly paramsHint?: string
  /**
   * 现读可用性。
   * @param context - 当前会话事实。
   * @returns 有没有内容与一行补充。
   */
  inspect(context: PresentOwnerContext): PresentInspection
  /**
   * 环境形态那一行；写了它就等于这个状态支持 ambient，没写就是不支持。
   * @param context - 当前会话事实。
   * @returns 一行文本。
   */
  readonly ambient?: (context: PresentOwnerContext) => string
}

/**
 * 一个状态真正能用的形态：块形态由 owner 声明，环境形态由那一行渲染器的有无
 * 决定。派生而不是另存一份——注册时就多一个字段，改能力时忘改一处就会漂。
 * @param owner - 状态 owner。
 * @returns 形态清单。
 */
function formsOf(owner: PresentOwner): readonly PresentForm[] {
  return owner.ambient === undefined ? owner.forms : [...owner.forms, 'ambient']
}

/**
 * 取环境形态那一行。
 *
 * 走到这里说明 `formsOf` 已经确认这个状态有它；没有就是 owner 自己写错了
 * （声明了能力却没人渲染），直接抛，不拿空串顶替一行文本。
 * @param owner - 状态 owner。
 * @param context - 当前会话事实。
 * @returns 那一行文本。
 */
function ambientTextOf(owner: PresentOwner, context: PresentOwnerContext): string {
  if (owner.ambient === undefined) {
    throw new Error(`present state "${owner.state}" is ambient-capable but renders no ambient line`)
  }
  return owner.ambient(context)
}

/** 目录里的一条：owner 现读出来的只读快照。 */
export interface PresentCatalogEntry {
  /** 状态 id。 */
  readonly state: string
  /** 人读的标题。 */
  readonly title: string
  /** 支持的形态。 */
  readonly forms: readonly PresentForm[]
  /** 寿命。 */
  readonly lifetime: PresentLifetime
  /** 此刻有没有内容。 */
  readonly hasContent: boolean
  /** 一行补充。 */
  readonly detail?: string
  /** 参数提示。 */
  readonly paramsHint?: string
}

/** 事件里的一块状态：owner 已解析，壳据此渲染。 */
export interface PresentRecordBlock {
  /** 状态 id。 */
  readonly state: string
  /** 渲染参数。 */
  readonly params: Readonly<Record<string, unknown>>
  /** 状态寿命；壳据此决定什么时候收。 */
  readonly lifetime: PresentLifetime
  /**
   * 呈现这一刻状态有没有内容。
   *
   * 壳只用它决定「状态结束就收」要不要观察这个块：呈现的是空态就一直留着，
   * 直到用户关掉或被后来的 present 替换；呈现的是有内容的东西才跟随它的结束。
   */
  readonly hadContent: boolean
  /** 环境形态那一行文本；只有 ambient 形态带它。 */
  readonly text?: string
}

declare module '@new-harness/record/types' {
  interface RecordEventMap {
    /**
     * 一次被接受的 present：谁触发的、什么形态、带了哪些状态、一句理由。
     *
     * 它只进日志，不投影进模型可见历史；replay 与 resume 用它恢复屏幕上出现过
     * 什么。块里的 `text` 是环境形态解析好的一行，其余形态没有。
     */
    'present/action': {
      readonly by: 'user' | 'agent'
      readonly reason: string
      readonly form: PresentForm
      readonly blocks: readonly PresentRecordBlock[]
    }
    /**
     * 一次被拒绝的 present：状态不存在、形态不可用、协议本身不合法。
     *
     * 失败是系统的一等事实：它同样写进日志与对话，不静默丢弃，也不降级成
     * 「再问模型一次」。
     */
    'present/failed': {
      readonly error: string
    }
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `PresentService` 提供的状态上屏通道。 */
    present: PresentService
  }
}

/** present 服务的选项。 */
export interface PresentServiceOptions {
  /** 工作目录绝对值；owner 现读文件类状态时用。 */
  readonly cwd: string
  /** 状态 owner；缺省用内置的四个（用量、任务与作业、文件、子代理）。 */
  readonly owners?: readonly PresentOwner[]
}

/**
 * 用量 owner：本会话已经发生过的模型调用。
 *
 * attempt 是真实 provider 调用的记录，成功、失败、取消都算；没有 attempt 就
 * 是还没有内容。
 * @returns 状态 owner。
 */
function usageOwner(): PresentOwner {
  const attemptsOf = (context: PresentOwnerContext): number =>
    context.record?.events().filter((event) => event.type === 'assistant/attempt').length ?? 0
  return {
    state: 'usage',
    title: '用量',
    forms: Object.freeze(['inline', 'focused'] as const),
    lifetime: 'session',
    inspect: (context) => {
      const attempts = attemptsOf(context)
      return attempts === 0
        ? { hasContent: false }
        : { hasContent: true, detail: `${attempts} 次模型调用` }
    },
  }
}

/**
 * 任务 owner：本会话的持久任务与后台作业。
 *
 * 两个服务都可能没挂（profile 删掉了行），这时这一项没有内容，而不是从目录
 * 里消失：能不能看取决于有没有状态，不取决于当前装配。
 * @param ctx - 挂着 present 的 context。
 * @returns 状态 owner。
 */
function tasksOwner(ctx: Context): PresentOwner {
  const tasksOf = (context: PresentOwnerContext): number =>
    ctx.get('tasks')?.listLoaded(context.sessionId).length ?? 0
  const jobsOf = (context: PresentOwnerContext): number =>
    ctx.get('jobs')?.list(context.sessionId).length ?? 0
  return {
    state: 'tasks',
    title: '任务与作业',
    forms: Object.freeze(['inline', 'focused'] as const),
    lifetime: 'task',
    inspect: (context) => {
      const jobs = jobsOf(context)
      const tasks = tasksOf(context)
      const total = jobs + tasks
      return total === 0
        ? { hasContent: false }
        : { hasContent: true, detail: `${total} 项（作业 ${jobs} / 任务 ${tasks}）` }
    },
  }
}

/**
 * 文件 owner：本会话读过或写过的文件，来自文件观察策略。
 *
 * 它是进程内的真实状态，不读盘；会话没碰过任何文件时没有内容。
 * @param ctx - 挂着 present 的 context。
 * @returns 状态 owner。
 */
function filesOwner(ctx: Context): PresentOwner {
  const observedOf = (): readonly string[] =>
    ctx.get('fsObservation')?.observed() ?? []
  return {
    state: 'files',
    title: '文件',
    forms: Object.freeze(['inline', 'focused'] as const),
    lifetime: 'session',
    paramsHint: '{ "path"?: "相对工作目录的路径" }',
    inspect: () => {
      const paths = observedOf()
      return paths.length === 0
        ? { hasContent: false }
        : { hasContent: true, detail: `${paths.length} 个文件` }
    },
  }
}

/**
 * 子代理 owner：本会话正在跑的子代理 activation。
 * @param ctx - 挂着 present 的 context。
 * @returns 状态 owner。
 */
function subagentsOwner(ctx: Context): PresentOwner {
  const runningOf = (): readonly string[] =>
    ctx.get('subagents')?.list().map((activation) => String(activation.id)) ?? []
  return {
    state: 'subagents',
    title: '子代理',
    forms: Object.freeze(['inline', 'focused'] as const),
    lifetime: 'task',
    inspect: () => {
      const running = runningOf()
      return running.length === 0
        ? { hasContent: false }
        : { hasContent: true, detail: `${running.length} 个在运行` }
    },
    ambient: () => {
      const running = runningOf()
      return running.length === 0 ? '子代理：没有在运行' : `子代理：${running.length} 个在运行`
    },
  }
}

/**
 * 内置的四个状态 owner：会话用量、任务与作业、文件、子代理。
 * @param ctx - 挂着 present 的 context。
 * @returns 状态 owner，按目录展示顺序。
 */
function builtinOwners(ctx: Context): readonly PresentOwner[] {
  return Object.freeze([usageOwner(), tasksOwner(ctx), filesOwner(ctx), subagentsOwner(ctx)])
}

/**
 * 把目录渲染成给模型看的一段文本。
 *
 * 每个状态一行：id、标题、可用形态和参数。后面是 present 的写法、
 * 「看下 X」怎么在目录里找，以及三条检查。它只说「看」在系统里怎么表达，不替
 * 模型决定这一步该呈现什么。
 * @param entries - 现读出来的目录。
 * @returns system 里的一段文本。
 */
export function presentCatalogText(entries: readonly PresentCatalogEntry[]): string {
  const lines = [
    '## 状态上屏（present）',
    '这些状态可以出现在屏幕上。每个状态当前有没有内容，见 [Harness context] 中对应的 present 行。',
  ]
  for (const entry of entries) {
    const forms = entry.forms.join(' / ')
    const params = entry.paramsHint === undefined ? '' : `；参数 ${entry.paramsHint}`
    lines.push(`- ${entry.state}「${entry.title}」：${forms}${params}`)
  }
  lines.push(
    '要把状态带上屏幕，在回复里写一段 <present>…</present>，里面是一行 JSON：',
    '{"form":"inline|focused|ambient","by":"user|agent","reason":"一句理由","blocks":[{"state":"<id>","params":{}}]}',
    '- form：形态。inline = 在对话里长出；focused = 接管整屏，对话收成一条可召回的线；ambient = 只在边上留一行。每个状态能用的形态见上表。',
    '- by：user = 用户要你看的；agent = 你自己判断这一步值得看。',
    '- reason：一句给用户看的理由。',
    '- blocks：一组状态，一次可以带多块；没有参数就写 {}。',
    '用户说「看下 X」「打开 X」时，在目录里找 X：命中就把那个状态 present 出来，不要去别的通道找数据，也不要回答「这个模式没有工具」；目录里没有 X 就直说没有。',
    '没有内容的状态照样可以 present：打开后是空态，或者它真实的读取失败原因。',
    'present 不是工具调用，不需要工具面：没有工具的模式（chat）也能用。',
    '检查只有三件事：状态存在、形态可用、壳画得出。不通过会当场失败并说明，不会回头问你。',
    '拿不准时先呈现再回答：呈现可逆、可关；把「看」当成「做」不可逆、要花时间。',
  )
  return lines.join('\n')
}

/**
 * 按状态 id 把本次读取的内容标记和详情写在同一行。
 * @param entry - 目录里的一项。
 * @returns 注入当前请求的状态行。
 */
function presentStatusText(entry: PresentCatalogEntry): string {
  const content = entry.hasContent ? '有内容' : '没有内容'
  const detail = entry.detail === undefined ? '' : `（${entry.detail}）`
  return `present ${entry.state}: ${content}${detail}`
}

/**
 * 状态上屏服务。
 *
 * 目录由 owner 现算（每次组装都重问），一次 present 的执行结果是两类事件之
 * 一：`present/action` 或 `present/failed`。两类都写进 record，都能 replay。
 */
export class PresentService extends Service {
  static inject = ['context', 'records']

  private readonly options: PresentServiceOptions
  private readonly owners: PresentOwner[]

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param options - 工作目录与可选的自定义 owner。
   */
  constructor(ctx: Context, options: PresentServiceOptions) {
    super(ctx, 'present')
    this.options = options
    this.owners = [...(options.owners ?? builtinOwners(ctx))]
    const seen = new Set<string>()
    for (const owner of this.owners) {
      if (seen.has(owner.state)) throw new Error(`present state "${owner.state}" is registered twice`)
      seen.add(owner.state)
      if (owner.forms.length === 0) throw new Error(`present state "${owner.state}" declares no form`)
    }
  }

  /**
   * 校验一个动态 owner：id 不与现有 owner 冲突，且至少声明一种形态。
   * @param owner - 要登记的状态 owner。
   */
  private assertOwner(owner: PresentOwner): void {
    if (owner.state === '') throw new Error('present owner must have a non-empty state id')
    if (this.owners.some((existing) => existing.state === owner.state)) {
      throw new Error(`present state "${owner.state}" is registered twice`)
    }
    if (owner.forms.length === 0) throw new Error(`present state "${owner.state}" declares no form`)
  }

  /**
   * 注册一个插件提供的状态 owner：目录下一次现读就能看到它，卸载时撤回。
   *
   * 状态 id 同时是壳里要画的表面 id；插件状态通常用 `plugin:<rowId>`，由同一个
   * UI 插件声明的表面来画。幂等不在这一层做：同名注册就是错误，避免两个来源
   * 争一个状态。
   * @param owner - 要登记的状态 owner。
   * @returns 撤回这次登记的 disposer。
   */
  registerOwner(owner: PresentOwner): () => void {
    this.assertOwner(owner)
    this.owners.push(owner)
    let active = true
    return () => {
      if (!active) return
      active = false
      const index = this.owners.indexOf(owner)
      if (index >= 0) this.owners.splice(index, 1)
    }
  }

  /**
   * 现读一次目录；owner 都按这一刻的状态回答，不缓存。
   * @param sessionId - 会话 id（等于 record id）。
   * @returns 按 owner 声明顺序的目录。
   */
  catalog(sessionId: string): readonly PresentCatalogEntry[] {
    const context = this.ownerContext(sessionId)
    return this.owners.map((owner) => {
      const inspection = owner.inspect(context)
      return Object.freeze({
        state: owner.state,
        title: owner.title,
        forms: formsOf(owner),
        lifetime: owner.lifetime,
        hasContent: inspection.hasContent,
        ...(inspection.detail === undefined ? {} : { detail: inspection.detail }),
        ...(owner.paramsHint === undefined ? {} : { paramsHint: owner.paramsHint }),
      })
    })
  }

  /**
   * 执行一次 present：校验并写事件。
   *
   * 校验失败不抛给调用方：它写一条 `present/failed`，让失败在对话里可见。写
   * 事件本身失败（持久化）照常上抛，因为那是这一轮该失败的事。
   * @param record - 当前会话的 record。
   * @param payload - 从模型正文里拆出来的一段 present。
   */
  async accept(record: RecordLog, payload: PresentPayload): Promise<void> {
    if (!payload.ok) {
      await record.append('present/failed', { error: payload.error })
      return
    }
    const present = payload.present
    const context = this.ownerContext(record.id)
    const blocks: PresentRecordBlock[] = []
    for (const block of present.blocks) {
      const owner = this.owners.find((candidate) => candidate.state === block.state)
      if (owner === undefined) {
        await record.append('present/failed', {
          error: `没有「${block.state}」这个状态；现在能上屏的是 ${this.owners.map((entry) => entry.state).join('、')}`,
        })
        return
      }
      const forms = formsOf(owner)
      if (!forms.includes(present.form)) {
        await record.append('present/failed', {
          error: `「${owner.title}」不支持 ${present.form} 形态；它能用的形态是 ${forms.join(' / ')}`,
        })
        return
      }
      blocks.push({
        state: owner.state,
        params: block.params,
        lifetime: owner.lifetime,
        hadContent: owner.inspect(context).hasContent,
        ...(present.form === 'ambient' ? { text: ambientTextOf(owner, context) } : {}),
      })
    }
    await record.append('present/action', {
      by: present.by,
      reason: present.reason,
      form: present.form,
      blocks,
    })
  }

  /**
   * 把目录声明与协议写进 system，把实时状态交给 context 注入当前请求。
   * @returns 移除 hook 的 disposer。
   */
  mountContext(): () => void {
    return this.ctx.context.registerHook({
      name: 'present',
      order: 60,
      apply: (assembly: AssemblyDraft, input): AssemblyDraft => {
        const entries = this.catalog(String(input.recordId))
        const text = presentCatalogText(entries)
        return {
          ...assembly,
          system: assembly.system.length === 0 ? text : `${assembly.system}\n\n${text}`,
          dynamic: [...assembly.dynamic, ...entries.map(presentStatusText)],
          sections: Object.freeze([
            ...assembly.sections,
            Object.freeze({ name: 'present', order: 60, text }),
          ]),
        }
      },
    })
  }

  /**
   * 展开 owner 看到的会话事实。
   * @param sessionId - 会话 id。
   * @returns 现读上下文。
   */
  private ownerContext(sessionId: string): PresentOwnerContext {
    return {
      sessionId,
      record: this.ctx.records.get(brandString<RecordId>(sessionId)),
      cwd: this.options.cwd,
    }
  }
}

/**
 * 挂载状态上屏通道并把目录接进系统提示词。
 *
 * 它不注册工具：present 不是工具调用，`single` 组织（chat）没有工具面也能用。
 * @param ctx - 拥有 context 与 records 的 context。
 * @param options - 工作目录与可选的自定义 owner。
 * @returns 移除通道的 disposer。
 */
export function mountPresent(ctx: Context, options: PresentServiceOptions): () => void {
  const service = new PresentService(ctx, options)
  return service.mountContext()
}

export { PresentSplitter, parsePresentPayload }



