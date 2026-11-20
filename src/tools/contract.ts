/**
 * 工具的契约：工具自己长什么样，以及它被调用时的形状。
 *
 * 这里只定形状，不定有哪些工具。有哪些工具是插件的事。
 */

/** 工具自身的输入契约，由执行入口校验，也用于生成模型声明。 */
export type ToolInput =
  | Readonly<{ kind: "json"; schema: Record<string, unknown> }>
  | Readonly<{ kind: "text" }>;

export type ToolDefinition = Readonly<{
  id: string;
  name: string;
  description: string;
  input: ToolInput;
}>;

/** 同一份工具契约可以绑定不同执行位置；执行器接收已校验的参数。 */
export type ToolBinding = Readonly<{
  definition: ToolDefinition;
  execute(input: unknown, signal: AbortSignal): Promise<unknown>;
}>;

/** id 用于关联模型调用与返回结果。native 由对应适配器解释。 */
export type ToolCall = Readonly<{
  id: string;
  name: string;
  input: unknown;
  inputError?: string;
  native?: unknown;
}>;

/** 一次调用的结果：要么是结果，要么是能带回去让模型改的错误。 */
export type ToolOutcome =
  | Readonly<{ type: "ok"; value: unknown }>
  | Readonly<{ type: "error"; message: string }>;
