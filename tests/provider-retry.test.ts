import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { compatibleProvider } from "../scripts/kernel/provider";
import { NativeRuntime } from "../scripts/kernel/runtime";
import type { HostEvent } from "../src/domain/protocol";

test("model retries are visible in the runtime and stop on a non-retryable status or cancellation", async () => {
  let attempts = 0;
  let statuses = [500, 429, 200];
  let errorBody: object | undefined;
  const server = createServer((_req, res) => {
    attempts++;
    const status = statuses.shift() ?? 500;
    if (status === 0) {
      res.destroy();
      return;
    }
    res.writeHead(status, { "retry-after": "0", "content-type": "application/json" });
    res.end(JSON.stringify(errorBody ?? { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const { port } = server.address() as { port: number };
    const generate = compatibleProvider({ baseUrl: `http://127.0.0.1:${port}`, model: "test", maxTokens: 100, timeoutMs: 1000 });
    const runtime = new NativeRuntime({ maxSteps: 1, tools: [], generate });
    const events: HostEvent[] = [];
    await runtime.run("test", event => events.push(event), new AbortController().signal);
    const model = events.find(event => event.type === "activity" && event.label === "Model step 1" && event.status === "running");
    assert.ok(model?.type === "activity" && model.spanId);
    const retries = events.filter(event => event.type === "activity" && event.label === "Model retry");
    assert.deepEqual(retries.map(event => event.type === "activity" && [event.parentSpanId, event.detail]), [
      [model.spanId, "Attempt 2 in 0 ms after HTTP 500"],
      [model.spanId, "Attempt 3 in 0 ms after HTTP 429"],
    ]);
    assert.equal(attempts, 3);
    statuses = [400];
    await assert.rejects(generate([], [], new AbortController().signal), /HTTP 400/);
    assert.equal(attempts, 4);
    statuses = [503, 200];
    const abort = new AbortController();
    await assert.rejects(generate([], [], abort.signal, undefined, () => abort.abort()), { name: "AbortError" });
    assert.equal(attempts, 5);
    statuses = [0, 200];
    const connectionRetries: string[] = [];
    await generate([], [], new AbortController().signal, undefined, ({ reason }) => connectionRetries.push(String(reason)));
    assert.deepEqual(connectionRetries, ["connection"]);
    assert.equal(attempts, 7);
    statuses = [429, 401, 403, 404];
    errorBody = { error: { type: "insufficient_quota", message: "PRIVATE_PROVIDER_MESSAGE" } };
    await assert.rejects(generate([], [], new AbortController().signal), (error: Error) => {
      assert.match(error.message, /HTTP 429.*switch to a funded model endpoint/);
      assert.doesNotMatch(error.message, /PRIVATE_PROVIDER_MESSAGE/);
      return true;
    });
    assert.equal(attempts, 8);
    errorBody = undefined;
    for (const expected of [/HTTP 401.*update the configured credential/, /HTTP 403.*check account permissions/,
      /HTTP 404.*check the configured model ID/])
      await assert.rejects(generate([], [], new AbortController().signal), expected);
    assert.equal(attempts, 11);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
