import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { once } from "node:events";
import { createNativeServer } from "../scripts/serve-native";

test("native primary falls back after transient HTTP exhaustion and can cool down", async (t) => {
  const clock = performance.now.bind(performance);
  let primaryRecovered = false;
  let elapsed = 0;
  t.mock.method(performance, "now", () => clock() + elapsed);
  const tmp = resolve(".local/tmp");
  await mkdir(tmp, { recursive: true });
  const cwd = await mkdtemp(resolve(tmp, "provider-fallback-"));
  const traffic: { path?: string; key?: string; model: string }[] = [];
  const provider = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    traffic.push({ path: req.url, key: req.headers.authorization, model: input.model });
    const prompt = input.messages.at(-1).content;
    if (req.url === "/fallback/chat/completions") {
      res.writeHead(200, { "content-type": "application/json", "x-ratelimit-remaining-requests": "9" });
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "fallback answer" } }] }));
    } else if (primaryRecovered) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "primary recovered" } }] }));
    } else if (prompt === "partial stream") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n');
    } else {
      res.writeHead(prompt === "quota" ? 429 : prompt === "auth" ? 401 : 503,
        { "content-type": "application/json", "retry-after": "0" });
      res.end(JSON.stringify({ error: { code: prompt === "quota" ? "insufficient_quota" : "fixture" } }));
    }
  });
  let service: Awaited<ReturnType<typeof createNativeServer>> | undefined;
  try {
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const endpoint = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
    service = await createNativeServer({
      cwd, storage: resolve(cwd, "state"), port: 0, model: "fixture-model",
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
      assert.deepEqual(traffic.splice(0).map(entry => entry.path), ["/primary/chat/completions"]);
    }
    const completed = await run("temporary failure");
    assert.equal(completed.status, "completed");
    assert.equal(completed.transcript?.at(-1)?.content, "fallback answer");
    assert(completed.events.some(({ event }) => event.type === "activity" && /fallback endpoint after HTTP 503/.test(event.detail)));
    assert.deepEqual(traffic.splice(0), [
      { path: "/primary/chat/completions", key: "Bearer fixture-first", model: "fixture-model" },
      { path: "/primary/chat/completions", key: "Bearer fixture-first", model: "fixture-model" },
      { path: "/fallback/chat/completions", key: "Bearer fixture-second", model: "fixture-model" },
    ]);
    primaryRecovered = true;
    const cooled = await run("during cooldown");
    assert.equal(cooled.transcript?.at(-1)?.content, "fallback answer");
    assert(cooled.events.some(({ event }) => event.type === "activity" && /primary is cooling down after HTTP 503/.test(event.detail)));
    assert.deepEqual(traffic.splice(0).map(entry => entry.path), ["/fallback/chat/completions"]);
    elapsed = 60001;
    assert.equal((await run("after cooldown")).transcript?.at(-1)?.content, "primary recovered");
    assert.deepEqual(traffic.splice(0).map(entry => entry.path), ["/primary/chat/completions"]);
  } finally {
    await service?.close();
    provider.close();
    provider.closeAllConnections();
    assert(cwd.startsWith(tmp + sep));
    await rm(cwd, { recursive: true, force: true });
  }
});
