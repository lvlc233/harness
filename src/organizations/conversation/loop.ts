/**
 * 对话形态：一种组织方式。
 *
 * 它决定材料怎么写、每一步给模型看什么、工具结果怎么回填、中断后怎么补。
 * harness 只拿到一个 Organization，不认识上面的任何一样。
 */
import type { ContextSelection } from "../../contract/context";
import type { Organization } from "../../constitution/organization";
import type { RunExecution } from "../../contract/run";
import type { ToolBinding, ToolCall, ToolDefinition } from "../../contract/tool";
import { createToolDispatcher } from "../../tools/dispatch";
import { withModelActivity } from "../activity";
import type { ConversationMaterial } from "./material";
import { unansweredCalls } from "./material";
import { createConversationPlan, type ConversationModel } from "./projection";

export type ToolExecutor = (call: ToolCall, signal: AbortSignal) => Promise<unknown>;

export type ConversationOptions<Input> = Readonly<{
  model: ConversationModel;
  tools?: readonly ToolBinding[];
  /** 模型调用上限；到顶仍无结论即失败，不返回半成品。 */
  maxSteps?: number;
  /** 这一步给模型看哪些材料；不传就全量。 */
  context?: ContextSelection<ConversationMaterial<Input>>;
  /** 执行工具前的包装：许可、观测等。 */
  decorateTool?: (execute: ToolExecutor) => ToolExecutor;
}>;

const unfinishedNote = "结果未确认：上次执行中断在调用返回之前，先核实副作用。";

export type ConversationOrganization<Input> = Organization<ConversationMaterial<Input>, Input, string> &
  Readonly<{ unavailable: readonly Readonly<{ tool: ToolDefinition; reason: string }>[] }>;

export function createConversationOrganization<Input>({
  model,
  tools = [],
  maxSteps = 8,
  context,
  decorateTool,
}: ConversationOptions<Input>): ConversationOrganization<Input> {
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) {
    throw new RangeError("maxSteps must be a positive safe integer");
  }
  // 构造期只拿它报"哪些工具这个协议不支持"；每次运行再按记录器重建。
  const declared = createConversationPlan<Input>(model, tools);

  const organize: Organization<ConversationMaterial<Input>, Input, string> = (material, { append, activity }) => {
    const plan = createConversationPlan<Input>(withModelActivity(model, activity), tools);
    const dispatcher = createToolDispatcher(plan.exposed, activity);
    const execute: RunExecution<Input | undefined, string, null, never> = async (input, { signal }) => {
      const messages: ConversationMaterial<Input>[] = [...material];
      const push = async (item: ConversationMaterial<Input>) => {
        messages.push(item);
        await append(item);
      };

      // 中断留下的调用没有结果：先补成材料，让模型知道结果是未知而不是没发生。
      for (const call of unansweredCalls(messages)) {
        await push({ source: "tool", payload: { callId: call.id, content: unfinishedNote } });
      }
      // 没有输入就是续接：材料已经有了，不再追加新的一轮。
      if (input !== undefined) await push({ source: "user", payload: input });

      const executeTool = decorateTool ? decorateTool(dispatcher.execute) : dispatcher.execute;
      const seen = new Set<string>();
      for (let step = 0; step < maxSteps; step++) {
        signal.throwIfAborted();
        const decision = await plan.generate(context ? context(messages, step) : messages.slice(), signal);
        signal.throwIfAborted();
        if (decision.type === "final") return decision.value;
        // 最后一次模型调用，再要工具也没有下一次推理能消费结果。
        if (step + 1 === maxSteps) break;

        // 先校验整批调用，避免重复 ID 在发现冲突前触发部分操作。
        for (const call of decision.calls) {
          if (seen.has(call.id)) throw new Error(`Duplicate tool call ID: ${call.id}`);
          seen.add(call.id);
        }
        await push({ source: "assistant", payload: { type: "tool-calls", calls: decision.calls, native: decision.native } });
        for (const call of decision.calls) {
          signal.throwIfAborted();
          const content = await executeTool(call, signal);
          signal.throwIfAborted();
          await push({ source: "tool", payload: { callId: call.id, content } });
        }
      }
      throw new Error(`Agent loop reached its limit of ${maxSteps} model calls`);
    };
    return execute;
  };

  return Object.assign(organize, { unavailable: declared.unavailable });
}
