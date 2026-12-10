/**
 * action 的协议：模型在回复正文里写的一段 `<action>…</action>`。
 *
 * 这里只有协议本身——标记、流式拆分与 JSON 形状校验。一个动作块对应一次执行；
 * 动作是否存在、能不能由模型发起、参数是否满足 schema，都在 `index.ts` 的
 * action 服务里判。模型可以一次写多段，每段按到达顺序执行。
 *
 * 拆分必须能用于流式输出：正文逐块到达，标记可能被拆在两块之间。`push()` 把
 * 可能是标记开头的尾巴留在缓冲里，返回现在可以显示的部分；`flush()` 在流结束
 * 时交出剩余正文，并把没有闭合的块报成失败。块外的字一个不丢，块本身不进
 * 可见文本。
 *
 * @module @new-harness/action/protocol
 */

/** action 块的开始标记。 */
export const ACTION_OPEN = '<action>'

/** action 块的结束标记。 */
export const ACTION_CLOSE = '</action>'

/** 一段解析成功、但还没经过服务校验的动作。 */
export interface ActionInput {
  /** 动作 id；必须出现在宿主目录里。 */
  readonly action: string
  /** 动作参数；形状由动作的 input schema 解释。 */
  readonly args: Readonly<Record<string, unknown>>
}

/** 拆一块 action 的结果：解析出的对象，或失败原因。 */
export type ActionPayload =
  | { readonly ok: true; readonly action: ActionInput }
  | { readonly ok: false; readonly error: string }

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

/**
 * 校验一段 action JSON 的形状。
 *
 * 只校验协议字段：`action` 是非空字符串、`args` 是对象。动作是否存在、是否属于
 * 模型可发起、参数是否满足 schema，是宿主目录的事，由服务判。多出来的字段不
 * 解释、也不接受。
 * @param raw - `<action>` 与 `</action>` 之间的原文。
 * @returns 解析后的动作，或失败原因。
 */
export function parseActionPayload(raw: string): ActionPayload {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { ok: false, error: `action 不是合法 JSON：${error instanceof Error ? error.message : String(error)}` }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'action 必须是 JSON 对象' }
  }
  const value = parsed as Record<string, unknown>
  if (typeof value.action !== 'string' || value.action.trim() === '') {
    return { ok: false, error: 'action 缺少动作 id（action 必须是非空字符串）' }
  }
  if (value.args === undefined) {
    return { ok: false, error: `action 的「${value.action}」缺少 args（没有参数就写 {}）` }
  }
  if (value.args === null || typeof value.args !== 'object' || Array.isArray(value.args)) {
    return { ok: false, error: `action 的「${value.action}」args 必须是对象` }
  }
  return {
    ok: true,
    action: {
      action: value.action.trim(),
      args: value.args as Record<string, unknown>,
    },
  }
}

/**
 * 流式拆分 assistant 正文里的 action 块。
 *
 * 用法：每收到一段正文就 `push()`，把返回值原样交给可见文本；流结束时调
 * `flush()`，再取 `take()` 里的每段原文做校验与执行。块内的内容不回流到可见
 * 文本，因此屏幕上不会出现协议本身；块外的文字一个字符也不丢。
 */
export class ActionSplitter {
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
   * @returns 去掉 action 块后可以显示的文本；没有可显示内容时是空串。
   */
  push(text: string): string {
    this.buffer += text
    let visible = ''
    for (;;) {
      if (this.inside === null) {
        const open = this.buffer.indexOf(ACTION_OPEN)
        if (open < 0) {
          const hold = partialMarkerTail(this.buffer, ACTION_OPEN)
          visible += this.buffer.slice(0, this.buffer.length - hold)
          this.buffer = this.buffer.slice(this.buffer.length - hold)
          return visible
        }
        visible += this.buffer.slice(0, open)
        this.buffer = this.buffer.slice(open + ACTION_OPEN.length)
        this.inside = ''
        continue
      }
      // 块内再接一块：闭合标记可能被拆在两次到达之间，所以要在整段块内找。
      this.inside += this.buffer
      this.buffer = ''
      const close = this.inside.indexOf(ACTION_CLOSE)
      if (close < 0) return visible
      this.closed.push(this.inside.slice(0, close))
      this.buffer = this.inside.slice(close + ACTION_CLOSE.length)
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
  take(): readonly ActionPayload[] {
    const payloads: ActionPayload[] = []
    for (const raw of this.closed.splice(0)) payloads.push(parseActionPayload(raw))
    for (const raw of this.broken.splice(0)) {
      payloads.push({
        ok: false,
        error: `action 块没有闭合（收到 ${raw.length} 个字符）`,
      })
    }
    return payloads
  }
}
