import { createPermissions, PermissionDeniedError, type PermissionOptions } from "../capabilities/permissions/permissions";
import { Plan, type PlanStep, type PlanStatus } from "../capabilities/plan/plan";
import type { createDockerSandbox } from "../capabilities/sandbox/sandbox";
import type { RunExecution } from "../contract/run";
import { createAgentLoop, type AgentLoopOptions } from "../loops/agent";

type Command = readonly [string, ...string[]];
export type CommandApproval = Readonly<{ kind: "command-approval"; args: Command }>;

const tools = Object.freeze([
  "get_plan",
  "update_plan",
  "run_command",
] as const);

function stepStatus(value: unknown): value is PlanStatus {
  return value === "pending" || value === "in_progress" || value === "completed";
}

function readSteps(input: unknown): PlanStep[] {
  const steps = input && typeof input === "object" && "steps" in input ? input.steps : undefined;
  if (!Array.isArray(steps)) throw new TypeError("update_plan requires steps");
  return Array.from(steps, value => {
    if (!value || typeof value !== "object" || typeof value.step !== "string" || !stepStatus(value.status)) {
      throw new TypeError("Each plan step requires a description and a valid status");
    }
    return { step: value.step, status: value.status };
  });
}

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

/** 将计划与命令能力装配为一次 Run 可执行的 Agent 策略。 */
export function createProjectAgent<Input, Output>({
  maxSteps, generate, decide, sandbox,
}: {
  maxSteps: number;
  generate: (
    messages: Parameters<AgentLoopOptions<Input, Output>["generate"]>[0],
    signal: AbortSignal,
    availableTools: typeof tools,
  ) => ReturnType<AgentLoopOptions<Input, Output>["generate"]>;
  decide: PermissionOptions<Command>["decide"];
  sandbox: ReturnType<typeof createDockerSandbox>;
}): RunExecution<Input, Output, CommandApproval, boolean> {
  return (input, context) => {
    // 在执行时创建计划，使同一策略的多次运行各自持有进度。
    const plan = new Plan();
    const permissions = createPermissions<Command>({
      decide,
      approve: args => context.wait({ kind: "command-approval", args }),
    });
    const execute = createAgentLoop<Input, Output>({
      maxSteps,
      generate: (messages, signal) => generate(messages, signal, tools),
      async executeTool(call, signal) {
        switch (call.name) {
          case "get_plan":
            return { plan: plan.read() };
          case "update_plan":
            return { plan: plan.replace(readSteps(call.input)) };
          case "run_command": {
            const args = readCommand(call.input);
            try {
              return await permissions.run(args, signal, (command, signal) => sandbox.run(command, signal));
            } catch (error) {
              // 拒绝是模型可处理的工具结果，模型可以据此调整后续操作。
              if (error instanceof PermissionDeniedError) return { error: "permission_denied" };
              throw error;
            }
          }
          default:
            throw new Error(`Unknown project tool: ${call.name}`);
        }
      },
    });
    return execute(input, context);
  };
}
