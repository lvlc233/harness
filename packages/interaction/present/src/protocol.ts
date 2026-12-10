/**
 * present 的协议：模型在回复正文里写的一段 `<present>…</present>`。
 *
 * 这里只有协议本身——标记、流式拆分与 JSON 形状校验。它不认识任何具体状态，
 * 也不碰 record：状态是否存在、形态可不可用、事件怎么写，都在 `index.ts` 的
 * present 服务里。模型可以一次写多段，每段是一次 present。
 *
 * 拆分必须能用于流式输出：正文逐块到达，标记可能被拆在两块之间。`push()` 会
 * 把可能是标记开头的尾巴留在缓冲里，返回现在可以显示的部分；`flush()` 在流
 * 结束时交出剩余正文，并把没有闭合的块报成失败。
 *
 * @module @new-harness/present/protocol
 */

/** present 块的开始标记。 */
export const PRESENT_OPEN = '<present>'

/** present 块的结束标记。 */
export const PRESENT_CLOSE = '</present>'

/** 投影在屏幕上占空间的方式：内联、聚焦、环境。 */
export type PresentForm = 'inline' | 'focused' | 'ambient'

/** 一次 present 里的一块状态。 */
export interface PresentBlockInput {
  /** 状态 id；必须出现在目录里。 */
  readonly state: string
  /** 交给渲染方的参数；形状由状态自己解释。 */
  readonly params: Readonly<Record<string, unknown>>
}

/** 一段解析成功、但还没经过服务校验的 present。 */
export interface PresentInput {
  /** 谁触发的：用户说要看，还是 agent 自己判断值得看。 */
  readonly by: 'user' | 'agent'
  /** 一句给用户看的理由。 */
  readonly reason: string
  /** 形态。 */
  readonly form: PresentForm
  /** 一组状态；一次可以带多块。 */
  readonly blocks: readonly PresentBlockInput[]
}

/**
 * 从 `buffer` 末尾找出最长的、同时是 `marker` 前缀的后缀长度。
 *
 * 流式拆分要在看不懂的位置停下：如果尾巴是标记的开头，它可能只是还没到齐，
 * 必须留在缓冲里等下一块。
 * @param buffer - 当前缓冲。
 * @param marker - 目标标记。
 * @returns 需要保留的字符数；不是任何前缀时是 0。
 */
function partialMarkerTail(buffer: string, marker: string): number {
  const max = Math.min(buffer.length, marker.length - 1)
  for (let size = max; size > 0; size -= 1) {
    if (buffer.endsWith(marker.slice(0, size))) return size
  }
  return 0
}

/** 拆一块 present 的结果：解析出的对象，或失败原因。 */
export type PresentPayload =
  | { readonly ok: true; readonly present: PresentInput }
  | { readonly ok: false; readonly error: string }

/**
 * 校验一段 present JSON 的形状。
 *
 * 只校验协议字段：`form` 是三种形态之一、`by` 是 user/agent、`reason` 非空、
 * `blocks` 非空且每块有非空 `state` 与对象 `params`。状态是否存在、形态是否
 * 属于那个状态，是目录的事，由服务判。多出来的字段不解释、也不接受。
 * @param raw - `<present>` 与 `</present>` 之间的原文。
 * @returns 解析后的 present，或失败原因。
 */
export function parsePresentPayload(raw: string): PresentPayload {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { ok: false, error: `present 不是合法 JSON：${error instanceof Error ? error.message : String(error)}` }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'present 必须是 JSON 对象' }
  }
  const value = parsed as Record<string, unknown>
  if (value.form !== 'inline' && value.form !== 'focused' && value.form !== 'ambient') {
    return { ok: false, error: `present 的形态必须是 inline、focused 或 ambient，收到 ${JSON.stringify(value.form)}` }
  }
  if (value.by !== 'user' && value.by !== 'agent') {
    return { ok: false, error: `present 的 by 必须是 user 或 agent，收到 ${JSON.stringify(value.by)}` }
  }
  if (typeof value.reason !== 'string' || value.reason.trim() === '') {
    return { ok: false, error: 'present 缺少一句理由（reason 必须是非空字符串）' }
  }
  if (!Array.isArray(value.blocks) || value.blocks.length === 0) {
    return { ok: false, error: 'present 没有带任何状态（blocks 必须是至少一块的数组）' }
  }
  const blocks: PresentBlockInput[] = []
  for (const entry of value.blocks) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: 'present 的每一块必须是 { state, params } 对象' }
    }
    const block = entry as Record<string, unknown>
    if (typeof block.state !== 'string' || block.state === '') {
      return { ok: false, error: 'present 的每一块都要有非空的 state' }
    }
    if (block.params === undefined) {
      return { ok: false, error: `present 的「${block.state}」缺少 params（没有参数就写 {}）` }
    }
    if (block.params === null || typeof block.params !== 'object' || Array.isArray(block.params)) {
      return { ok: false, error: `present 的「${block.state}」params 必须是对象` }
    }
    blocks.push({
      state: block.state,
      params: block.params as Record<string, unknown>,
    })
  }
  return {
    ok: true,
    present: {
      by: value.by,
      reason: value.reason.trim(),
      form: value.form,
      blocks,
    },
  }
}

/**
 * 流式拆分 assistant 正文里的 present 块。
 *
 * 用法：每收到一段正文就 `push()`，把返回值原样交给可见文本；流结束时调
 * `flush()`，再取 `take()` 里的每段原文做校验与记录。块内的内容不回流到可见
 * 文本，因此屏幕上不会出现协议本身；块外的文字一个字符也不丢。
 */
export class PresentSplitter {
  /** 还没决定去留的尾巴。 */
  private buffer = ''

  /** 当前块内的原文；`null` 表示不在块里。 */
  private inside: string | null = null

  /** 已闭合块的原文，按到达顺序。 */
  private readonly closed: string[] = []

  /** 流结束时仍未闭合的块：它们是协议失败，不是可见文本。 */
  private readonly broken: string[] = []

  /**
   * 吃进一段正文，返回现在可以显示的文本。
   * @param text - 模型流的一段正文。
   * @returns 去掉 present 块后可以显示的文本；没有可显示内容时是空串。
   */
  push(text: string): string {
    this.buffer += text
    let visible = ''
    for (;;) {
      if (this.inside === null) {
        const open = this.buffer.indexOf(PRESENT_OPEN)
        if (open < 0) {
          const hold = partialMarkerTail(this.buffer, PRESENT_OPEN)
          visible += this.buffer.slice(0, this.buffer.length - hold)
          this.buffer = this.buffer.slice(this.buffer.length - hold)
          return visible
        }
        visible += this.buffer.slice(0, open)
        this.buffer = this.buffer.slice(open + PRESENT_OPEN.length)
        this.inside = ''
        continue
      }
      // 块内再接一块：闭合标记可能被拆在两次到达之间，所以要在整段块内找。
      this.inside += this.buffer
      this.buffer = ''
      const close = this.inside.indexOf(PRESENT_CLOSE)
      if (close < 0) return visible
      this.closed.push(this.inside.slice(0, close))
      this.buffer = this.inside.slice(close + PRESENT_CLOSE.length)
      this.inside = null
    }
  }

  /**
   * 结束流：交出残留的可见文本，把没有闭合的块记成协议失败。
   * @returns 还需要显示的尾部文本。
   */
  flush(): string {
    if (this.inside !== null) {
      this.broken.push(this.inside)
      this.inside = null
      this.buffer = ''
      return ''
    }
    const rest = this.buffer
    this.buffer = ''
    return rest
  }

  /**
   * 取走已闭合的块原文与没闭合的块原文。
   * @returns 每段原文；没闭合的块带一个固定的失败前缀。
   */
  take(): readonly PresentPayload[] {
    const payloads: PresentPayload[] = []
    for (const raw of this.closed.splice(0)) payloads.push(parsePresentPayload(raw))
    for (const raw of this.broken.splice(0)) {
      payloads.push({
        ok: false,
        error: `present 块没有闭合（收到 ${raw.length} 个字符）`,
      })
    }
    return payloads
  }
}
