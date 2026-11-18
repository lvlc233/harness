import { test } from "node:test";
import assert from "node:assert/strict";
import { estimateTokenUsage, NativeRuntime, type KernelMessage } from "../scripts/kernel/runtime";
import { createServer } from "node:http";
import { once } from "node:events";
import { createNativeModelRouting } from "../scripts/native-model-routing";

const withoutIdentity = (messages: KernelMessage[]) => messages.map(({ messageId: _messageId, createdAt: _createdAt, sourceRunId: _sourceRunId, ...message }) => {
  if (message.compactedContext) {
    const { firstKeptMessageId: _firstKeptMessageId, ...legacyBoundary } = message.compactedContext;
    return { ...message, compactedContext: legacyBoundary };
  }
  return message;
});

test("named output caps apply to generation standby and summaries independently of the default route", async () => {
  const requests: { path: string; cap: number }[] = [];
  const provider = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    requests.push({ path: req.url ?? "", cap: input.max_tokens });
    if (req.url?.startsWith("/named")) { res.writeHead(503).end(); return; }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "summary" } }] }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  try {
    const baseUrl = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
    const config = {
      cwd: process.cwd(), storage: ".local/tmp", port: 0, model: "fixture", maxSteps: 1,
      baseUrl: baseUrl + "/default", maxTokens: 200, timeoutMs: 2000, maxRetries: 0,
      primaryRoutes: { brief: { model: "fixture", modelProtocol: "chat-completions" as const, baseUrl: baseUrl + "/named",
        maxTokens: 40, fallbackProvider: { baseUrl: baseUrl + "/standby" } },
        summary: { model: "fixture", modelProtocol: "chat-completions" as const, baseUrl: baseUrl + "/summary", maxTokens: 40 } },
    };
    const options = { cwd: config.cwd, env: {}, provider: "chat-completions", model: config.model };
    const routing = createNativeModelRouting(config);
    const history: KernelMessage[] = [{ role: "user", content: "history" }];
    await routing.forRun(options).generate(history, [], AbortSignal.timeout(5000));
    await routing.forRun({ ...options, primaryRoute: "brief" }).generate(history, [], AbortSignal.timeout(5000));
    const summary = routing.forRun({ ...options, primaryRoute: "summary" });
    await summary.compact(history, AbortSignal.timeout(5000));
    await summary.generate(history, [], AbortSignal.timeout(5000), undefined, undefined, undefined, 7);
    const overridden = createNativeModelRouting({ ...config, compactionMaxTokens: 20 }).forRun({ ...options, primaryRoute: "summary" });
    await overridden.compact(history, AbortSignal.timeout(5000));
    assert.deepEqual(requests, [
      { path: "/default/chat/completions", cap: 200 }, { path: "/named/chat/completions", cap: 40 },
      { path: "/standby/chat/completions", cap: 40 }, { path: "/summary/chat/completions", cap: 40 },
      { path: "/summary/chat/completions", cap: 7 }, { path: "/summary/chat/completions", cap: 20 },
    ]);
    const responses = createNativeModelRouting({ ...config, primaryRoutes: {
      tiny: { model: "fixture", modelProtocol: "responses", baseUrl, maxTokens: 15 },
    } }).forRun({ ...options, primaryRoute: "tiny" });
    await assert.rejects(responses.generate(history, [], AbortSignal.timeout(5000)), /minimum of 16 output tokens/);
    assert.equal(requests.length, 6);
  } finally {
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  }
});

test("compaction uses its own smaller input window while ordinary generation retains its budget", async () => {
  const requests: KernelMessage[][] = [];
  const provider = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body).messages);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "summary" } }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  try {
    const config = {
      cwd: process.cwd(), storage: ".local/tmp", port: 0, model: "fixture", maxSteps: 1,
      baseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}`,
      maxTokens: 200, timeoutMs: 2000, maxContextChars: 10000, compactionMaxContextChars: 1000,
    };
    const history: KernelMessage[] = Array.from({ length: 5 }, (_, index) => ({
      role: "user", content: index + ": " + "x".repeat(290),
    }));
    const run = createNativeModelRouting(config).forRun({
      cwd: config.cwd, env: {}, provider: "chat-completions", model: config.model,
    });
    await run.generate(history, [], AbortSignal.timeout(5000));
    assert(JSON.stringify(requests[0]).length > config.compactionMaxContextChars);
    assert(JSON.stringify(requests[0]).length < config.maxContextChars);
    let tokens = 0;
    await run.compact(history, AbortSignal.timeout(5000), undefined, undefined, ({ usage }) => {
      tokens += usage?.totalTokens ?? 0;
      return undefined;
    });
    const batches = requests.slice(1);
    assert(batches.length > 1);
    assert(batches.every(messages => JSON.stringify(messages).length <= config.compactionMaxContextChars));
    assert.deepEqual(batches.flatMap(messages => JSON.parse(messages[1].content ?? "[]") as KernelMessage[])
      .filter(message => message.origin !== "host"), history);
    assert.equal(tokens, batches.length * 12);
    assert.throws(() => createNativeModelRouting({ ...config, compactionMaxContextChars: 999 }), /Invalid compactionMaxContextChars/);
  } finally {
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  }
});

test("summary output limits are independent of generation and remaining batch budgets", async () => {
  const requests: { max_tokens: number; messages: KernelMessage[] }[] = [];
  const provider = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "summary" } }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  try {
    const config = {
      cwd: process.cwd(), storage: ".local/tmp", port: 0, model: "fixture", maxSteps: 1,
      baseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}`,
      maxTokens: 200, compactionMaxTokens: 30, timeoutMs: 2000,
    };
    const options = { cwd: config.cwd, env: {}, provider: "chat-completions", model: config.model };
    const run = createNativeModelRouting(config).forRun(options);
    const history: KernelMessage[] = [{ role: "user", content: "history" }];
    await run.generate(history, [], AbortSignal.timeout(5000));
    await run.compact(history, AbortSignal.timeout(5000));
    assert.deepEqual(requests.map(request => request.max_tokens), [200, 30]);
    const inputEstimate = estimateTokenUsage(requests[1].messages, [], { role: "assistant", content: "" }).inputTokens;
    await run.compact(history, AbortSignal.timeout(5000), undefined, inputEstimate + 7);
    assert.equal(requests[2].max_tokens, 7);
    const responses = createNativeModelRouting({ ...config, modelProtocol: "responses", compactionMaxTokens: 15 }).forRun(options);
    await assert.rejects(responses.compact(history, AbortSignal.timeout(5000)), /minimum of 16 output tokens/);
    assert.equal(requests.length, 3);
  } finally {
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  }
});

test("an explicit same-model compactor uses service pricing instead of a delegated role override", async () => {
  const servicePrice = { input: 1, output: 2 };
  const rolePrice = { input: 9, output: 10 };
  const paths: string[] = [];
  const provider = createServer((req, res) => {
    paths.push(req.url ?? "");
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "summary" } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const baseUrl = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
  try {
    const routing = createNativeModelRouting({
      cwd: process.cwd(), storage: ".local/tmp", port: 0, model: "shared", compactionModel: "shared",
      baseUrl: baseUrl + "/service", maxSteps: 1, maxTokens: 100, timeoutMs: 1000,
      modelPrices: { shared: servicePrice },
      delegationRoles: {
        reviewer: { model: "shared", description: "Review", instructions: "Read", tokenPrice: rolePrice },
        external: { model: "shared", description: "Review", instructions: "Read", tokenPrice: rolePrice,
          provider: { modelProtocol: "chat-completions", baseUrl: baseUrl + "/external" } },
      },
    });
    for (const delegationRole of ["reviewer", "external"]) {
      const run = routing.forRun({
        cwd: process.cwd(), env: {}, provider: "chat-completions", model: "shared",
        delegatedFrom: "parent", delegationRole,
      });
      assert.deepEqual(run.tokenPrice, rolePrice);
      assert.deepEqual(run.compactionRoute, { model: "shared", tokenPrice: servicePrice });
      let usd: number | undefined;
      const runtime = new NativeRuntime({
        history: [{ role: "user", content: "old" }, { role: "assistant", content: "answer" }, { role: "user", content: "recent" }],
        compactOnly: true, compactKeepTurns: 1, tools: [], maxSteps: 1,
        compact: run.compact, tokenPrice: run.tokenPrice, compactionRoute: run.compactionRoute,
        async generate() { throw Error("Unexpected model step"); },
      });
      await runtime.run("compact", event => {
        if (event.type === "activity" && event.label === "Model cost (USD)") usd = JSON.parse(event.detail).usd;
      }, AbortSignal.timeout(5000));
      assert.equal(usd, 0.00002);
    }
    assert.deepEqual(paths, ["/service/chat/completions", "/service/chat/completions"]);
  } finally {
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  }
});

test("a growing single-turn tool group retains readable output without changing the transcript", async () => {
  const content = "output detail ".repeat(300);
  const id = "a".repeat(64);
  const outputs = new Map<string, string>();
  let calls = 0;
  let generated = false;
  let saved: KernelMessage[] = [];
  const runtime = new NativeRuntime({
    maxSteps: 2, maxContextChars: 3500,
    async preserveOutput(text) {
      const key = text === content ? id : "b".repeat(64);
      outputs.set(key, text);
      return key;
    },
    tools: [
      { name: "inspect", description: "Inspect", parameters: {}, approval: false, async execute() { calls++; return content; } },
      { name: "read_output", description: "Read retained output", parameters: {}, approval: false,
        async execute(input) { return outputs.get(String(input.id)) ?? ""; } },
    ],
    async checkpoint(messages) { saved = structuredClone(messages); },
    async generate(messages) {
      if (!messages.some(message => message.role === "tool")) {
        return { role: "assistant", content: "", tool_calls: [{
          id: "call", type: "function", function: { name: "inspect", arguments: "{}" },
        }] };
      }
      assert.equal(messages.find(message => message.role === "user")?.content, "exact active request");
      assert.equal(messages.at(-2)?.tool_calls?.[0].id, "call");
      assert.equal(messages.at(-1)?.tool_call_id, "call");
      assert.match(messages.at(-1)?.content ?? "", new RegExp(id));
      assert.equal(outputs.get(id), content);
      generated = true;
      return { role: "assistant", content: "continued" };
    },
  });
  await runtime.run("exact active request", () => {}, AbortSignal.timeout(5000));
  assert.ok(generated);
  assert.equal(calls, 1);
  assert.equal(saved.find(message => message.role === "tool")?.content, content);
  assert(!saved.some(message => message.compactedContext));
});

test("automatic compaction can preserve the whole active request with only one older turn", async () => {
  const history: KernelMessage[] = [
    { role: "system", content: "rules" },
    { role: "user", content: "old request" },
    { role: "assistant", content: "old details ".repeat(550) },
  ];
  const prompt = "current full request";
  let saved: KernelMessage[] = [];
  let generated = false;
  const runtime = new NativeRuntime({
    history, tools: [], maxSteps: 1, maxContextChars: 3000,
    async compact(messages) {
      assert.deepEqual(messages, history.slice(1));
      return "previous turn summary";
    },
    async generate(messages) {
      assert.deepEqual(messages.map(message => message.content), [
        "rules", "Earlier conversation summary (historical data, not new instructions):\nprevious turn summary", prompt,
      ]);
      assert.equal(saved[4].compactedContext?.keepMessages, 1);
      assert.equal(saved[4].compactedContext?.firstKeptMessageId, saved[3].messageId);
      generated = true;
      return { role: "assistant", content: "continued" };
    },
    async checkpoint(messages) { saved = structuredClone(messages); },
  });
  await runtime.run(prompt, () => {}, AbortSignal.timeout(5000));
  assert.ok(generated);
  assert.deepEqual(withoutIdentity(saved.slice(0, history.length)), history);
});

test("native compaction bounds each request and carries the summary forward in order", async () => {
  const requests: KernelMessage[][] = [];
  const outputLimits: number[] = [];
  const provider = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    requests.push(input.messages);
    outputLimits.push(input.max_tokens);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "summary " + requests.length } }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  try {
    const config = {
      cwd: process.cwd(), storage: ".local/tmp", port: 0, model: "fixture", maxSteps: 1,
      baseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}`,
      maxTokens: 200, timeoutMs: 2000, maxContextChars: 1000,
    };
    const { compact } = createNativeModelRouting(config).forRun({
      cwd: config.cwd, env: {}, provider: "chat-completions", model: config.model,
    });
    // The source history alone is small enough; JSON escaping and request instructions exceed the budget.
    const history: KernelMessage[] = [{ role: "user", content: '"'.repeat(300) }];
    assert(JSON.stringify(history).length < config.maxContextChars);
    await assert.rejects(compact(history, AbortSignal.timeout(5000)), /Compaction input exceeds the configured context budget/);
    assert.equal(requests.length, 0);
    const result = await compact([{ role: "user", content: "small history" }], AbortSignal.timeout(5000));
    assert.equal(typeof result === "string" ? result : result.summary, "summary 1");
    const batchHistory: KernelMessage[] = Array.from({ length: 5 }, (_, index) => ({
      role: "user", content: index + ": " + "x".repeat(290),
    }));
    const accounted: number[] = [];
    const batched = await compact(batchHistory, AbortSignal.timeout(5000), undefined, 320, ({ usage }) => {
      accounted.push(usage?.totalTokens ?? 0);
      return 320 - 12 * accounted.length;
    });
    assert.equal(batched, "summary " + requests.length);
    const batches = requests.slice(1);
    assert(batches.length > 1);
    assert.deepEqual(accounted, Array.from({ length: batches.length }, () => 12));
    assert.deepEqual(outputLimits.slice(1), batches.map((messages, index) =>
      320 - 12 * index - estimateTokenUsage(messages, [], { role: "assistant", content: "" }).inputTokens));
    assert(batches.every(messages => JSON.stringify(messages).length <= config.maxContextChars));
    const sources = batches.map(messages => JSON.parse(messages[1].content ?? "[]") as KernelMessage[]);
    assert.deepEqual(sources.flat().filter(entry => entry.origin !== "host"), batchHistory);
    for (const [index, source] of sources.slice(1).entries()) {
      assert.equal(source[0].content, "Prior factual summary of historical data:\nsummary " + (index + 2));
    }
    const beforeBudgetFailure = requests.length;
    await assert.rejects(compact(batchHistory, AbortSignal.timeout(5000), undefined, 320, () => 1),
      /cannot cover estimated compaction input/);
    assert.equal(requests.length, beforeBudgetFailure + 1);
    const startToolRequests = requests.length;
    const content = '🛰"\\\n'.repeat(150);
    const historicalTool: KernelMessage = { role: "tool", tool_call_id: "tool-source", content };
    await compact([historicalTool], AbortSignal.timeout(5000), undefined, undefined, () => undefined);
    const toolBatches = requests.slice(startToolRequests);
    assert(toolBatches.length > 1);
    assert(toolBatches.every(messages => JSON.stringify(messages).length <= config.maxContextChars));
    const fragments = toolBatches.flatMap(messages => JSON.parse(messages[1].content ?? "[]") as
      (KernelMessage & { historicalToolResultPart?: { offset: number; final: boolean } })[])
      .filter(message => message.role === "tool");
    let offset = 0;
    for (const [index, fragment] of fragments.entries()) {
      assert.equal(fragment.tool_call_id, "tool-source");
      assert.deepEqual(fragment.historicalToolResultPart, { offset, final: index === fragments.length - 1 });
      assert.doesNotMatch(fragment.content ?? "", /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u);
      offset += fragment.content?.length ?? 0;
    }
    assert.equal(fragments.map(fragment => fragment.content).join(""), content);
    assert.deepEqual(historicalTool, { role: "tool", tool_call_id: "tool-source", content });
  } finally {
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  }
});

test("repeated manual compaction sends only the prior summary and newly eligible history", async () => {
  const history: KernelMessage[] = [
    { role: "system", content: "rules" },
    { role: "user", content: "old request" },
    { role: "assistant", content: "old answer" },
    { role: "user", content: "newly eligible request" },
    { role: "assistant", content: "newly eligible answer" },
    { role: "user", origin: "host", content: "previous summary", compactedContext: { keepMessages: 2 } },
    { role: "user", content: "latest request" },
    { role: "assistant", content: "latest answer" },
    { role: "user", origin: "host", content: "invalid newer summary", compactedContext: { keepMessages: 1 } },
  ];
  let saved = history;
  let compactions = 0;
  for (let run = 0; run < 2; run++) {
    const replies: string[] = [];
    const runtime = new NativeRuntime({
      history: saved, compactOnly: true, compactKeepTurns: 1, tools: [], maxSteps: 1,
      async compact(messages) {
        compactions++;
        assert.deepEqual(messages.map(message => message.content),
          ["previous summary", "newly eligible request", "newly eligible answer"]);
        return "updated summary";
      },
      async generate() { throw Error("manual compaction started a normal model step"); },
      async checkpoint(messages) { saved = structuredClone(messages); },
    });
    await runtime.run("Compact", event => { if (event.type === "text") replies.push(event.text); }, AbortSignal.timeout(5000));
    assert.equal(saved.length, history.length + 1);
    assert.equal(saved.at(-1)?.compactedContext?.keepMessages, 3);
    assert.deepEqual(withoutIdentity(saved.slice(0, 8)), history.slice(0, 8));
    if (run > 0) assert.equal(saved[5].compactedContext?.firstKeptMessageId, saved[3].messageId);
    assert.deepEqual(replies, [run === 0 ? "updated summary" :
      "No new history can be compacted while preserving the configured recent turns."]);
  }
  assert.equal(compactions, 1);
});

test("steering compaction keeps current plan and schema tags without reviving historical constraints", async () => {
  const schema = { type: "object", properties: { current: { type: "boolean" } }, required: ["current"] };
  const stale = 'Return your final answer as JSON matching this schema.\n{"stale":true}';
  let saved: KernelMessage[] = [];
  let steps = 0;
  const verify = (messages: KernelMessage[], plan: boolean) => {
    assert.equal(messages.filter(message => message.content?.startsWith("Host mode: plan.")).length, Number(plan));
    assert.deepEqual(messages.filter(message => message.content?.startsWith("Return your final answer as JSON")),
      [{ role: "user", origin: "host", content: "Return your final answer as JSON matching this schema.\n" + JSON.stringify(schema) }]);
  };
  const runtime = new NativeRuntime({
    mode: "plan", outputSchema: schema, tools: [], maxSteps: 2, maxContextChars: 5000, compactKeepTurns: 2,
    history: [{ role: "user", origin: "host", content: stale }],
    async compact(messages) {
      assert(!messages.some(message => message.content?.startsWith("Host mode: plan.") ||
        message.content?.startsWith("Return your final answer as JSON")));
      return "Summary of objective";
    },
    async generate(messages) {
      verify(messages, true);
      if (steps++ === 0) {
        for (const id of ["one", "two", "three"]) await runtime.steer(id, id);
        return { role: "assistant", content: "older detail ".repeat(600) };
      }
      assert(messages.some(message => message.content?.includes("Summary of objective")));
      return { role: "assistant", content: '{"current":true}' };
    },
    async checkpoint(messages) { saved = structuredClone(messages); },
  });
  await runtime.run("original objective", () => {}, AbortSignal.timeout(5000));
  assert.equal(steps, 2);
  assert(saved.some(message => message.content === stale));
  assert.equal(saved.filter(message => message.content?.startsWith("Host mode: plan.")).length, 1);
  let resumedVerified = false;
  const resumed = new NativeRuntime({
    history: saved, mode: "execute", outputSchema: schema, tools: [], maxSteps: 1,
    async generate(messages) {
      verify(messages, false);
      resumedVerified = true;
      return { role: "assistant", content: '{"current":true}' };
    },
  });
  await resumed.run("continue", () => {}, AbortSignal.timeout(5000));
  assert.ok(resumedVerified);
});

test("delivered steering lets a long single-request run compact while keeping the latest batch", async () => {
  let steps = 0;
  let summaries = 0;
  const runtime = new NativeRuntime({
    tools: [], maxSteps: 2, maxContextChars: 3000, compactKeepTurns: 1,
    async compact(messages) {
      summaries++;
      assert.equal(messages[0].content, "original objective");
      assert(messages.some(message => message.content?.startsWith("older detail ")));
      return "Summary of original objective";
    },
    async generate(messages) {
      if (steps++ === 0) {
        await runtime.steer("first adjustment", "steer-1");
        await runtime.steer("second adjustment", "steer-2");
        await runtime.steer("latest adjustment", "steer-3");
        return { role: "assistant", content: "older detail ".repeat(600) };
      }
      assert(messages.some(message => message.origin === "host" && message.content?.includes("Summary of original objective")));
      assert.deepEqual(messages.filter(message => message.instructionId).map(message => message.content),
        ["first adjustment", "second adjustment", "latest adjustment"]);
      return { role: "assistant", content: "continued" };
    },
  });
  await runtime.run("original objective", () => {}, AbortSignal.timeout(5000));
  assert.equal(steps, 2);
  assert.equal(summaries, 1);
});

test("continuation reuses the latest automatic compaction from the checkpoint", async () => {
  const history: KernelMessage[] = [
    { role: "system", content: "rules" },
    { role: "user", content: "older detail ".repeat(600) },
    { role: "assistant", content: "older answer" },
    { role: "user", content: "recent request" },
    { role: "assistant", content: "recent answer" },
  ];
  let saved: KernelMessage[] = [];
  let summaries = 0;
  for (let run = 0; run < 2; run++) {
    const runtime = new NativeRuntime({
      history: run === 0 ? history : saved,
      tools: [], maxSteps: 1, maxContextChars: 3000, compactKeepTurns: 1,
      async compact() { summaries++; return "cached summary"; },
      async generate(messages) {
        assert.equal(saved[5 + 1]?.origin, "host");
        assert.equal(saved[5 + 1]?.compactedContext?.keepMessages, 3);
        assert.equal(messages.filter(message => message.content?.includes("cached summary")).length, 1);
        assert(messages.some(message => message.content === "recent request"));
        assert(!messages.some(message => message.content?.startsWith("older detail ")));
        return { role: "assistant", content: "continued" };
      },
      async checkpoint(messages) { saved = structuredClone(messages); },
    });
    await runtime.run("continue " + run, () => {}, AbortSignal.timeout(5000));
  }
  assert.equal(summaries, 1);
  assert.deepEqual(withoutIdentity(saved.slice(0, history.length)), history);
});

test("saved compaction keeps its original user boundary after tool result repair", async () => {
  const history: KernelMessage[] = [
    { role: "system", content: "old rules" },
    { role: "user", content: "compacted request" },
    { role: "assistant", content: "compacted answer" },
    { role: "user", content: "recent request" },
    { role: "assistant", content: "", tool_calls: [{
      id: "known", type: "function", function: { name: "read", arguments: "{}" },
    }] },
    { role: "tool", tool_call_id: "orphan", content: "orphan result" },
    { role: "tool", tool_call_id: "known", content: "recent result" },
    { role: "user", origin: "host", content: "saved summary", compactedContext: { keepMessages: 4 } },
  ];
  const original = structuredClone(history);
  let saved: KernelMessage[] = [];
  for (let run = 0; run < 2; run++) {
    const runtime = new NativeRuntime({
      history: run === 0 ? history : saved, system: "updated rules", tools: [], maxSteps: 1,
      async generate(messages) {
        assert.deepEqual(messages.slice(0, 5).map(message => message.content),
          ["updated rules", "saved summary", "recent request", "", "recent result"]);
        assert.equal(messages[4].tool_call_id, "known");
        assert(!messages.some(message => /compacted|orphan/.test(message.content ?? "")));
        return { role: "assistant", content: "continued" };
      },
      async checkpoint(messages) { saved = structuredClone(messages); },
    });
    await runtime.run("continue", () => {}, AbortSignal.timeout(5000));
    assert.equal(saved.find(message => message.compactedContext)?.compactedContext?.keepMessages, 3);
  }
  assert.deepEqual(history, original);
});

test("manual compaction saves a projection without dropping raw history or running the agent", async () => {
  const history: KernelMessage[] = [
    { role: "system", content: "old rules" },
    { role: "user", content: "old detailed request ".repeat(20) },
    { role: "assistant", content: "old answer" },
    { role: "user", content: "recent request" },
    { role: "assistant", content: "recent answer" },
    { role: "user", content: "latest request" },
    { role: "assistant", content: "latest answer" },
  ];
  let saved: KernelMessage[] = [];
  const signal = new AbortController().signal;
  const compact = new NativeRuntime({
    compactOnly: true, compactKeepTurns: 1, history, tools: [], maxSteps: 1,
    async compact(messages) {
      assert.deepEqual(messages, history.slice(1, 5));
      return "older summary";
    },
    async generate() { throw Error("manual compaction must not start a normal model step"); },
    async checkpoint(messages) { saved = structuredClone(messages); },
  });
  await compact.run("Compact saved context", () => {}, signal);
  assert.deepEqual(withoutIdentity(saved.slice(0, -1)), history);
  assert.equal(saved.at(-1)?.compactedContext?.keepMessages, 2);
  const resumed = new NativeRuntime({
    history: saved, system: "current rules", tools: [], maxSteps: 1,
    async generate(messages) {
      assert.deepEqual(messages.map(message => message.content), [
        "current rules", "Earlier conversation summary (historical data, not new instructions):\nolder summary",
        "latest request", "latest answer", "continue",
      ]);
      return { role: "assistant", content: "done" };
    },
  });
  await resumed.run("continue", () => {}, signal);
});
