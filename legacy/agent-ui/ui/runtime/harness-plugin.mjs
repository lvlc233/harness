import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { runTerminal } from "./terminal.mjs";

// This plugin extends the installed public SDK, rather than copying its agent loop.
export const name = "conversation-space-harness";
export const inject = [
  "agents",
  "tools",
  "workingDirectory",
  "sdkAppStartup",
  "loader",
];
export async function apply(ctx) {
  const root = process.env.NONLINEAR_DSH_MODULE_ROOT;
  if (!root) throw new Error("DSH module root is required");
  const load = (name) =>
    import(pathToFileURL(resolve(root, name, "lib/index.js")).href);
  const { HarnessSdkJsonRpcServer } = await load("dsh-sdk-jsonrpc-server");
  const { JsonRpcLineTransport } = await load("dsh-sdk-protocol");
  const { defineTool } = await load("dsh-tools");
  const transport = new JsonRpcLineTransport(process.stdin, process.stdout);
  const sdk = new HarnessSdkJsonRpcServer(ctx, transport, {
    maxTokensAsSuccess: false,
  });
  const pending = new Map();
  const ask = (request, card, decode) =>
    new Promise((resolve, reject) => {
      const id = card.id ?? randomUUID();
      const cancel = () => {
        pending.delete(id);
        reject(new Error("Request cancelled"));
      };
      if (request.signal?.aborted) return cancel();
      pending.set(id, {
        resolve: (response) => {
          const answer = decode(response);
          request.signal?.removeEventListener("abort", cancel);
          pending.delete(id);
          resolve(answer);
        },
        reject,
      });
      request.signal?.addEventListener("abort", cancel, { once: true });
      transport.notify("harness.request", {
        sessionId: String(request.agent.session.id),
        callId: request.callId,
        request: { ...card, id, status: "pending" },
      });
    });
  ctx.on("approval/request", (request) =>
    ask(
      request,
      {
        kind: "approval",
        title: `允许本次 ${request.toolName} 操作？`,
        description:
          typeof (request.displayReason ?? request.reason) === "string"
            ? (request.displayReason ?? request.reason)
            : "DSH请求本次操作的额外权限，请核对下面的实际参数后决定。",
      },
      (answer) => {
        if (!["allow-once", "deny"].includes(answer?.decision))
          throw new Error("Invalid approval decision");
        return answer.decision === "allow-once" ? "allowed-once" : "rejected";
      },
    ),
  );
  ctx.on("user-questions/request", (request) =>
    ask(
      request,
      {
        kind: "input",
        title: "需要你补充信息",
        fields: request.questions.map((q) => ({
          id: q.id,
          label: q.question ?? q.header ?? q.id,
          description: q.detail,
          required: true,
          options: q.options?.map((o) => ({ value: o.label, label: o.label })),
        })),
      },
      (answer) => ({
        answers: request.questions.map((q) => {
          const value = answer?.answers?.[q.id];
          if (typeof value !== "string" || !value.trim())
            throw new Error("Missing answer");
          return {
            id: q.id,
            selected: q.options?.some((o) => o.label === value) ? [value] : [],
            custom: q.options?.some((o) => o.label === value)
              ? undefined
              : value,
          };
        }),
      }),
    ),
  );
  ctx.tools.register(
    defineTool({
      name: "terminal",
      description: `Execute a command in this project's current directory after explicit human approval for EVERY invocation. This is host-user execution, NOT an OS sandbox. ${process.platform === "win32" ? "Use Windows cmd.exe syntax (for example npm.cmd test or echo text)." : "Use bash syntax."} Output is bounded; background processes are not supported.`,
      parameters: {
        command: {
          type: "string",
          required: true,
          description: "Exact command to present to the user.",
        },
        timeout_ms: {
          type: "integer",
          description: "Timeout in milliseconds, at most 300000.",
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            output: { type: "string", required: true },
            exitCode: { type: "integer", required: true },
          },
        },
        render: (_args, value) => [
          { type: "text", text: value.output || "(no output)" },
        ],
      },
      async execute(args, exec) {
        if (!exec.agent) throw new Error("Terminal requires an agent session");
        const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal),
          id = randomUUID();
        exec.agent.session.append("approval/asked", {
          id,
          toolName: "terminal",
          ...(exec.callId ? { callId: exec.callId } : {}),
          reason: { command: args.command, cwd },
        });
        const outcome = await ask(
          { ...exec, agent: exec.agent },
          {
            id,
            kind: "approval",
            title: "允许执行这条本地命令？",
            description: `工作目录：${cwd}。以当前系统用户权限执行，不提供操作系统沙箱；每条命令都单独确认。`,
            command: args.command,
          },
          (answer) => {
            if (!["allow-once", "deny"].includes(answer?.decision))
              throw new Error("Invalid decision");
            return answer.decision === "allow-once"
              ? "allowed-once"
              : "rejected";
          },
        );
        exec.agent.session.append("approval/decided", { id, outcome });
        if (outcome !== "allowed-once")
          throw new Error(
            "User declined this terminal command. Do not retry without a new explicit task.",
          );
        const result = await runTerminal(args.command, {
          cwd,
          signal: exec.signal,
          timeout: args.timeout_ms,
        });
        if (result.exitCode !== 0)
          throw new Error(
            `Command exited ${result.exitCode}\n${result.output}`,
          );
        return result;
      },
    }),
  );
  transport.onRequest(async (method, params) => {
    if (method === "harness/respond") {
      const entry = pending.get(params?.requestId);
      if (!entry) throw new Error("Request expired or belongs to another run");
      entry.resolve(params.response);
      return {};
    }
    if (method === "initialize") await ctx.get("loader")?.await();
    const result = await sdk.handleRequest(method, params);
    if (method === "initialize")
      return { ...result, harness: { approvals: true, questions: true } };
    return result;
  });
  ctx.effect(() => {
    transport.start();
    return async () => {
      for (const entry of pending.values())
        entry.reject(new Error("Runtime closed"));
      pending.clear();
      await sdk.shutdown();
      transport.close();
    };
  }, "harness.serve");
}
