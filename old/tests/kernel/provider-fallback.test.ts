import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createNativeServer } from "../../src/service/app";
import type { NativeConfig } from "../../src/kernel/config";
import { createNativeModelRouting } from "../../src/kernel/routing";

test("named routes use their own per-attempt timeout for primary standby and compaction", async () => {
  const paths: string[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const provider = createServer((req, res) => {
    req.resume();
    paths.push(req.url ?? "");
    const timer = setTimeout(() => {
      timers.delete(timer);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "answer" } }] }));
    }, req.url?.startsWith("/standby") ? 0 : 1300);
    timers.add(timer);
    res.once("close", () => { clearTimeout(timer); timers.delete(timer); });
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  try {
    const baseUrl = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
    const config = {
      cwd: process.cwd(), storage: ".local/tmp", port: 0, model: "fixture", maxSteps: 1,
      baseUrl: baseUrl + "/default", maxTokens: 200, timeoutMs: 3000, maxRetries: 0,
      primaryRoutes: {
        quick: { model: "fixture", modelProtocol: "chat-completions" as const, baseUrl: baseUrl + "/quick",
          timeoutMs: 1000, fallbackProvider: { baseUrl: baseUrl + "/standby" } },
        patient: { model: "fixture", modelProtocol: "chat-completions" as const, baseUrl: baseUrl + "/patient", timeoutMs: 3000 },
      },
    };
    const routing = createNativeModelRouting(config);
    const options = { cwd: config.cwd, env: {}, provider: "chat-completions", model: config.model };
    const history = [{ role: "user" as const, content: "test" }];
    const [ordinary, quick, patient] = await Promise.all([undefined, "quick", "patient"].map(primaryRoute =>
      routing.forRun({ ...options, primaryRoute }).generate(history, [], AbortSignal.timeout(6000))));
    assert.equal(ordinary.content, "answer");
    assert.equal(quick.content, "answer");
    assert.equal(patient.content, "answer");
    await assert.rejects(routing.forRun({ ...options, primaryRoute: "quick" }).compact(history, AbortSignal.timeout(6000)),
      /Model connection failed or timed out/);
    assert.deepEqual(paths.sort(), [
      "/default/chat/completions", "/patient/chat/completions",
      "/quick/chat/completions", "/quick/chat/completions", "/standby/chat/completions",
    ]);
  } finally {
    for (const timer of timers) clearTimeout(timer);
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  }
});

test("native model redirects never reach the redirect target or standby", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const cwd = await mkdtemp(resolve(".local/tmp/redirect-fallback-"));
  const traffic: string[] = [];
  const provider = createServer((req, res) => {
    traffic.push(req.url ?? "");
    req.resume();
    if (req.url === "/primary/chat/completions") {
      res.writeHead(307, { location: "/redirect-target?secret=fixture-location-secret" }).end();
      return;
    }
    res.writeHead(500).end();
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  let service: Awaited<ReturnType<typeof createNativeServer>> | undefined;
  try {
    const endpoint = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
    service = await createNativeServer({
      cwd, storage: resolve(cwd, "state"), port: 0, model: "fixture", baseUrl: endpoint + "/primary",
      apiKey: "fixture-primary-key", fallbackProvider: { baseUrl: endpoint + "/standby" },
      maxSteps: 2, maxTokens: 512, timeoutMs: 2000, maxRetries: 1,
    });
    service.server.listen(0, "127.0.0.1");
    await once(service.server, "listening");
    const base = `http://127.0.0.1:${(service.server.address() as { port: number }).port}/api/harness/runs`;
    const response = await fetch(base, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "w", boxId: "redirect", prompt: "answer", permission: "ask" }) });
    assert.equal(response.status, 201);
    const { id } = await response.json();
    const events = await (await fetch(base + "/" + id + "/events", { signal: AbortSignal.timeout(10000) })).text();
    assert.match(events, /HTTP 307: redirects are not supported/);
    assert.doesNotMatch(events, /fixture-location-secret|fixture-primary-key|redirect-target/);
    assert.equal(service.runs.get(id).status, "failed");
    assert.deepEqual(traffic, ["/primary/chat/completions"]);
  } finally {
    await service?.close();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(cwd, { recursive: true, force: true });
  }
});

test("native primary falls back when the connection closes before response headers", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const cwd = await mkdtemp(resolve(".local/tmp/connection-fallback-"));
  const traffic: string[] = [];
  const provider = createServer((req, res) => {
    traffic.push(req.url ?? "");
    req.resume();
    req.once("end", () => {
      if (req.url === "/primary/chat/completions") {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "standby answer" } }] }));
    });
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  let service: Awaited<ReturnType<typeof createNativeServer>> | undefined;
  try {
    const endpoint = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
    service = await createNativeServer({
      cwd, storage: resolve(cwd, "state"), port: 0, model: "fixture", baseUrl: endpoint + "/primary",
      fallbackProvider: { baseUrl: endpoint + "/standby", cooldownMs: 60000 },
      maxSteps: 2, maxTokens: 512, timeoutMs: 2000, maxRetries: 1,
    });
    service.server.listen(0, "127.0.0.1");
    await once(service.server, "listening");
    const base = `http://127.0.0.1:${(service.server.address() as { port: number }).port}/api/harness/runs`;
    for (const index of [0, 1]) {
      const response = await fetch(base, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "w", boxId: String(index), prompt: "answer", permission: "ask" }) });
      assert.equal(response.status, 201);
      const { id } = await response.json();
      await (await fetch(base + "/" + id + "/events", { signal: AbortSignal.timeout(10000) })).text();
      const completed = service.runs.get(id);
      assert.equal(completed.transcript?.at(-1)?.content, "standby answer");
      const phrase = index === 0 ? "Switching to the configured fallback endpoint after connection failure" : "cooling down after connection failure";
      assert(completed.events.some(({ event }) => event.type === "activity" && event.detail.includes(phrase)));
    }
    assert.deepEqual(traffic, ["/primary/chat/completions", "/primary/chat/completions",
      "/standby/chat/completions", "/standby/chat/completions"]);
  } finally {
    await service?.close();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(cwd, { recursive: true, force: true });
  }
});

test("native primary falls back after transient HTTP exhaustion and can cool down", async (t) => {
  for (const modelProtocol of ["chat-completions", "anthropic-messages", "responses"] as const)
    await exerciseFallback(t, modelProtocol);
});

test("cross-protocol fallback translates completed tool history and preserves request requirements", async () => {
  const tmp = resolve(".local/tmp");
  await mkdir(tmp, { recursive: true });
  const cwd = await mkdtemp(resolve(tmp, "cross-protocol-fallback-"));
  const requests: { path?: string; auth?: string; input: any }[] = [];
  const upstream = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    requests.push({ path: req.url, auth: req.headers.authorization ?? req.headers["x-api-key"] as string | undefined, input });
    if (req.url === "/messages") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(modelEvents("anthropic-messages", "cross-protocol answer")
        .map(event => "data: " + JSON.stringify(event) + "\n\n").join(""));
    } else if (!input.reasoning_effort && !input.response_format && !input.messages.some((message: { role: string }) => message.role === "tool")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: {
        role: "assistant", content: null,
        tool_calls: [{ id: "call_list", type: "function", function: { name: "list", arguments: "{}" } }],
      } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
    } else {
      res.writeHead(503).end();
    }
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  let service: Awaited<ReturnType<typeof createNativeServer>> | undefined;
  try {
    service = await createNativeServer({
      cwd, storage: resolve(cwd, "state"), port: 0, baseUrl, model: "primary", apiKey: "primary-fixture",
      nativeOutputSchema: true, maxTokens: 512, maxTotalTokens: 100, maxSteps: 3, timeoutMs: 3000, maxRetries: 0,
      fallbackProvider: { baseUrl, modelProtocol: "anthropic-messages", model: "standby", apiKey: "standby-fixture" },
      toolPolicy: { read: "ask" },
      primaryRoutes: { restricted: { baseUrl, model: "primary", modelProtocol: "chat-completions", denyTools: ["list"] } },
    });
    service.server.listen(0, "127.0.0.1");
    await once(service.server, "listening");
    const runsUrl = `http://127.0.0.1:${(service.server.address() as { port: number }).port}/api/harness/runs`;
    async function run(boxId: string, settings: object = {}) {
      const res = await fetch(runsUrl, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "qa", boxId, prompt: "List the project", permission: "ask", ...settings }) });
      assert.equal(res.status, 201);
      const { id } = await res.json();
      await (await fetch(runsUrl + "/" + id + "/events", { signal: AbortSignal.timeout(10000) })).text();
      return service!.runs.get(id);
    }
    const completed = await run("ordinary");
    assert.equal(completed.status, "completed");
    assert.equal(completed.transcript?.at(-1)?.content, "cross-protocol answer");
    assert.deepEqual(requests.map(({ path, auth }) => [path, auth]), [
      ["/chat/completions", "Bearer primary-fixture"], ["/chat/completions", "Bearer primary-fixture"], ["/messages", "standby-fixture"],
    ]);
    const standby = requests.at(-1)!.input;
    assert.equal(standby.model, "standby");
    assert.equal(standby.max_tokens, 85);
    assert(standby.messages.some((message: any) => message.content.some((block: any) => block.type === "tool_result" && block.tool_use_id === "call_list")));
    assert(completed.events.some(({ event }) => event.type === "activity" && event.detail.includes("protocol: anthropic-messages")));
    requests.length = 0;
    assert.equal((await run("reasoning", { reasoningEffort: "high" })).status, "failed");
    assert.equal((await run("schema", { outputSchema: { type: "object" } })).status, "failed");
    assert.deepEqual(requests.map(({ path }) => path), ["/chat/completions", "/chat/completions"]);
    requests.length = 0;
    const restricted = await run("restricted", { primaryRoute: "restricted" });
    assert.equal(restricted.metadata?.executionPolicy?.toolPolicy.list, "deny");
    assert.equal(restricted.metadata?.executionPolicy?.toolPolicy.read, "ask");
    assert(restricted.events.some(({ event }) =>
      event.type === "activity" && event.toolName === "list" && event.errorCode === "permission_denied"));
    assert(!completed.events.some(({ event }) =>
      event.type === "activity" && event.toolName === "list" && event.errorCode === "permission_denied"));

  } finally {
    await service?.close();
    upstream.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

function modelEvents(protocol: NonNullable<NativeConfig["modelProtocol"]>, content: string, partial = false, inputTokens = 10, outputTokens = 5) {
  if (protocol === "anthropic-messages") {
    const opening = [
      { type: "message_start", message: { usage: { input_tokens: inputTokens } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: content } },
    ];
    return partial ? opening : [...opening,
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: outputTokens } },
      { type: "message_stop" },
    ];
  }
  if (protocol === "responses") {
    const opening = [{ type: "response.output_text.delta", delta: content }];
    return partial ? opening : [...opening, { type: "response.completed", response: {
      status: "completed",
      usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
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
  let expectedOutputLimit = 200;
  let expectCompaction = false;
  const outputLimitMismatches: { expected: number; actual: unknown }[] = [];
  const traffic: { path?: string; key?: string; model: string; version?: string }[] = [];
  const structuredEfforts: unknown[] = [];
  let namedUnavailable = false;
  const provider = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    const outputLimit = input.max_tokens ?? input.max_output_tokens;
    const expected = expectCompaction ? expectedOutputLimit - Math.ceil(Buffer.byteLength(JSON.stringify({
      messages: [{ role: "system", content: input.system }, ...input.messages.map(({ role, content }: any) => ({
        role, content: content[0].text,
      }))],
      tools: [],
    }), "utf8") / 4) : expectedOutputLimit;
    if (outputLimit !== expected)
      outputLimitMismatches.push({ expected, actual: outputLimit });
    traffic.push({ path: req.url, model: input.model,
      key: (modelProtocol === "anthropic-messages" || req.url?.endsWith("/messages")) && !req.headers.authorization
        ? req.headers["x-api-key"] as string | undefined : req.headers.authorization,
      version: req.headers["anthropic-version"] as string | undefined });
    const prompt = (input.messages ?? input.input).at(-1).content;
    const userText = typeof prompt === "string" ? prompt : prompt[0]?.text;
    const fallbackRequest = req.url === "/fallback" + endpointPath;
    const content = fallbackRequest ? "fallback answer" : primaryRecovered ? "primary recovered" : undefined;
    const inputTokens = userText === "over budget" ? 100 : 10;
    const outputTokens = userText === "over budget" ? 50 : 5;
    if (req.url === "/structured/chat/completions") {
      structuredEfforts.push(input.reasoning_effort);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: {
        role: "assistant", content: input.messages.some((message: { role: string; content: unknown }) =>
          message.role === "user" && message.content === "valid structured result") ? '{"ok":true}' : '{"ok":"invalid"}',
      } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
    } else if ((namedUnavailable && ["/named/messages", "/without-backup/messages"].includes(req.url ?? "")) ||
      (req.url === "/peer/messages" && userText === "unpriced fallback")) {
      res.writeHead(503, { "retry-after": "0" });
      res.end();
    } else if (["/named/messages", "/named-backup/messages", "/peer/messages"].includes(req.url ?? "")) {
      res.writeHead(200, { "content-type": "text/event-stream", "anthropic-ratelimit-requests-limit": "10" });
      res.end(modelEvents("anthropic-messages", "named answer")
        .map(event => "data: " + JSON.stringify(event) + "\n\n").join(""));
    } else if (content && modelProtocol === "chat-completions") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
        usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens } }));
    } else if (content || userText === "partial stream") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(modelEvents(modelProtocol, content ?? "partial", !content, inputTokens, outputTokens)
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
    const config: NativeConfig = {
      cwd, storage: resolve(cwd, "state"), port: 0, model: "fixture-model", modelProtocol,
      baseUrl: endpoint + "/primary", apiKey: "fixture-first",
      fallbackProvider: { baseUrl: endpoint + "/fallback", apiKey: "fixture-second", cooldownMs: 60000, tokenPrice: { input: 2, output: 4 } },
      delegationRoles: { reader: { model: "fixture-model", description: "Read-only review", instructions: "Inspect only." } },
      primaryRoutes: { reviewer: { model: "named-model", modelProtocol: "anthropic-messages", baseUrl: endpoint + "/named",
        apiKey: "fixture-named", tokenPrice: { input: 1, output: 1 }, delegationRoles: ["reader"],
        fallbackProvider: { baseUrl: endpoint + "/named-backup", apiKey: "fixture-named-backup", cooldownMs: 60000, model: "backup-model" } },
        peer: { model: "named-model", modelProtocol: "anthropic-messages", baseUrl: endpoint + "/peer", tokenPrice: { input: 1, output: 1 },
          fallbackProvider: { baseUrl: endpoint + "/peer-backup", model: "unpriced-model" } },
        "without-backup": { model: "named-model", modelProtocol: "anthropic-messages", baseUrl: endpoint + "/without-backup",
          tokenPrice: { input: 1, output: 1 } },
        unpriced: { model: "unpriced-model", modelProtocol, baseUrl: endpoint + "/unpriced" },
        structured: { model: "named-model", modelProtocol: "chat-completions", baseUrl: endpoint + "/structured",
          tokenPrice: { input: 1, output: 1 } } },
      modelPrices: { "fixture-model": { input: 1, output: 1 }, "backup-model": { input: 2, output: 4 } }, maxCostUsd: 0.0001,
      maxSteps: 2, maxTokens: 512, maxTotalTokens: 200, timeoutMs: 2000, maxRetries: 1, compactKeepTurns: 1,
    };
    service = await createNativeServer(config);
    service.server.listen(0, "127.0.0.1");
    await once(service.server, "listening");
    const base = `http://127.0.0.1:${(service.server.address() as { port: number }).port}/api/harness/`;
    if (modelProtocol === "chat-completions") {
      const response = await fetch(base + "models");
      assert.equal(response.status, 200);
      const inventory = await response.json();
      assert.deepEqual(inventory.default, {
        model: "fixture-model", provider: modelProtocol, supportsCostBudget: true, hasFallbackProvider: true,
      });
      assert.deepEqual(inventory.primaryRoutes.find(({ name }: { name: string }) => name === "reviewer"), {
        name: "reviewer", model: "named-model", provider: "anthropic-messages", availableUnderServiceBudget: true,
        supportsCostBudget: true, hasFallbackProvider: true, delegationRoles: ["reader"],
      });
      assert.deepEqual(inventory.primaryRoutes.find(({ name }: { name: string }) => name === "unpriced"), {
        name: "unpriced", model: "unpriced-model", provider: modelProtocol, availableUnderServiceBudget: false,
        supportsCostBudget: false, hasFallbackProvider: false, delegationRoles: [],
      });
      const { stdout } = await promisify(execFile)(process.execPath, [
        "bin/harness.mjs", "models", "--format", "json", "--url", new URL(base).origin,
      ]);
      assert.deepEqual(JSON.parse(stdout), inventory);
      assert(!stdout.includes(endpoint));
      assert(!stdout.includes("fixture-named"));
      assert.deepEqual(traffic, []);
    }
    async function run(prompt: string, primaryRoute?: string, settings?: Record<string, unknown>) {
      const response = await fetch(base + "runs", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "w", boxId: prompt, prompt, permission: "ask", primaryRoute, ...settings }) });
      assert.equal(response.status, 201);
      const { id } = await response.json();
      await (await fetch(base + "runs/" + id + "/events", { signal: AbortSignal.timeout(10000) })).text();
      return service!.runs.get(id);
    }
    function prices(run: ReturnType<NonNullable<typeof service>["runs"]["get"]>) {
      return run.events.flatMap(({ event }) => event.type === "activity" && event.label === "Model cost (USD)"
        ? [JSON.parse(event.detail)] : []);
    }
    let namedRunId: string | undefined;
    let namedGoalId: string | undefined;
    if (modelProtocol === "anthropic-messages") {
      const unsupported = await fetch(base + "runs", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "w", boxId: "unsupported", prompt: "unsupported", permission: "ask",
          primaryRoute: "reviewer", reasoningEffort: "high" }) });
      assert.equal(unsupported.status, 400);
      assert.match(await unsupported.text(), /does not support per-run reasoning effort/);
      assert.equal(traffic.length, 0);
      const outputSchema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
      const settings = { outputSchema, reasoningEffort: "high" };
      assert.equal((await run("valid structured result", "structured", settings)).status, "completed");
      assert.equal((await run("invalid structured result", "structured", settings)).status, "failed");
      assert.deepEqual(structuredEfforts, ["high", "high"]);
      assert.deepEqual(traffic.splice(0).map(entry => entry.path), ["/structured/chat/completions", "/structured/chat/completions"]);
    }
    if (modelProtocol === "chat-completions") {
      const named = await run("named run", "reviewer");
      namedRunId = named.id;
      assert.equal(named.status, "completed");
      assert.equal(named.primaryRoute, "reviewer");
      assert.equal(named.model, "named-model");
      assert.equal(named.metadata?.provider, "anthropic-messages");
      assert.equal(named.transcript?.at(-1)?.content, "named answer");
      assert.deepEqual(traffic.splice(0), [
        { path: "/named/messages", key: "fixture-named", model: "named-model", version: "2023-06-01" },
      ]);
      const nextRequest = (id: string, action: string, body: unknown) =>
        fetch(base + "runs/" + id + "/" + action, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
        });
      const preview = await (await fetch(base + "runs/" + named.id + "/resume")).json();
      assert.equal(preview.eligible, true);
      assert.equal(preview.inheritedModel, "named-model");
      let resumedId = named.id;
      for (const [action, body] of Object.entries({ resume: { prompt: "later" },
        fork: { prompt: "later", messageIndex: 0 }, retry: {}, compact: {} })) {
        expectCompaction = action === "compact";
        const response = await nextRequest(action === "compact" ? resumedId : named.id, action, body);
        assert.equal(response.status, 201, action);
        const { id } = await response.json();
        if (action === "resume") resumedId = id;
        await (await fetch(base + "runs/" + id + "/events", { signal: AbortSignal.timeout(10000) })).text();
        const next = service.runs.get(id);
        assert.equal(next.status, "completed", action);
        assert.equal(next.primaryRoute, "reviewer");
        assert.equal(next.metadata?.provider, "anthropic-messages");
        assert.deepEqual(traffic.splice(0).map(entry => [entry.path, entry.model]), [["/named/messages", "named-model"]]);
      }
      expectCompaction = false;
      assert.match(await (await nextRequest(named.id, "resume", { prompt: "later", model: "different" })).text(), /cannot override the model/);
      const imported = await fetch(base + "runs/import", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ schemaVersion: 1, run: named }),
      });
      assert.equal(imported.status, 201);
      const importedId = (await imported.json()).id;
      for (const [action, body] of Object.entries({ resume: { prompt: "later" },
        fork: { prompt: "later", messageIndex: 0 }, retry: {}, compact: {} }))
        assert.match(await (await nextRequest(importedId, action, body)).text(), /Imported named primary route runs cannot be continued/);
      assert.equal(traffic.length, 0);
      const post = (path: string, body: unknown) => fetch(base + path, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      const createdGoal = await post("goals", {
        primaryRoute: "reviewer", workspaceId: "w", objective: "review project", maxCostUsd: 0.0001, maxTokens: 40,
      });
      assert.equal(createdGoal.status, 201);
      const savedGoal = await createdGoal.json();
      namedGoalId = savedGoal.id;
      assert.deepEqual(savedGoal.primaryRoute, { name: "reviewer", model: "named-model", provider: "anthropic-messages" });
      for (const round of [1, 2]) {
        expectedOutputLimit = round === 1 ? 40 : 25;
        const launched = await post(`goals/${savedGoal.id}/next`, { revision: 1, round, instruction: "inspect" });
        assert.equal(launched.status, 201);
        const { id } = await launched.json();
        await (await fetch(base + "runs/" + id + "/events", { signal: AbortSignal.timeout(10000) })).text();
        assert.equal(service.runs.get(id).status, "completed");
        assert.equal(service.runs.get(id).primaryRoute, "reviewer");
        assert.deepEqual(traffic.splice(0).map(entry => [entry.path, entry.model]), [["/named/messages", "named-model"]]);
      }
      expectedOutputLimit = 200;
      namedUnavailable = true;
      const namedFallback = await run("named failure", "reviewer");
      assert.equal(namedFallback.status, "completed");
      assert.equal(namedFallback.model, "named-model");
      assert.deepEqual(prices(namedFallback), [{ usd: 0.00004, route: "fallback", model: "backup-model" }]);
      assert(namedFallback.events.some(({ event }) => event.type === "activity" && event.label === "Model retry" &&
        event.detail.includes("model: backup-model")));
      assert.deepEqual(traffic.splice(0).map(entry => [entry.path, entry.key, entry.model]), [
        ["/named/messages", "fixture-named", "named-model"],
        ["/named/messages", "fixture-named", "named-model"],
        ["/named-backup/messages", "fixture-named-backup", "backup-model"],
      ]);
      assert.equal((await run("cooled named", "reviewer")).status, "completed");
      assert.deepEqual(traffic.splice(0).map(entry => entry.path), ["/named-backup/messages"]);
      assert.equal((await run("isolated peer", "peer")).status, "completed");
      assert.deepEqual(traffic.splice(0).map(entry => entry.path), ["/peer/messages"]);
      assert.equal((await run("unpriced fallback", "peer")).status, "failed");
      assert.deepEqual(traffic.splice(0).map(entry => entry.path), ["/peer/messages", "/peer/messages"]);
      assert.equal((await run("unconfigured backup", "without-backup")).status, "failed");
      assert.deepEqual(traffic.splice(0).map(entry => entry.path), ["/without-backup/messages", "/without-backup/messages"]);
      const status = await (await fetch(base + "status")).json();
      assert.deepEqual(status.modelAdmission.providerLimits.filter((limit: any) => limit.primaryRoute === "reviewer")
        .map((limit: any) => limit.route).sort(), ["fallback", "named-primary"]);
      assert(status.modelAdmission.providerLimits.some((limit: any) => limit.primaryRoute === "peer" && limit.route === "named-primary"));
    }
    for (const prompt of ["auth", "quota", "partial stream"]) {
      assert.equal((await run(prompt)).status, "failed");
      assert.deepEqual(traffic.splice(0).map(entry => entry.path), ["/primary" + endpointPath]);
    }
    const completed = await run("temporary failure");
    assert.equal(completed.status, "completed");
    assert.equal(completed.transcript?.at(-1)?.content, "fallback answer");
    assert(completed.events.some(({ event }) => event.type === "activity" && /fallback endpoint after HTTP 503/.test(event.detail)));
    assert.deepEqual(prices(completed), [{ usd: 0.00004, route: "fallback" }]);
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
    assert.deepEqual(prices(cooled), [{ usd: 0.00004, route: "fallback" }]);
    const capped = await run("over budget");
    assert.equal(capped.status, "failed");
    assert.deepEqual(prices(capped), [{ usd: 0.0004, route: "fallback" }]);
    assert(capped.events.some(({ event }) => event.type === "error" && /cost budget reached/i.test(event.message)));
    assert.deepEqual(traffic.splice(0).map(entry => entry.path), ["/fallback" + endpointPath]);
    elapsed = 60001;
    const returned = await run("after cooldown");
    assert.equal(returned.transcript?.at(-1)?.content, "primary recovered");
    assert.deepEqual(prices(returned), [{ usd: 0.000015 }]);
    assert.deepEqual(traffic.splice(0).map(entry => entry.path), ["/primary" + endpointPath]);
    if (modelProtocol === "responses") {
      const goalResponse = await fetch(base + "goals", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "w", objective: "minimum output cap", maxTokens: 15 }) });
      assert.equal(goalResponse.status, 201);
      const goal = await goalResponse.json();
      const launched = await fetch(base + `goals/${goal.id}/next`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ revision: 1, round: 1, instruction: "do not exceed budget" }) });
      assert.equal(launched.status, 201);
      const { id } = await launched.json();
      await (await fetch(base + "runs/" + id + "/events", { signal: AbortSignal.timeout(10000) })).text();
      const blocked = service.runs.get(id);
      assert.equal(blocked.status, "failed");
      assert(blocked.events.some(({ event }) => event.type === "error" && /minimum of 16 output tokens/.test(event.message)));
      assert.equal(traffic.length, 0);
    }
    assert.deepEqual(outputLimitMismatches, []);
    if (namedRunId) {
      await service.close();
      service = await createNativeServer({
        ...config,
        primaryRoutes: { reviewer: { ...config.primaryRoutes!.reviewer, model: "replacement-model" } },
      });
      service.server.listen(0, "127.0.0.1");
      await once(service.server, "listening");
      const changedBase = `http://127.0.0.1:${(service.server.address() as { port: number }).port}/api/harness/runs/`;
      const response = await fetch(changedBase + namedRunId + "/resume", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "later" }),
      });
      assert.match(await response.text(), /model or protocol changed/);
      const goalResponse = await fetch(new URL(`../goals/${namedGoalId}/next`, changedBase), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ revision: 1, round: 3, instruction: "continue" }),
      });
      assert.match(await goalResponse.text(), /model or protocol changed/);
      assert.equal(traffic.length, 0);
    }
  } finally {
    mockedClock.mock.restore();
    await service?.close();
    provider.close();
    provider.closeAllConnections();
    assert(cwd.startsWith(tmp + sep));
    await rm(cwd, { recursive: true, force: true });
  }
}
