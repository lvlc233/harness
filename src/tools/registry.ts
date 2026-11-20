/**
 * 工具这项能力：一个注册表。
 *
 * 它回答"能不能加载工具"，交出的是一份声明和一次调用；
 * 有哪些工具是插件往里放的行，不在这里定。
 */
import type { Plugin } from "../harness/assembly";
import type { ToolBinding, ToolCall, ToolDefinition, ToolOutcome } from "./contract";
import { getToolInputPreparation } from "./tool";

export type ToolRegistry = Readonly<{
  /** 放一个工具进去；返回从注册表里拿掉它的动作。 */
  add(binding: ToolBinding): () => void;
  /** 当前所有工具的声明，给模型看。 */
  declare(): readonly ToolDefinition[];
  /** 调一次；输入不合规、工具不存在、执行抛错都变成能带回去的错误。 */
  call(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome>;
}>;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createToolRegistry(): ToolRegistry {
  const bindings = new Map<string, ToolBinding>();

  return {
    add(binding) {
      if (!binding.definition.name.trim()) throw new TypeError("工具的 name 不能为空");
      if (bindings.has(binding.definition.name))
        throw new Error(`工具 "${binding.definition.name}" 已经加载过`);
      bindings.set(binding.definition.name, binding);
      let added = true;
      return () => {
        if (!added) return;
        added = false;
        bindings.delete(binding.definition.name);
      };
    },

    declare: () => [...bindings.values()].map(binding => binding.definition),

    async call(call, signal) {
      const binding = bindings.get(call.name);
      if (!binding) return { type: "error", message: `没有加载工具 "${call.name}"` };
      if (call.inputError) return { type: "error", message: call.inputError };

      const prepare = getToolInputPreparation(binding);
      try {
        if (prepare) {
          const prepared = await prepare(call.input, signal);
          if (!prepared.valid) return { type: "error", message: prepared.message };
          return { type: "ok", value: await prepared.execute() };
        }
        return { type: "ok", value: await binding.execute(call.input, signal) };
      } catch (error) {
        return { type: "error", message: messageOf(error) };
      }
    },
  };
}

/** 工具这项能力本身；挂上之后，`tools` 这个名字就有东西了。 */
export const toolsCapability: Plugin = {
  install(host) {
    host.provide("tools", createToolRegistry());
  },
};
