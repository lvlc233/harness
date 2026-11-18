import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createHarnessServer } from "../scripts/serve-harness";
import type { RuntimeFactory } from "../scripts/runtime-contract";

test("HTTP session operations admit a keyed request once across concurrency and restart", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "harness-operation-admission-")));
  let executions = 0;
  const factory: RuntimeFactory = (options, checkpoint) => ({
    async run(prompt) {
      executions++;
      await checkpoint?.([...(options.history ?? []), { role: "user", content: prompt }, { role: "assistant", content: "answer" }]);
    }, async stop() {}, async respond() {},
  });
  const start = async () => {
    const server = await createHarnessServer({ cwd: directory, env: {}, model: "test", provider: "test", supportsCompaction: true }, directory, factory);
    server.server.listen(0, "127.0.0.1");
    await once(server.server, "listening");
    const base = `http://127.0.0.1:${(server.server.address() as { port: number }).port}/api/harness/`;
    return {
      ...server,
      post: (route: string, input?: unknown) => fetch(base + route, {
        method: "POST", ...(input === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(input) }),
      }),
      async close() { await server.runs.close(); server.server.close(); server.server.closeAllConnections(); },
    };
  };
  let service = await start();
  const wait = async (id: string) => {
    for (let i = 0; i < 200; i++) {
      if (service.runs.eventBatch(id, 0).terminal) return;
      await new Promise(done => setTimeout(done, 5));
    }
    throw new Error("Run did not finish");
  };
  const admitted: { route: string; input: Record<string, unknown>; id: string; source: string; operation: string }[] = [];
  const seed = { workspaceId: "w", boxId: "b", permission: "ask", prompt: "seed" };
  try {
    for (const operation of ["resume", "fork", "retry", "compact"]) {
      const sourceResponse = await service.post("runs", seed);
      assert.equal(sourceResponse.status, 201);
      const source = (await sourceResponse.json()).id;
      await wait(source);
      const route = `runs/${source}/${operation}`;
      const input = { clientRequestId: `operation-${operation}`, prompt: "continue", messageIndex: 0 };
      const responses = await Promise.all([service.post(route, input), service.post(route, input)]);
      assert.deepEqual(responses.map(response => response.status), [201, 201]);
      const values = await Promise.all(responses.map(response => response.json()));
      assert.equal(values[0].id, values[1].id);
      await wait(values[0].id);
      admitted.push({ route, input, source, operation, id: values[0].id });
      console.log(`${operation} concurrent admission returned one run ${values[0].id}`);
    }
    assert.equal(executions, 8);
    await service.close(); service = await start();
    for (const entry of admitted) {
      const response = await service.post(entry.route, { ...entry.input, prompt: "changed retry payload", messageIndex: -1 });
      assert.equal(response.status, 201);
      assert.equal((await response.json()).id, entry.id);
      const otherSource = admitted.find(candidate => candidate.source !== entry.source)!;
      const conflict = await service.post(`runs/${otherSource.source}/${entry.operation}`, entry.input);
      assert.equal(conflict.status, 400);
      assert.match((await conflict.json()).error, /another operation or source run/);
      assert.equal((await service.post(entry.route, { ...entry.input, clientRequestId: " " })).status, 400);
      console.log(`${entry.operation} restart replay returned ${entry.id}; different source rejected`);
    }
    assert.equal(executions, 8);
    const differentOperation = await service.post(`runs/${admitted[0].source}/retry`, admitted[0].input);
    assert.equal(differentOperation.status, 400);
    const ordinary = await service.post("runs", { ...seed, clientRequestId: admitted[0].input.clientRequestId });
    assert.equal(ordinary.status, 400);
    const imported = await service.runs.importRecord({ schemaVersion: 1, run: service.runs.get(admitted[0].id) });
    assert.equal(imported.clientRequestId, undefined);
    assert.equal(imported.clientRequestOperation, undefined);
    const oldRetry = await service.post(`runs/${admitted[0].source}/retry`);
    assert.equal(oldRetry.status, 201);
    await wait((await oldRetry.json()).id);
    console.log("unkeyed legacy retry remains available; imported archives carry no request identity");
  } finally { await service.close(); await rm(directory, { recursive: true, force: true }); }
});
