/**
 * 语义审计：对一次运行写下的材料做只读解释。
 *
 * 纯函数，不碰 IO、不写回。执行之后、任何时候都能拿记录重算；
 * 未知结果与中断时补材料用的是同一个判断（`unansweredCalls`）。
 */
import type { ToolCall } from "../../contract/tool";
import type { ConversationMaterial } from "./material";

export type AuditIssueCode = "duplicate_call_id" | "orphan_tool_result";

export type AuditReport = Readonly<{
  consistent: boolean;
  calls: number;
  results: number;
  issues: readonly Readonly<{ index: number; code: AuditIssueCode }>[];
  /** 发出去了但没看到结果、也没被补成材料的调用。 */
  unknownOutcomes: readonly Readonly<{ index: number; call: ToolCall }>[];
}>;

export function auditConversation<Input>(
  material: readonly ConversationMaterial<Input>[],
): AuditReport {
  const pending = new Map<string, { index: number; call: ToolCall }>();
  const unknownOutcomes: { index: number; call: ToolCall }[] = [];
  const issues: { index: number; code: AuditIssueCode }[] = [];
  let calls = 0;
  let results = 0;

  // 调用之后不是结果，后面的材料就已经和这次调用无关了。
  const drain = () => {
    unknownOutcomes.push(...pending.values());
    pending.clear();
  };

  material.forEach((item, index) => {
    if (item.source !== "tool" && pending.size) drain();
    if (item.source === "assistant") {
      for (const call of item.payload.calls) {
        calls++;
        if (pending.has(call.id)) issues.push({ index, code: "duplicate_call_id" });
        pending.set(call.id, { index, call });
      }
    } else if (item.source === "tool") {
      results++;
      if (!pending.delete(item.payload.callId)) issues.push({ index, code: "orphan_tool_result" });
    }
  });
  drain();

  return { consistent: issues.length === 0, calls, results, issues, unknownOutcomes };
}
