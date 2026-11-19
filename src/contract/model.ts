import type { ToolCall, ToolDefinition } from "./tool";

export type ModelTurn =
  | { type: "final"; value: string }
  | {
      type: "tool-calls";
      calls: readonly [ToolCall, ...ToolCall[]];
      continuation: readonly unknown[];
    };

/** 编解码一次模型交互。续接块保持协议原样，循环只消费工具调用。 */
export interface ModelToolCodec {
  declare(tool: ToolDefinition): { type: "supported"; value: unknown } | { type: "unsupported"; reason: string };
  user(input: string): unknown;
  decode(response: unknown): ModelTurn;
  result(call: ToolCall, value: unknown): unknown;
  request(input: readonly unknown[], tools: readonly unknown[]): unknown;
}
