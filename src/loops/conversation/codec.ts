/**
 * 对话形态的协议编解码。
 *
 * 它同时知道两件事：对话里的 user、工具结果长什么样，以及某一种报文怎么写。
 * 只有采用对话形态的组织方式认识它；harness 不认识。
 */
import type { ToolCall, ToolDefinition } from "../../contract/tool";

export type ModelTurn =
  | { type: "final"; value: string }
  | {
      type: "tool-calls";
      calls: readonly [ToolCall, ...ToolCall[]];
      continuation: readonly unknown[];
    };

export interface ConversationCodec {
  declare(tool: ToolDefinition): { type: "supported"; value: unknown } | { type: "unsupported"; reason: string };
  user(input: string): unknown;
  decode(response: unknown): ModelTurn;
  result(call: ToolCall, value: unknown): unknown;
  request(messages: readonly unknown[], tools: readonly unknown[]): Record<string, unknown>;
}
