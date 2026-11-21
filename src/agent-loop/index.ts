/**
 * 出厂驱动：把一轮对话跑起来。
 *
 * 它是"一种组织模式"，所以做成扩展：装配的人换上自己的 driver，agent 的
 * 定义和执行循环都不用动。驱动负责 step 边界、上下文组装、模型调用、
 * 工具执行和事件落账。
 */
import type { Component, Context } from "cordis"
import type { Agent, AgentDriver } from "../agent/index.ts"
import { createAgent } from "../agent/index.ts"
import type { StreamObserver } from "../llm/index.ts"
import type { Message } from "../message/index.ts"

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
      const maybeCompact = async (agent: Agent): Promise<void> => {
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
      const lastHeader = (agent: Agent): unknown => {
        const events = agent.session.read()
        for (let index = events.length - 1; index >= 0; index -= 1) {
          const event = events[index]!
          if (event.type === "request/header") return event.data
        }
        return undefined
      }

      const run = async (agent: Agent): Promise<void> => {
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

      const driver: AgentDriver = {
        name: "loop",
        create(createOptions) {
          const agent = createAgent(ctx, createOptions)
          agent.setWaker(() => {
            void run(agent)
          })
          return {
            agent,
            dispose: () => agent.dispose(),
          }
        },
      }
      agents.register(driver)
    },
  }
}

/** 串行跑一遍，保持结果与调用顺序一致。 */
async function runSequential<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  for (const item of items) results.push(await run(item))
  return results
}
