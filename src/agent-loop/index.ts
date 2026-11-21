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

export interface LoopOptions {
  readonly provider: string
  readonly model: string
  readonly maxSteps?: number
  /** 只用于展示的流式观察端；不给就不走流式。 */
  readonly observer?: StreamObserver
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

      const run = async (agent: Agent): Promise<void> => {
        if (agent.status === "running" || agent.status === "disposed") return
        agent.setStatus("running")
        try {
          const inbox = agent.drain()
          for (const input of [...inbox.followups, ...inbox.steering, ...inbox.injected]) {
            agent.session.append("user/message", { parts: input.parts })
          }
          for (let step = 0; step < maxSteps; step += 1) {
            agent.session.append("step/start", { step })
            const rendered = prompt.render(agent.scope, tools.list(agent.scope))
            const reply = await model().ask(
              {
                system: rendered.system,
                messages: agent.session.deriveMessages(),
                tools: rendered.tools,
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
            for (const call of reply.calls) {
              const result = await tools.call(call, { signal: agent.signal, scope: agent.scope })
              agent.session.append("tool/result", {
                call,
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
          if (agent.signal.aborted) agent.session.append("interrupt", { reason: "cancelled" })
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
