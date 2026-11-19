import { z } from "zod";
import { createPermissions, PermissionDeniedError, type PermissionOptions } from "../capabilities/permissions/permissions";
import { Plan } from "../capabilities/plan/plan";
import type { createDockerSandbox } from "../capabilities/sandbox/sandbox";
import type { OperationLog } from "../contract/operation";
import type { RunExecution } from "../contract/run";
import type { ToolBinding, ToolDefinition, ToolExecutor } from "../contract/tool";
import { createAgentLoop, type AgentLoopOptions } from "../loops/agent";
import { tool } from "../tools/tool";
import { createToolDispatcher } from "../tools/dispatch";
import { observeTools } from "../tools/operations";
import { bindModelTools, type ToolModel } from "./model-tools";

type Command = readonly [string, ...string[]];
export type CommandApproval = Readonly<{ kind: "command-approval"; args: Command }>;

const tools = Object.freeze([
  "get_plan",
  "update_plan",
  "run_command",
] as const);

const [getPlan, updatePlan, runCommand] = tools;
const planInput = z.strictObject({
  steps: z.array(z.strictObject({
    step: z.string().regex(/\S/),
    status: z.enum(["pending", "in_progress", "completed"]),
  })),
});

const commandDefinition = {
  id: "project.run_command",
  name: runCommand,
  description: "Run a command with arguments in the project's isolated execution environment.",
  input: { kind: "json", schema: {
    type: "object", required: ["args"], additionalProperties: false,
    properties: { args: { type: "array", minItems: 1, items: { type: "string" } } },
  } },
} satisfies ToolDefinition;

function readCommand(input: unknown): Command {
  const value = input && typeof input === "object" && "args" in input ? input.args : undefined;
  if (!Array.isArray(value)) throw new TypeError("run_command requires args");
  const args: unknown[] = Array.from(value);
  const [command, ...rest] = args;
  if (typeof command !== "string" || !command.trim() || !rest.every(arg => typeof arg === "string")) {
    throw new TypeError("run_command requires a non-empty command and string arguments");
  }
  return Object.freeze([command, ...rest]);
}

type ProjectOptions = {
  maxSteps: number;
  decide: PermissionOptions<Command>["decide"];
  sandbox: ReturnType<typeof createDockerSandbox>;
  /** 传入时记录每次工具调用；不传则不记。 */
  operations?: OperationLog;
};

/** 传了操作日志就包一层记录，没传就原样返回执行器。 */
function decorator(options: ProjectOptions, runId: string): (execute: ToolExecutor) => ToolExecutor {
  const log = options.operations;
  return log ? observeTools(log, runId) : execute => execute;
}

function bindProjectTools(
  { decide, sandbox }: ProjectOptions,
  wait: (request: CommandApproval) => Promise<boolean>,
): readonly ToolBinding[] {
  // 每次运行各自持有计划。执行器持有审批和 Sandbox，工具声明与这些资源分开。
  const plan = new Plan();
  const permissions = createPermissions<Command>({
    decide,
    approve: args => wait({ kind: "command-approval", args }),
  });
  return [
    tool(getPlan, {
      id: "project.get_plan",
      description: "Read the current task plan.",
      input: {},
      execute: () => ({ plan: plan.read() }),
    }),
    tool(updatePlan, {
      id: "project.update_plan",
      description: "Replace the task plan with an ordered list of steps and their statuses.",
      input: planInput,
      execute: ({ steps }) => ({ plan: plan.replace(steps) }),
    }),
    {
      definition: commandDefinition,
      async execute(input, signal) {
        const args = readCommand(input);
        try {
          return await permissions.run(args, signal, (command, signal) => sandbox.run(command, signal));
        } catch (error) {
          // 拒绝可以交回模型处理。执行异常由 Run 记录。
          if (error instanceof PermissionDeniedError) return { error: "permission_denied" };
          throw error;
        }
      },
    },
  ];
}

/** 用调用方已有的模型回调运行项目工具。 */
export function createProjectAgent<Input, Output>(options: ProjectOptions & {
  generate: (
    messages: Parameters<AgentLoopOptions<Input, Output>["generate"]>[0],
    signal: AbortSignal,
    availableTools: typeof tools,
  ) => ReturnType<AgentLoopOptions<Input, Output>["generate"]>;
}): RunExecution<Input, Output, CommandApproval, boolean> {
  return (input, context) => {
    const dispatcher = createToolDispatcher(bindProjectTools(options, context.wait));
    const execute = createAgentLoop<Input, Output>({
      maxSteps: options.maxSteps,
      generate: (messages, signal) => options.generate(messages, signal, tools),
      executeTool: decorator(options, context.runId)(dispatcher.execute),
    });
    return execute(input, context);
  };
}

/** 用具体模型协议装配同一组项目工具。 */
export function createModelProjectAgent(options: ProjectOptions & {
  model: ToolModel;
}): RunExecution<string, string, CommandApproval, boolean> {
  return (input, context) => bindModelTools(options.model, bindProjectTools(options, context.wait))
    .createLoop(options.maxSteps, decorator(options, context.runId))(input, context);
}
