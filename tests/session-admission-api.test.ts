import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createHarnessServer } from "../scripts/serve-harness";
import type { RuntimeFactory } from "../scripts/runtime-contract";

test("HTTP session admission preserves request identity across restart and checks expected heads", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "harness-admission-api-")));
  let executions = 0;
  const factory: RuntimeFactory = (options, checkpoint) => ({
    async run(prompt) {
      executions++;
      await checkpoint?.([...(options.history ?? []), { role: "user", content: prompt }, { role: "assistant", content: "ok" }]);
    },
    async stop() {},
    async respond() {},
  });
  const start = async () => {
    const server = await createHarnessServer({ cwd: directory, env: {}, model: "test", provider: "test" }, directory, factory);
    server.server.listen(0, "127.0.0.1");
    await once(server.server, "listening");
    const base = `http://127.0.0.1:${(server.server.address() as { port: number }).port}/api/harness/`;
    return {
      ...server,
      post: (route: string, input: unknown) => fetch(base + route, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
      }),
      async close() {
        await server.runs.close();
        server.server.close();
        server.server.closeAllConnections();
      },
    };
  };
  let service = await start();
  const wait = async (id: string) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (service.runs.get(id).status === "completed") return;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error("run did not complete");
  };
  try {
    const session = await (await service.post("sessions", { workspaceId: "w" })).json();
    const input = { workspaceId: "w", boxId: "b", permission: "ask", sessionId: session.id,
      prompt: "first", clientRequestId: "request-one", expectedHeadRunId: null };
    const response = await service.post("runs", input);
    assert.equal(response.status, 201);
    const first = await response.json();
    await wait(first.id);
    const repeated = await service.post("runs", { ...input, prompt: "ignored retry payload" });
    assert.equal(repeated.status, 201);
    assert.deepEqual(await repeated.json(), first);
    assert.equal(executions, 1);
    await service.close();
    service = await start();
    assert.deepEqual(await (await service.post("runs", input)).json(), first);
    assert.equal(executions, 1);
    const stale = await service.post("runs", { ...input, clientRequestId: "request-two" });
    assert.equal(stale.status, 400);
    const next = await service.post("runs", { ...input, clientRequestId: "request-two", expectedHeadRunId: first.id, prompt: "second" });
    assert.equal(next.status, 201);
    await wait((await next.json()).id);
    assert.equal(executions, 2);
    for (const patch of [{ clientRequestId: " " }, { clientRequestId: 42 }, { expectedHeadRunId: "bad" },
      { expectedHeadRunId: null, sessionId: undefined }]) {
      assert.equal((await service.post("runs", { ...input, ...patch })).status, 400);
    }
  } finally {
    await service.close();
    await rm(directory, { recursive: true, force: true });
  }
});
