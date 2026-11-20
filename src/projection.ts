/**
 * 投影：把材料算成这一次给模型的平面输入。
 *
 * 每次调用都重新算，不落盘；模型看不到"组织"，只看到这一份输入。
 */
import type { ToolBinding, ToolCall, ToolDefinition } from "../../contract/tool";
import type { ConversationCodec } from "./codec";
import type { ConversationMaterial } from "./organizations/conversation/material";

export type ConversationModel = Readonly<{
  codec: ConversationCodec;
  send(request: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}>;

export type ConversationDecision =
  | Readonly<{ type: "final"; value: string }>
  | Readonly<{ type: "tool-calls"; calls: readonly [ToolCall, ...ToolCall[]]; native: readonly unknown[] }>;

export type ConversationPlan<Input> = Readonly<{
  declared: readonly unknown[];
  /** 当前目标能声明的工具；只有它们会进入执行表。 */
  exposed: readonly ToolBinding[];
  unavailable: readonly Readonly<{ tool: ToolDefinition; reason: string }>[];
  generate(material: readonly ConversationMaterial<Input>[], signal: AbortSignal): Promise<ConversationDecision>;
}>;

/** 只把模型能声明的工具放进请求与执行表。 */
export function createConversationPlan<Input>(
  model: ConversationModel,
  tools: readonly ToolBinding[],
): ConversationPlan<Input> {
  const declared: unknown[] = [];
  const exposed: ToolBinding[] = [];
  const unavailable: { tool: ToolDefinition; reason: string }[] = [];
  for (const binding of tools) {
    const declaration = model.codec.declare(binding.definition);
    if (declaration.type === "unsupported") {
      unavailable.push({ tool: binding.definition, reason: declaration.reason });
    } else {
      exposed.push(binding);
      declared.push(declaration.value);
    }
  }

  const generate: ConversationPlan<Input>["generate"] = async (material, signal) => {
    const messages: unknown[] = [];
    const calls = new Map<string, ToolCall>();
    for (const item of material) {
      if (item.source === "user") {
        messages.push(model.codec.user(item.payload as string));
      } else if (item.source === "assistant") {
        // 续接材料随消息一起存，进程重启后也能原样交还协议。
        const native = item.payload.native;
        if (!Array.isArray(native)) throw new Error("Missing model continuation for tool calls");
        messages.push(...native);
        for (const call of item.payload.calls) calls.set(call.id, call);
      } else {
        const call = calls.get(item.payload.callId);
        if (!call) throw new Error(`Missing tool call for result: ${item.payload.callId}`);
        messages.push(model.codec.result(call, item.payload.content));
        calls.delete(item.payload.callId);
      }
    }
    const response = await model.send(model.codec.request(messages, declared), signal);
    signal.throwIfAborted();
    const turn = model.codec.decode(response);
    if (turn.type === "final") return turn;
    return { type: "tool-calls", calls: turn.calls, native: turn.continuation };
  };

  return { declared, exposed, unavailable, generate };
}
