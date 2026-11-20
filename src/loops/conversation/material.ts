/**
 * 对话材料：一种组织方式自己的事实。
 *
 * harness 只把它当不透明、可序列化的东西存，不解释内容。
 * `native` 是供应商的续接块，循环不读它，只负责随材料一起保存和交还。
 */
import type { ToolCall } from "../../contract/tool";

export type ConversationSource = "user" | "assistant" | "tool";

/** 模型这一步要的工具。至少一个。 */
export type ToolCalls = Readonly<{
  type: "tool-calls";
  calls: readonly [ToolCall, ...ToolCall[]];
  native?: unknown;
}>;

export type UserMaterial<Input> = Readonly<{ source: "user"; payload: Input }>;
export type AssistantMaterial = Readonly<{ source: "assistant"; payload: ToolCalls }>;
export type ToolMaterial = Readonly<{ source: "tool"; payload: Readonly<{ callId: string; content: unknown }> }>;

export type ConversationMaterial<Input> = UserMaterial<Input> | AssistantMaterial | ToolMaterial;

/** 已经发出去、还没有结果的调用。 */
export function unansweredCalls<Input>(material: readonly ConversationMaterial<Input>[]): readonly ToolCall[] {
  const answered = new Set<string>();
  for (const item of material) if (item.source === "tool") answered.add(item.payload.callId);
  const calls: ToolCall[] = [];
  for (const item of material) {
    if (item.source !== "assistant") continue;
    for (const call of item.payload.calls) if (!answered.has(call.id)) calls.push(call);
  }
  return calls;
}
