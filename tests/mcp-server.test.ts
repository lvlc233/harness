import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { once } from "node:events";
import { createHarnessServer } from "../scripts/serve-harness";
import { NativeRuntime } from "../scripts/kernel/runtime";

test("MCP stdio server launches and inspects workspace runs without crossing the workspace boundary", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const cwd = await mkdtemp(resolve(".local/tmp/mcp-service-"));
  let release: () => void = () => {};
  let entered: () => void = () => {};
  const waitingForEvent = new Promise<void>(resolve => { release = resolve; });
  const initialInference = new Promise<void>(resolve => { entered = resolve; });
  const service = await createHarnessServer({
    cwd, provider: "fixture", model: "fixture", env: {}, supportsSteering: true,
    executionPolicy: { mode: "execute", osSandbox: false, terminalBackend: "docker", toolPolicy: {} },
    primaryRoutes: { review: { model: "review-model", provider: "anthropic-messages", priced: true } },
  }, resolve(cwd, "state"),
    (options, checkpoint) => new NativeRuntime({
      maxSteps: 2, tools: [], mode: options.executionPolicy?.mode, checkpoint,
      async generate(messages, _tools, signal) {
        const prompt = messages.find(message => message.role === "user" && message.origin !== "host")?.content;
        if (prompt === "wait") {
          signal.throwIfAborted();
          await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        }
        if (prompt === "wait for external event") {
          if (!messages.some(message => message.role === "assistant")) {
            entered();
            await waitingForEvent;
            return { role: "assistant", content: "initial result" };
          }
          assert.equal(messages.at(-1)?.content, "CI is green");
          assert(!messages.some(message => message.content === "withdraw me"));
          return { role: "assistant", content: "event received" };
        }
        return { role: "assistant", content: options.executionPolicy?.mode + " result" };
      },
    }));
  service.server.listen(0, "127.0.0.1");
  await once(service.server, "listening");
  const origin = `http://127.0.0.1:${(service.server.address() as { port: number }).port}`;
  const client = new Client({ name: "test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [resolve("bin/harness.mjs"), "mcp-serve", "--workspace", "allowed", "--url", origin],
      stderr: "pipe",
    }), { timeout: 10000 });
    assert((await client.listTools()).tools.some(tool => tool.name === "harness_list_models"));
    const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
    const value = (response: Awaited<ReturnType<typeof call>>) => {
      assert.notEqual(response.isError, true);
      assert(Array.isArray(response.content));
      return JSON.parse(response.content[0].text);
    };
    const models = value(await call("harness_list_models"));
    assert.deepEqual(models, await (await fetch(origin + "/api/harness/models")).json());
    assert.equal(models.primaryRoutes[0].name, "review");
    assert.equal((await call("harness_start_run", { prompt: "invalid", primaryRoute: "missing" })).isError, true);
    const { id } = value(await call("harness_start_run", { prompt: "inspect", primaryRoute: "review", requireTerminalSandbox: true }));
    const events = (runId: string) => fetch(origin + "/api/harness/runs/" + runId + "/events", { signal: AbortSignal.timeout(5000) }).then(res => res.text());
    await events(id);
    const view = value(await call("harness_get_run", { id }));
    assert.equal(view.status, "completed");
    assert.equal(view.latestAnswer, "plan result");
    assert.equal(view.primaryRoute, "review");
    assert.equal(view.model, "review-model");
    assert.equal(view.provider, "anthropic-messages");
    assert.equal(view.terminalBackend, "docker");
    assert.equal(service.runs.get(id).permission, "ask");
    const other = await service.runs.create({ workspaceId: "other", boxId: "other", prompt: "unrelated", cwd, permission: "ask" });
    assert.equal((await call("harness_get_run", { id: other.id })).isError, true);
    assert.equal((await call("harness_cancel_run", { id: other.id })).isError, true);
    assert.equal((await call("harness_steer_run", { id: other.id, prompt: "cross project" })).isError, true);
    assert.deepEqual(value(await call("harness_list_runs")).runs.map((run: { id: string }) => run.id), [id]);
    const waiting = value(await call("harness_start_run", { prompt: "wait", mode: "execute" }));
    value(await call("harness_cancel_run", { id: waiting.id }));
    await events(waiting.id);
    assert.equal(service.runs.get(waiting.id).status, "stopped");
    const eventRun = value(await call("harness_start_run", { prompt: "wait for external event", mode: "execute" }));
    await initialInference;
    const discard = value(await call("harness_steer_run", { id: eventRun.id, prompt: "withdraw me" }));
    const deliver = value(await call("harness_steer_run", { id: eventRun.id, prompt: "CI is green" }));
    assert.equal(value(await call("harness_withdraw_instruction", { id: eventRun.id, instructionId: discard.id })).status, "withdrawn");
    release();
    await events(eventRun.id);
    const result = value(await call("harness_get_run", { id: eventRun.id }));
    assert.equal(result.latestAnswer, "event received");
    assert.equal(result.steering.find((item: { id: string }) => item.id === deliver.id).status, "delivered");
  } finally {
    release();
    await client.close();
    service.server.close();
    service.server.closeAllConnections();
    await service.runs.close();
    assert(cwd.startsWith(resolve(".local/tmp") + sep));
    await rm(cwd, { recursive: true, force: true });
  }
});
