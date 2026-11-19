/** 工具自身的输入契约，由执行入口校验，也用于生成模型声明。 */
export type ToolInput =
  | Readonly<{ kind: "json"; schema: Record<string, unknown> }>
  | Readonly<{ kind: "text" }>;

  // 这么少?
export type ToolDefinition = Readonly<{
  id: string;
  name: string;
  description: string;
  input: ToolInput;
}>;

/** 同一份工具契约可以绑定不同执行位置，执行器接收已校验的参数。 */
// 注释不符合需求[todo]
export type ToolBinding = Readonly<{
  definition: ToolDefinition;
  execute(input: unknown, signal: AbortSignal): Promise<unknown>;
}>;

/** id 用于关联模型调用与返回结果。native 由对应适配器解释。 */
// 注释不符合需求[todo]
export type ToolCall = Readonly<{
  id: string;
  name: string;
  input: unknown;
  inputError?: string;
  native?: unknown;
}>;

/** 执行一次工具调用。 */
export type ToolExecutor = (call: ToolCall, signal: AbortSignal) => Promise<unknown>;
