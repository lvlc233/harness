/**
 * 供应商这项能力：一次请求和一次回复。
 *
 * 请求里只有四种条目。除 native 之外 harness 都认识，协议负责把它们翻译成报文；
 * native 是协议自己的续接片段，harness 不解释，只是原样带回去。
 */
import type { ToolCall, ToolDefinition } from "../../tools/contract";
import type { ModelStreamObserver, ModelUsage } from "./model-usage";

/** 一次请求里能出现的东西。 */
export type ModelItem =
  | Readonly<{ kind: "text"; from: "outside" | "agent"; text: string }>
  | Readonly<{ kind: "tool-call"; call: ToolCall }>
  | Readonly<{ kind: "tool-result"; call: ToolCall; value: unknown }>
  /** 协议自己的续接片段；带上协议名，换个协议就只能丢掉。 */
  | Readonly<{ kind: "native"; protocol: string; value: unknown }>;

export type ModelRequest = Readonly<{
  /** 指令位：协议自己的 system。 */
  instructions?: string;
  items: readonly ModelItem[];
  /** 这次的工具声明，通常来自工具能力的 declare()。 */
  tools?: readonly ToolDefinition[];
  maxOutputTokens?: number;
  reasoningEffort?: string;
  outputSchema?: Readonly<{ name: string; schema: Record<string, unknown> }>;
}>;

export type ModelReply =
  | Readonly<{ kind: "final"; text: string; usage?: ModelUsage }>
  | Readonly<{
      kind: "tool-calls";
      calls: readonly ToolCall[];
      /** 下一轮要原样带回去的片段。 */
      continuation: readonly ModelItem[];
      usage?: ModelUsage;
    }>;

/** 一种线路协议：编报文、解回复、读流、读用量。 */
export type ModelProtocol = Readonly<{
  id: string;
  encode(request: ModelRequest, stream: boolean): Record<string, unknown>;
  decode(payload: unknown): ModelReply;
  readStream?(body: ReadableStream<Uint8Array>, observer: ModelStreamObserver): Promise<unknown>;
  readUsage?(payload: unknown): ModelUsage | undefined;
}>;

/** 一份已接好的模型。 */
export type Model = Readonly<{
  id: string;
  /** 问一次。给了 observer 并且这个目标支持流式时，边收边报。 */
  ask(request: ModelRequest, signal: AbortSignal, observer?: ModelStreamObserver): Promise<ModelReply>;
}>;

/** 把一次工具结果写成给模型看的文本。 */
export function toolResultText(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text === undefined) throw new Error("工具结果既不是文本也不能序列化");
  return text;
}
