import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { once } from "node:events";
import { createNativeServer, type NativeConfig } from "../scripts/serve-native";

test("native primary falls back after transient HTTP exhaustion and can cool down", async (t) => {
  for (const modelProtocol of ["chat-completions", "anthropic-messages", "responses"] as const)
    await exerciseFallback(t, modelProtocol);
});

function modelEvents(protocol: NonNullable<NativeConfig["modelProtocol"]>, content: string, partial = false) {
  if (protocol === "anthropic-messages") {
    const opening = [
      { type: "message_start", message: {} },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: content } },
    ];
    return partial ? opening : [...opening,
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" } },
      { type: "message_stop" },
    ];
  }
  if (protocol === "responses") {
    const opening = [{ type: "response.output_text.delta", delta: content }];
    return partial ? opening : [...opening, { type: "response.completed", response: {
      status: "completed",
      output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: content }] }],
    } }];
  }
  return [{ choices: [{ index: 0, delta: { content } }] }];
}

async function exerciseFallback(t: TestContext, modelProtocol: NonNullable<NativeConfig["modelProtocol"]>) {
  const clock = performance.now.bind(performance);
  let primaryRecovered = false;
  let elapsed = 0;
  const mockedClock = t.mock.method(performance, "now", () => clock() + elapsed);
  const tmp = resolve(".local/tmp");
  await mkdir(tmp, { recursive: true });
  const cwd = await mkdtemp(resolve(tmp, "provider-fallback-"));
  const endpointPath = modelProtocol === "chat-completions" ? "/chat/completions" :
    modelProtocol === "anthropic-messages" ? "/messages" : "/responses";
  const traffic: { path?: string; key?: string; model: string; version?: string }[] = [];
  const provider = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    traffic.push({ path: req.url, model: input.model,
      key: modelProtocol === "anthropic-messages" && !req.headers.authorization
        ? req.headers["x-api-key"] as string | undefined : req.headers.authorization,
      version: req.headers["anthropic-version"] as string | undefined });
    const prompt = (input.messages ?? input.input).at(-1).content;
    const userText = typeof prompt === "string" ? prompt : prompt[0]?.text;
    const fallbackRequest = req.url === "/fallback" + endpointPath;
    const content = fallbackRequest ? "fallback answer" : primaryRecovered ? "primary recovered" : undefined;
    if (content && modelProtocol === "chat-completions") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content } }] }));
    } else if (content || userText === "partial stream") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(modelEvents(modelProtocol, content ?? "partial", !content)
        .map(event => "data: " + JSON.stringify(event) + "\n\n").join(""));
    } else {
      res.writeHead(userText === "quota" ? 429 : userText === "auth" ? 401 : 503,
        { "content-type": "application/json", "retry-after": "0" });
      res.end(JSON.stringify({ error: { code: userText === "quota" ? "insufficient_quota" : "fixture" } }));
    }
  });
  let service: Awaited<ReturnType<typeof createNativeServer>> | undefined;
  try {
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const endpoint = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
    service = await createNativeServer({
      cwd, storage: resolve(cwd, "state"), port: 0, model: "fixture-model", modelProtocol,
      baseUrl: endpoint + "/primary", apiKey: "fixture-first",
      fallbackProvider: { baseUrl: endpoint + "/fallback", apiKey: "fixture-second", cooldownMs: 60000 },
      maxSteps: 2, maxTokens: 512, timeoutMs: 2000, maxRetries: 1,
    });
    service.server.listen(0, "127.0.0.1");
    await once(service.server, "listening");
    const base = `http://127.0.0.1:${(service.server.address() as { port: number }).port}/api/harness/`;
    async function run(prompt: string) {
      const response = await fetch(base + "runs", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "w", boxId: prompt, prompt, permission: "ask" }) });
      assert.equal(response.status, 201);
      const { id } = await response.json();
      await (await fetch(base + "runs/" + id + "/events", { signal: AbortSignal.timeout(10000) })).text();
      return service!.runs.get(id);
    }
    for (const prompt of ["auth", "quota", "partial stream"]) {
      assert.equal((await run(prompt)).status, "failed");
      assert.deepEqual(traffic.splice(0).map(entry => entry.path), ["/primary" + endpointPath]);
    }
    const completed = await run("temporary failure");
    assert.equal(completed.status, "completed");
    assert.equal(completed.transcript?.at(-1)?.content, "fallback answer");
    assert(completed.events.some(({ event }) => event.type === "activity" && /fallback endpoint after HTTP 503/.test(event.detail)));
    const credentialPrefix = modelProtocol === "anthropic-messages" ? "" : "Bearer ";
    const version = modelProtocol === "anthropic-messages" ? "2023-06-01" : undefined;
    assert.deepEqual(traffic.splice(0), [
      { path: "/primary" + endpointPath, key: credentialPrefix + "fixture-first", model: "fixture-model", version },
      { path: "/primary" + endpointPath, key: credentialPrefix + "fixture-first", model: "fixture-model", version },
      { path: "/fallback" + endpointPath, key: credentialPrefix + "fixture-second", model: "fixture-model", version },
    ]);
    primaryRecovered = true;
    const cooled = await run("during cooldown");
    assert.equal(cooled.transcript?.at(-1)?.content, "fallback answer");
    assert(cooled.events.some(({ event }) => event.type === "activity" && /primary is cooling down after HTTP 503/.test(event.detail)));
    assert.deepEqual(traffic.splice(0).map(entry => entry.path), ["/fallback" + endpointPath]);
    elapsed = 60001;
    assert.equal((await run("after cooldown")).transcript?.at(-1)?.content, "primary recovered");
    assert.deepEqual(traffic.splice(0).map(entry => entry.path), ["/primary" + endpointPath]);
  } finally {
    mockedClock.mock.restore();
    await service?.close();
    provider.close();
    provider.closeAllConnections();
    assert(cwd.startsWith(tmp + sep));
    await rm(cwd, { recursive: true, force: true });
  }
}
