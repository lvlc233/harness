import { randomUUID } from "node:crypto";
import { serviceFetch } from "./service-fetch";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { compileToolSchema } from "./kernel/tool-schema";
import { harnessVersion } from "./version";
import type { HarnessRun } from "../src/domain/harness";
import type { RequestCard } from "../src/domain/protocol";

export async function serveMcp(origin: string, workspaceId: string) {
  const api = async (path: string, signal: AbortSignal, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const response = await serviceFetch(origin + "/api/harness/" + path, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Harness request failed with HTTP " + response.status);
    }
    if (!response.body) throw new Error("Harness response has no body");
    let bytes = 0;
    const chunks: Uint8Array[] = [];
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        if (bytes > 16 * 1024 * 1024) throw new Error("Harness response exceeds 16 MiB");
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  };
  const scopedRun = async (id: unknown, signal: AbortSignal): Promise<HarnessRun> => {
    const run = await api(`runs/${id}`, signal);
    if (run.workspaceId !== workspaceId) throw new Error("Run is outside the configured workspace");
    return run;
  };
  const runId = { type: "string", pattern: "^[a-f0-9-]{36}$" };
  const tool = (
    name: string, description: string, properties: Record<string, unknown>, required: string[],
    call: (input: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>,
  ) => {
    const inputSchema = { type: "object" as const, properties, required, additionalProperties: false };
    return { definition: { name, description, inputSchema }, validate: compileToolSchema(inputSchema), call };
  };
  const tools = [
    tool("harness_list_models", "List the service's default model and named routes without querying providers.", {}, [],
      async (_input, signal) => api("models", signal)),
    tool("harness_list_runs", "List recent runs in the configured Harness workspace.", {}, [], async (_input, signal) => {
      const records: HarnessRun[] = await api("runs?workspaceId=" + encodeURIComponent(workspaceId), signal);
      return { runs: records.slice(0, 50).map(({ id, title, status, mode, createdAt }) => ({ id, title, status, mode, createdAt })),
        truncated: records.length > 50 };
    }),
    tool("harness_start_run", "Queue a new Harness run. Plan mode is the default. Execute mode uses the Harness approval interface.", {
      prompt: { type: "string", minLength: 1, maxLength: 32000 },
      mode: { type: "string", enum: ["plan", "execute"] },
      primaryRoute: { type: "string", pattern: "^[a-z][a-z0-9_-]{0,63}$" },
      requireTerminalSandbox: { type: "boolean" },
    }, ["prompt"], async (input, signal) => api("runs", signal, {
      workspaceId, boxId: randomUUID(), prompt: input.prompt, permission: "ask", mode: input.mode ?? "plan",
      primaryRoute: input.primaryRoute, requireTerminalSandbox: input.requireTerminalSandbox,
    })),
    tool("harness_get_run", "Read status, the latest assistant message, and pending request summaries.", { id: runId }, ["id"], async (input, signal) => {
      const run = await scopedRun(input.id, signal);
      const last = [...(run.transcript ?? [])].reverse().find(message => message.role === "assistant");
      const requests = new Map<string, RequestCard>();
      for (const { event } of run.events) if (event.type === "request") requests.set(event.request.id, event.request);
      return { id: run.id, status: run.status, mode: run.mode, model: run.model,
        primaryRoute: run.primaryRoute ?? null, provider: run.metadata?.provider ?? null,
        terminalBackend: run.metadata?.executionPolicy?.terminalBackend ?? null,
        latestAnswer: last?.content?.slice(0, 16000) ?? null,
        steering: (run.steering ?? []).slice(-50).map(({ id, status, queuedAt }) => ({ id, status, queuedAt })),
        pending: [...requests.values()].filter(request => request.status === "pending")
          .map(({ id, kind, title }) => ({ id, kind, title })) };
    }),
    tool("harness_steer_run", "Queue an instruction for an active run in the configured workspace.", {
      id: runId, prompt: { type: "string", minLength: 1, maxLength: 32000 },
    }, ["id", "prompt"], async (input, signal) => {
      await scopedRun(input.id, signal);
      return api(`runs/${input.id}/steer`, signal, { prompt: input.prompt });
    }),
    tool("harness_withdraw_instruction", "Withdraw an instruction that has not reached the model.", {
      id: runId, instructionId: runId,
    }, ["id", "instructionId"], async (input, signal) => {
      await scopedRun(input.id, signal);
      return api(`runs/${input.id}/steer`, signal, { instructionId: input.instructionId }, "DELETE");
    }),
    tool("harness_cancel_run", "Cancel a run in the configured workspace.", { id: runId }, ["id"], async (input, signal) => {
      await scopedRun(input.id, signal);
      return api(`runs/${input.id}/cancel`, signal, {});
    }),
  ];
  const server = new Server({ name: "harness", version: harnessVersion }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools.map(entry => entry.definition) }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    const entry = tools.find(candidate => candidate.definition.name === params.name);
    const input = params.arguments ?? {};
    try {
      if (!entry || !entry.validate(input)) throw new Error("Unknown Harness tool or invalid arguments");
      return { content: [{ type: "text", text: JSON.stringify(await entry.call(input, signal)) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: (error as Error).message.slice(0, 1000) }] };
    }
  });
  const stop = () => { void server.close().catch(() => { process.exitCode = 1; }); };
  server.onclose = () => {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  };
  await server.connect(new StdioServerTransport());
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return 0;
}
