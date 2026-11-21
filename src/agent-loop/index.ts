/**
 * 出厂驱动：把一轮对话跑起来。
 *
 * 它是"一种组织模式"，所以做成扩展：装配的人换上自己的 factory，agent 的
 * 定义和执行循环都不用动。驱动负责 agent 的实体、step 边界、上下文组装、
 * 模型调用、工具执行和事件落账。
 */
import type { Component, Context } from "cordis"
import type { Agent, AgentFactory, AgentInput, AgentStatus, CreateAgentOptions } from "../agent/index.ts"
import type { StreamObserver } from "../llm/index.ts"
import type { Message } from "../message/index.ts"
import { Session } from "../record-session/index.ts"
import { Record } from "../record/index.ts"
import { agentId, recordId } from "../ids/index.ts"
import type { AgentId } from "../ids/index.ts"
import { createScope } from "../scope/index.ts"
import type { Scope } from "../scope/index.ts"

export interface LoopOptions {
  readonly provider: string
  readonly model: string
  readonly maxSteps?: number
  /** 只用于展示的流式观察端；不给就不走流式。 */
  readonly observer?: StreamObserver
  /** 消息数到阈值就压缩：藏掉较早的一段，用摘要替换。 */
  readonly compaction?: {
    readonly maxMessages: number
    readonly keepMessages?: number
    readonly summarize: (messages: readonly Message[]) => Promise<string>
  }
  /** 一步里的多个工具调用是否并发执行；默认串行。 */
  readonly parallelTools?: boolean
  /** 输出上限；provider 声明了更小的上限时取小的那个。 */
  readonly maxOutputTokens?: number
}

interface InboxDrain {
  readonly followups: readonly AgentInput[]
  readonly steering: readonly AgentInput[]
  readonly injected: readonly AgentInput[]
}

/** 驱动自己的实体：契约之外的能力（队列、状态、唤醒、销毁）只留在这里。 */
class LoopAgent implements Agent {
  readonly id: AgentId
  readonly scope: Scope
  readonly session: Session
  readonly parent: AgentId | undefined
  private readonly controller = new AbortController()
  private readonly listeners = new Set<(status: AgentStatus) => void>()
  private readonly idleWaiters: (() => void)[] = []
  private readonly followups: AgentInput[] = []
  private readonly steering: AgentInput[] = []
  private readonly injected: AgentInput[] = []
  private current: AgentStatus = "idle"
  private waker: (() => void) | undefined
  private disposed = false

  constructor(ctx: Context, options: CreateAgentOptions) {
    this.id = options.id ?? agentId(crypto.randomUUID())
    this.parent = options.parent
    this.scope = createScope(ctx, this.id, `agent:${this.id}`)
    if (options.session) {
      this.session = options.session
    } else if (options.persistence) {
      const recordIdentifier = recordId(options.sessionId ?? crypto.randomUUID())
      this.session = new Session({ record: new Record(recordIdentifier, options.persistence) })
      // 从介质里读回来的记录可能停在工具调用中间：先补齐结果再交给人用。
      this.session.repairInterrupted()
    } else {
      this.session = new Session({ id: options.sessionId ? recordId(options.sessionId) : undefined })
    }
  }

  get status(): AgentStatus {
    return this.current
  }

  get signal(): AbortSignal {
    return this.controller.signal
  }

  followup(input: AgentInput): void {
    this.assertAlive()
    this.followups.push(input)
    this.waker?.()
  }

  steer(input: AgentInput): void {
    this.assertAlive()
    this.steering.push(input)
    this.waker?.()
  }

  inject(input: AgentInput): void {
    this.assertAlive()
    this.injected.push(input)
  }

  cancel(reason = "cancelled"): void {
    this.session.append("interrupt", { reason })
    this.controller.abort(reason)
  }

  whenIdle(): Promise<void> {
    if (this.current === "idle") return Promise.resolve()
    return new Promise(resolve => this.idleWaiters.push(resolve))
  }

  onStatus(listener: (status: AgentStatus) => void): () => boolean {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** 取走队列，清空。 */
  drain(): InboxDrain {
    return {
      followups: this.followups.splice(0),
      steering: this.steering.splice(0),
      injected: this.injected.splice(0),
    }
  }

  /** 一步跑完后取走"下一步要插入"的输入；followup 留到下一轮。 */
  drainMidStep(): InboxDrain {
    return {
      followups: [],
      steering: this.steering.splice(0),
      injected: this.injected.splice(0),
    }
  }

  hasPending(): boolean {
    return this.followups.length > 0 || this.steering.length > 0
  }

  setStatus(status: AgentStatus): void {
    if (this.current === status) return
    this.current = status
    for (const listener of this.listeners) listener(status)
    if (status === "idle") {
      for (const resolve of this.idleWaiters.splice(0)) resolve()
    }
  }

  setWaker(waker: () => void): void {
    this.waker = waker
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.controller.abort("disposed")
    this.scope.dispose()
    this.setStatus("disposed")
    await this.session.flush()
  }

  private assertAlive(): void {
    if (this.disposed) throw new Error(`agent 已销毁：${this.id}`)
  }
}

export function agentLoopPlugin(options: LoopOptions): Component {
  return {
    name: "agent-loop",
    inject: ["agents", "tools", "prompt", "llm"],
    apply(ctx: Context) {
      const agents = ctx.agents
      const tools = ctx.tools
      const prompt = ctx.prompt
      const llm = ctx.llm
      if (!agents || !tools || !prompt || !llm) {
        throw new Error("agent-loop 需要 agents / tools / prompt / llm 四个服务先就位")
      }
      const model = () => llm.resolve(options.provider, options.model)
      const maxSteps = options.maxSteps ?? 8
      const outputCap = (): number | undefined => {
        const declared = llm.describe(options.provider)?.maxOutputTokens
        if (options.maxOutputTokens === undefined) return declared
        if (declared === undefined) return options.maxOutputTokens
        return Math.min(options.maxOutputTokens, declared)
      }

      /** 待藏的消息攒够 maxMessages 就压一段，留 keepMessages 条最近的。 */
      const maybeCompact = async (agent: LoopAgent): Promise<void> => {
        const compaction = options.compaction
        if (!compaction) return
        const entries = agent.session.entries()
        const keep = Math.max(1, compaction.keepMessages ?? 2)
        if (entries.length - keep < compaction.maxMessages) return
        const cut = entries[entries.length - keep]!.seq
        if (cut <= 0) return
        const hidden = entries.filter(entry => entry.seq < cut).map(entry => entry.message)
        if (hidden.length === 0) return
        const summary = await compaction.summarize(hidden)
        agent.session.append("compaction", { startSeq: 0, endSeq: cut, summary })
      }

      /** 上一次落账的请求头；没有就是 undefined。 */
      const lastHeader = (agent: LoopAgent): unknown => {
        const events = agent.session.read()
        for (let index = events.length - 1; index >= 0; index -= 1) {
          const event = events[index]!
          if (event.type === "request/header") return event.data
        }
        return undefined
      }

      const run = async (agent: LoopAgent): Promise<void> => {
        if (agent.status === "running" || agent.status === "disposed") return
        agent.setStatus("running")
        try {
          // 先压缩上一轮留下的历史，再接收新输入：摘要排在旧历史位置，不插到新消息后面。
          await maybeCompact(agent)
          const inbox = agent.drain()
          for (const input of [...inbox.followups, ...inbox.steering, ...inbox.injected]) {
            agent.session.append("user/message", { parts: input.parts })
          }
          for (let step = 0; step < maxSteps; step += 1) {
            agent.session.append("step/start", { step })
            const rendered = prompt.render(agent.scope, tools.list(agent.scope))
            const header = {
              system: rendered.system,
              tools: rendered.tools,
            }
            const previous = lastHeader(agent)
            if (previous === undefined || JSON.stringify(previous) !== JSON.stringify(header)) {
              agent.session.append("request/header", header)
            }
            const reply = await model().ask(
              {
                system: rendered.system,
                messages: agent.session.deriveMessages(),
                tools: rendered.tools,
                ...(outputCap() === undefined ? {} : { maxOutputTokens: outputCap() }),
              },
              agent.signal,
              options.observer,
            )
            if (reply.usage) {
              agent.session.append("usage", { input: reply.usage.inputTokens, output: reply.usage.outputTokens })
            }
            if (reply.kind === "text") {
              agent.session.append("assistant/message", {
                parts: [{ type: "text", text: reply.text }],
              })
              agent.session.append("step/end", { step, reason: "final" })
              break
            }
            agent.session.append("assistant/message", {
              parts: reply.calls.map(call => ({ type: "tool-call" as const, call })),
            })
            const results = options.parallelTools
              ? await Promise.all(reply.calls.map(call => tools.call(call, { signal: agent.signal, scope: agent.scope })))
              : await runSequential(reply.calls, call => tools.call(call, { signal: agent.signal, scope: agent.scope }))
            for (const result of results) {
              agent.session.append("tool/result", {
                call: result.call,
                ...(result.value === undefined ? {} : { value: result.value }),
                ...(result.error === undefined ? {} : { error: result.error }),
              })
            }
            agent.session.append("step/end", { step, reason: "tool-calls" })
            // 下一步插入的输入：跑完本步才进历史，不打断当前这步。
            const mid = agent.drainMidStep()
            for (const input of [...mid.steering, ...mid.injected]) {
              agent.session.append("user/message", { parts: input.parts })
            }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          agent.session.append("error", { message })
        } finally {
          agent.setStatus("idle")
          if (agent.hasPending()) void run(agent)
        }
      }

      const factory: AgentFactory = {
        name: "loop",
        create(createOptions) {
          const agent = new LoopAgent(ctx, createOptions)
          agent.setWaker(() => void run(agent))
          return {
            agent,
            dispose: () => agent.dispose(),
          }
        },
      }
      agents.setFactory(factory)
    },
  }
}

/** 串行跑一遍，保持结果与调用顺序一致。 */
async function runSequential<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  for (const item of items) results.push(await run(item))
  return results
}
