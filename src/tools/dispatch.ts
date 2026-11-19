import Ajv from "ajv";
import Ajv2019 from "ajv/dist/2019.js";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import type { ToolBinding, ToolCall, ToolInput } from "../contract/tool";

// 本地校验使用工具原始契约。模型侧声明可以按协议转换，不能替代执行前校验。
function compileInput(input: ToolInput): (value: unknown) => string | undefined {
  if (input.kind === "text") {
    return value => typeof value === "string" ? undefined : "Expected text input";
  }

  const dialect = typeof input.schema.$schema === "string" ? input.schema.$schema : "";
  const Validator = dialect.includes("2020-12")
    ? Ajv2020
    : dialect.includes("2019-09")
      ? Ajv2019
      : Ajv;
  const validator = new Validator({ allErrors: true, strict: false, ownProperties: true });
  addFormats(validator);
  const validate = validator.compile(input.schema);
  if ("$async" in validate) throw new Error("Tool input schemas must validate synchronously");
  return value => validate(value) ? undefined : validator.errorsText(validate.errors);
}

export function createToolDispatcher(bindings: readonly ToolBinding[]) {
  const tools = new Map<string, { validate: ReturnType<typeof compileInput>; binding: ToolBinding }>();
  const identities = new Set<string>();
  for (const binding of bindings) {
    const { id, name, input } = binding.definition;
    if (!id.trim() || !name.trim()) throw new Error("Tools require an identity and a name");
    if (identities.has(id)) throw new Error(`Duplicate tool identity: ${id}`);
    if (tools.has(name)) throw new Error(`Duplicate tool name: ${name}`);
    const validate = compileInput(input);
    identities.add(id);
    tools.set(name, { binding, validate });
  }

  return {
    definitions: Object.freeze(bindings.map(binding => binding.definition)),
    async execute(call: ToolCall, signal: AbortSignal): Promise<unknown> {
      signal.throwIfAborted();
      const tool = tools.get(call.name);
      if (!tool) return { error: "unknown_tool", message: `Unknown tool: ${call.name}` };

      const message = call.inputError ?? tool.validate(call.input);
      if (message !== undefined) return { error: "invalid_tool_input", message };

      // 执行错误继续交给上层处理，避免把副作用结果未知误报成可重试的参数错误。
      const result = await tool.binding.execute(call.input, signal);
      signal.throwIfAborted();
      return result;
    },
  };
}
