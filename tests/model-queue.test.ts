import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { once, EventEmitter } from "node:events";
import { ModelQueue, ModelRateWindow } from "../scripts/kernel/model-queue";
import { compatibleProvider } from "../scripts/kernel/provider";
import { providerLimits } from "../scripts/kernel/provider-limits";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNativeServer } from "../scripts/serve-native";

test("named route admission leaves global slots available and releases them on cancellation", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "harness-route-queue-"));
  const received = new Map<string, ServerResponse>();
  const provider = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { messages } = JSON.parse(body);
    received.set(messages.findLast((message: { role: string }) => message.role === "user").content, res);
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const baseUrl = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
  let service: Awaited<ReturnType<typeof createNativeServer>> | undefined;
  try {
    service = await createNativeServer({
      cwd, storage: join(cwd, "state"), port: 0, baseUrl, model: "default",
      maxConcurrentModelRequests: 2, maxConcurrentRuns: 4, maxTokens: 100, timeoutMs: 10000, maxSteps: 2,
      primaryRoutes: {
        limited: { baseUrl, model: "limited", modelProtocol: "chat-completions", maxConcurrentModelRequests: 1 },
        other: { baseUrl, model: "other", modelProtocol: "chat-completions" },
      },
    });
    service.server.listen(0, "127.0.0.1");
    await once(service.server, "listening");
    const origin = `http://127.0.0.1:${(service.server.address() as { port: number }).port}/api/harness`;
    const status = async () => (await (await fetch(origin + "/status")).json()).modelAdmission;
    const runs = service.runs;
    const start = (prompt: string, primaryRoute?: string) => runs.create({
      cwd, workspaceId: "test", boxId: prompt, prompt, primaryRoute, permission: "ask",
    });
    const waitUntil = async (check: () => boolean | Promise<boolean>) => {
      const deadline = Date.now() + 5000;
      while (!await check()) {
        assert(Date.now() < deadline, "Timed out waiting for model admission");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    };
    const reply = (prompt: string) => received.get(prompt)!.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "done" } }] }));

    const first = await start("first", "limited");
    await waitUntil(() => received.has("first"));
    const next = await start("next", "limited");
    await waitUntil(async () => (await status()).primaryRouteConcurrency.limited.waiting === 1);
    await start("other", "other");
    await waitUntil(() => received.has("other"));
    const last = await start("last");
    await waitUntil(async () => (await status()).concurrency.waiting === 1);
    assert.deepEqual([...received.keys()], ["first", "other"]);
    assert.deepEqual((await status()).concurrency, { limit: 2, active: 2, waiting: 1 });
    assert.deepEqual((await status()).primaryRouteConcurrency, { limited: { limit: 1, active: 1, waiting: 1 } });

    await runs.cancel(first.id);
    await waitUntil(() => received.has("last"));
    assert(!received.has("next"));
    reply("other");
    await waitUntil(() => received.has("next"));
    reply("last");
    reply("next");
    await waitUntil(() => [last, next].every(run => runs.get(run.id).status === "completed"));
    assert.equal((await status()).primaryRouteConcurrency.limited.active, 0);
  } finally {
    await service?.close();
    provider.close();
    provider.closeAllConnections();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("provider limit snapshots normalize Anthropic reset times and omit invalid fields", () => {
  const observedAt = Date.parse("2026-11-06T00:00:00Z");
  assert.equal(providerLimits(new Headers(), observedAt), undefined);
  const headers = new Headers({
    "anthropic-ratelimit-input-tokens-limit": "10000",
    "anthropic-ratelimit-input-tokens-remaining": "0",
    "anthropic-ratelimit-input-tokens-reset": "2026-11-06T00:00:01Z",
    "anthropic-ratelimit-output-tokens-remaining": "-1",
    "anthropic-ratelimit-output-tokens-reset": "unknown",
  });
  assert.deepEqual(providerLimits(headers, observedAt), { observedAt,
    buckets: [{ resource: "input-tokens", limit: 10000, remaining: 0, resetAt: observedAt + 1000 }] });
});

test("model admission queues FIFO and cancellation keeps queued work off the wire", async () => {
  const arrived = new EventEmitter();
  const requests: string[] = [];
  let release: () => void = () => {};
  const hold = new Promise<void>(resolve => { release = resolve; });
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const prompt = JSON.parse(body).messages[0].content;
    requests.push(prompt);
    arrived.emit("request");
    if (prompt === "first") await hold;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: prompt } }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const queue = new ModelQueue(1);
    const generate = compatibleProvider({
      model: "fixture", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      timeoutMs: 5000, maxTokens: 100, maxRetries: 0,
    });
    const active = new AbortController().signal;
    const run = (prompt: string, signal = active) => queue.run(signal, () => generate([{ role: "user", content: prompt }], [], signal));
    const received = once(arrived, "request", { signal: AbortSignal.timeout(3000) });
    const first = run("first");
    await received;
    const cancel = new AbortController();
    const withdrawn = run("withdrawn", cancel.signal);
    const second = run("second");
    const third = run("third");
    cancel.abort();
    await assert.rejects(withdrawn, { name: "AbortError" });
    assert.deepEqual(requests, ["first"]);
    assert.deepEqual(queue.status(), { limit: 1, active: 1, waiting: 2 });
    release();
    assert.deepEqual((await Promise.all([first, second, third])).map(message => message.content), ["first", "second", "third"]);
    assert.deepEqual(requests, ["first", "second", "third"]);
    assert.deepEqual(queue.status(), { limit: 1, active: 0, waiting: 0 });
  } finally {
    release();
    server.close();
    server.closeAllConnections();
  }
});

test("provider retries reserve a fresh rate-window slot", async () => {
  let attempts = 0;
  const server = createServer((_req, res) => {
    if (++attempts === 1) {
      res.writeHead(429, { "retry-after": "0" }).end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "done" } }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const rate = new ModelRateWindow(1, 80);
    const admitted: number[] = [];
    const generate = compatibleProvider({
      model: "fixture", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      maxTokens: 100, timeoutMs: 2000, maxRetries: 1,
      async beforeRequest(signal) { await rate.admit(signal); admitted.push(performance.now()); },
    });
    const result = await generate([{ role: "user", content: "test" }], [], AbortSignal.timeout(4000));
    assert.equal(result.content, "done");
    assert.equal(attempts, 2);
    assert.equal(admitted.length, 2);
    assert(admitted[1] - admitted[0] >= 75);
    const cancelled = new AbortController();
    const pending = generate([], [], cancelled.signal);
    cancelled.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(attempts, 2);
    const exhausted = new ModelRateWindow(1);
    await exhausted.admit(new AbortController().signal);
    const status = exhausted.status();
    assert.equal(status.remaining, 0);
    assert(status.nextSlotInMs > 0 && status.nextSlotInMs <= status.windowMs);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
