import type { ModelToolCodec } from "../contract/model";
import type { ToolBinding, ToolDefinition, ToolExecutor } from "../contract/tool";
import { createAgentLoop, type AgentLoopOptions, type AgentToolCalls } from "../loops/agent";
import { createToolDispatcher } from "../tools/dispatch";

export type ToolModel = Readonly<{
  codec: ModelToolCodec;
  /** 调用方配置模型、端点和凭据，并返回该协议的完整响应。 */
  send(request: unknown, signal: AbortSignal): Promise<unknown>;
}>;

/** 解析当前目标能声明的工具。只有成功声明的工具会进入执行表。 */
export function bindModelTools(model: ToolModel, bindings: readonly ToolBinding[]) {
  const exposed: ToolBinding[] = [];
  const declared: unknown[] = [];
  const unavailable: { tool: ToolDefinition; reason: string }[] = [];
  for (const binding of bindings) {
    const declaration = model.codec.declare(binding.definition);
    if (declaration.type === "unsupported") {
      unavailable.push({ tool: binding.definition, reason: declaration.reason });
    } else {
      exposed.push(binding);
      declared.push(declaration.value);
    }
  }
  const dispatcher = createToolDispatcher(exposed);
  const continuations = new WeakMap<AgentToolCalls, readonly unknown[]>();

  const generate: AgentLoopOptions<string, string>["generate"] = async (messages, signal) => {
    const input: unknown[] = [];
    const calls = new Map<string, AgentToolCalls["calls"][number]>();
    for (const message of messages) {
      if (message.role === "user") {
        input.push(model.codec.user(message.content));
      } else if (message.role === "assistant") {
        const native = continuations.get(message.content);
        if (!native) throw new Error("Missing model continuation for tool calls");
        input.push(...native);
        for (const call of message.content.calls) calls.set(call.id, call);
      } else {
        const call = calls.get(message.callId);
        if (!call) throw new Error(`Missing tool call for result: ${message.callId}`);
        input.push(model.codec.result(call, message.content));
        calls.delete(message.callId);
      }
    }
    const response = await model.send(model.codec.request(input, declared), signal);
    signal.throwIfAborted();
    const turn = model.codec.decode(response);
    if (turn.type === "final") return turn;
    const decision: AgentToolCalls = { type: "tool-calls", calls: turn.calls };
    continuations.set(decision, turn.continuation);
    return decision;
  };

  return {
    unavailable,
    /** decorate 用来包住工具执行器，比如记录操作；默认原样返回。 */
    createLoop(maxSteps: number, decorate: (execute: ToolExecutor) => ToolExecutor = execute => execute) {
      return createAgentLoop({ maxSteps, generate, executeTool: decorate(dispatcher.execute) });
    },
  };
}
