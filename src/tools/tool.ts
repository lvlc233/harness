import * as z from "zod";
import type { ToolBinding } from "../contract/tool";

type PreparedInput =
  | { valid: true; execute(): Promise<unknown> }
  | { valid: false; message: string };

type PrepareInput = (input: unknown, signal: AbortSignal) => Promise<PreparedInput>;

const prepareInput = Symbol("prepare tool input");
type PreparedExecutor = ToolBinding["execute"] & { [prepareInput]: PrepareInput };

export function getToolInputPreparation(binding: ToolBinding): PrepareInput | undefined {
  return (binding.execute as Partial<PreparedExecutor>)[prepareInput];
}

const fieldTypes = { string: z.string, number: z.number, boolean: z.boolean };
type Fields = Readonly<Record<string, keyof typeof fieldTypes>>;
type FieldValues<Input extends Fields> = {
  -readonly [Key in keyof Input]: z.output<ReturnType<(typeof fieldTypes)[Input[Key]]>>;
};

type ToolOptions<Input, Value> = {
  id?: string;
  description: string;
  input: Input;
  /** 输入无法自动表达为 JSON Schema 时，由工具作者提供模型声明。 */
  modelSchema?: Record<string, unknown>;
  execute(input: Value, signal: AbortSignal): unknown;
};

function inputSchema(input: Fields | z.ZodType): z.ZodType {
  if (input instanceof z.ZodType) return input;
  // 简写中的字段都是必填项，未知字段由 strictObject 在运行时拒绝。
  return z.strictObject(Object.fromEntries(Object.entries(input).map(([name, type]) => {
    if (!Object.hasOwn(fieldTypes, type)) throw new TypeError(`Unsupported input type for field "${name}": ${type}`);
    return [name, fieldTypes[type]()];
  })));
}

function declareInput(name: string, input: z.ZodType): Record<string, unknown> {
  try {
    // 给模型声明的是转换前的参数。JSON Schema 方言使用现有调度器支持的 draft-07。
    const { $schema, ...schema } = z.toJSONSchema(input, { io: "input", target: "draft-07" });
    return schema;
  } catch (cause) {
    throw new Error(`Cannot create the input schema for tool "${name}". Provide modelSchema explicitly.`, { cause });
  }
}

/** 从一份运行时 schema 生成工具声明，并将解析后的值交给带类型的实现。 */
export function tool<const Input extends Fields>(
  name: string,
  options: ToolOptions<Input, FieldValues<Input>>,
): ToolBinding;
export function tool<Schema extends z.ZodType>(
  name: string,
  options: ToolOptions<Schema, z.output<Schema>>,
): ToolBinding;
export function tool(
  name: string,
  { id = name, description, input, modelSchema, execute }: ToolOptions<Fields | z.ZodType, unknown>,
): ToolBinding {
  const schema = inputSchema(input);
  const prepare: PrepareInput = async (value, signal) => {
    signal.throwIfAborted();
    const parsed = await schema.safeParseAsync(value);
    signal.throwIfAborted();
    if (!parsed.success) {
      return {
        valid: false,
        message: parsed.error.issues.map(issue => {
          const path = issue.path.map(String).join(".");
          return path ? `${path}: ${issue.message}` : issue.message;
        }).join("; "),
      };
    }
    return {
      valid: true,
      async execute() {
        // 解析完成与实际调用之间也会让出执行权。
        signal.throwIfAborted();
        return execute(parsed.data, signal);
      },
    };
  };
  // 解析方式随执行器绑定。调用方换掉执行器时，调度器使用新绑定的 JSON Schema。
  const invoke = Object.assign(async (value: unknown, signal: AbortSignal) => {
    const prepared = await prepare(value, signal);
    if (!prepared.valid) throw new TypeError(prepared.message);
    return prepared.execute();
  }, { [prepareInput]: prepare });
  return {
    definition: {
      id, name, description,
      input: { kind: "json", schema: modelSchema ?? declareInput(name, schema) },
    },
    execute: invoke,
  };
}
