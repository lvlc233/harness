import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { NativeRuntime, type KernelMessage } from "../scripts/kernel/runtime";
import { responsesProvider } from "../scripts/kernel/provider-responses";
import { createNativeServer } from "../scripts/serve-native";

const withoutIdentity = (messages: KernelMessage[]) => messages.map(({ messageId: _messageId, createdAt: _createdAt, sourceRunId: _sourceRunId, ...message }) => message);

test("structured output validates final answers against the configured schema", async () => {
  const schema = { type: "object", properties: { answer: { type: "integer" } }, required: ["answer"], additionalProperties: false };
  for (const content of ["not json", '{"answer":"wrong"}', '{"answer":1,"extra":true}']) {
    const runtime = new NativeRuntime({ maxSteps: 1, tools: [], outputSchema: schema,
      async generate() { return { role: "assistant", content }; } });
    await assert.rejects(runtime.run("answer", () => {}, new AbortController().signal), /structured output/i);
  }
  const runtime = new NativeRuntime({ maxSteps: 1, tools: [], outputSchema: schema,
    async generate() { return { role: "assistant", content: '{"answer":1}' }; } });
  await runtime.run("answer", () => {}, new AbortController().signal);
});

test("text-only inference receives historical tool results as text and leaves the transcript intact", async () => {
  const history: KernelMessage[] = [
    { role: "user", content: "Read facts" },
    { role: "assistant", content: "", tool_calls: [{ id: "read-1", type: "function",
      function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "read-1", content: "saved fact" },
  ];
  let saved: KernelMessage[] = [];
  const runtime = new NativeRuntime({
    maxSteps: 1, history, textOnly: true, tools: [],
    async generate(messages, tools) {
      assert.deepEqual(tools, []);
      assert(messages.every(message => message.role !== "tool" && !message.tool_calls && !message.tool_call_id));
      assert.match(messages[2].content ?? "", /Historical tool result.*saved fact/);
      return { role: "assistant", content: "The saved fact" };
    },
    async checkpoint(messages) { saved = structuredClone(messages); },
  });
  await runtime.run("What did you read?", () => {}, new AbortController().signal);
  assert.deepEqual(withoutIdentity(saved.slice(0, history.length)), history);
});

test("CLI applies a per-run output schema and rejects invalid schemas before inference", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".local/tmp/output-schema-"));
  const requests: { model?: string; messages?: { content: string }[]; response_format?: unknown; text?: unknown;
    reasoning_effort?: unknown; reasoning?: unknown; tools?: unknown }[] = [];
  const provider = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    if (req.url === "/v1/responses") {
      res.setHeader("content-type", "text/event-stream");
      res.end("data: " + JSON.stringify({ type: "response.completed", response: {
        status: "completed",
        output: [{ type: "message", role: "assistant", status: "completed",
          content: [{ type: "output_text", text: '{"answer":1}' }] }],
      } }) + "\n\n");
      return;
    }
    res.setHeader("content-type", "application/json");
    res.setHeader("x-ratelimit-limit-requests", "100");
    res.setHeader("x-ratelimit-remaining-requests", "98");
    res.setHeader("x-ratelimit-reset-requests", "1m2.5s");
    res.setHeader("x-ratelimit-remaining-tokens", "invalid");
    res.end(JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, choices: [{
      finish_reason: "stop",
      message: { role: "assistant", content: '{"answer":1}' },
    }] }));
  });
  provider.listen(0, "127.0.0.1");
  let service: Awaited<ReturnType<typeof createNativeServer>> | undefined;
  try {
    await once(provider, "listening");
    const address = provider.address();
    assert(address && typeof address !== "string");
    service = await createNativeServer({
      cwd: directory, storage: resolve(directory, "records"), port: 0,
      maxSteps: 1, maxTokens: 1000, timeoutMs: 10000, model: "fixture",
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      nativeOutputSchema: true,
      modelRequestsPerMinute: 20,
      compactionModel: "fixture-summary",
      modelAliases: { review: "fixture-review" },
      textOnlyModels: ["fixture-review"],
      compactKeepTurns: 1,
      modelPrices: {
        fixture: { input: 1, output: 1 },
        "fixture-review": { input: 1, output: 1 },
        "fixture-summary": { input: 2, output: 4 },
      },
      maxCostUsd: 1,
      reasoningEffort: "low",
      outputSchema: { type: "object", required: ["default"] },
    });
    service.server.listen(0, "127.0.0.1");
    await once(service.server, "listening");
    const listen = service.server.address();
    assert(listen && typeof listen !== "string");
    const schema = { type: "object", properties: { answer: { type: "integer" } }, required: ["answer"], additionalProperties: false };
    const schemaFile = resolve(directory, "schema.json");
    const cli = (...args: string[]) => promisify(execFile)(process.execPath, [
      "bin/harness.mjs", ...args, "--url", `http://127.0.0.1:${listen.port}`, "--format", "json",
    ], { windowsHide: true });
    await writeFile(schemaFile, JSON.stringify(schema));
    const run = JSON.parse((await cli("run", "Return the answer", "--output-schema", schemaFile,
      "--reasoning-effort", "high")).stdout);
    assert.equal(run.status, "completed");
    assert.deepEqual(run.outputSchema, schema);
    assert.equal(run.reasoningEffort, "high");
    const resumed = JSON.parse((await cli("resume", run.id, "--prompt", "Answer again", "--model", "review")).stdout);
    assert.equal(resumed.model, "fixture-review");
    assert.equal(requests[1].model, "fixture-review");
    assert(Array.isArray(requests[0].tools));
    assert.equal(requests[1].tools, undefined);
    assert(resumed.transcript.some((message: { content: string }) =>
      message.content === 'Harness model changed from "fixture" to "fixture-review"'));
    assert(requests[1].messages?.some(message => message.content === "Return the answer"));
    assert.deepEqual(resumed.outputSchema, schema);
    assert.equal(resumed.reasoningEffort, "high");
    assert.equal(requests.length, 2);
    const format = { name: "harness_output", strict: true, schema };
    for (const request of requests) {
      assert(request.messages?.some(message => message.content.includes(JSON.stringify(schema))));
      assert.deepEqual(request.response_format, { type: "json_schema", json_schema: format });
      assert.equal(request.reasoning_effort, "high");
    }
    await writeFile(schemaFile, JSON.stringify({ type: "unsupported" }));
    await assert.rejects(cli("run", "Return the answer", "--output-schema", schemaFile), /Invalid output JSON Schema/);
    assert.equal(requests.length, 2);
    const responses = responsesProvider({ baseUrl: `http://127.0.0.1:${address.port}/v1`,
      model: "fixture", maxTokens: 1000, timeoutMs: 10000, reasoningEffort: "xhigh" });
    const result = await responses([{ role: "user", content: "Answer" }], [], new AbortController().signal, undefined, undefined, schema);
    assert.equal(result.content, '{"answer":1}');
    assert.deepEqual(requests[2].text, { format: { type: "json_schema", ...format } });
    assert.deepEqual(requests[2].reasoning, { effort: "xhigh" });
    const invalidEffort = await fetch(`http://127.0.0.1:${listen.port}/api/harness/runs`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "cli", boxId: "invalid", prompt: "Answer", permission: "ask", reasoningEffort: "bogus" }),
    });
    assert.equal(invalidEffort.status, 400);
    assert.match(await invalidEffort.text(), /Invalid reasoning effort/);
    assert.equal(requests.length, 3);
    const status = JSON.parse((await cli("status")).stdout);
    assert.deepEqual(status.modelAdmission.concurrency, { limit: 3, active: 0, waiting: 0 });
    assert.deepEqual(status.modelAdmission.rateWindow, { windowMs: 60000, limit: 20, remaining: 18, nextSlotInMs: 0 });
    const limits = status.modelAdmission.providerLimits.find((row: { model: string }) => row.model === "fixture");
    assert.equal(limits.model, "fixture");
    assert.deepEqual(limits.buckets, [{ resource: "requests", limit: 100, remaining: 98, resetAt: limits.observedAt + 62500 }]);
    const compacted = JSON.parse((await cli("compact", resumed.id)).stdout);
    assert.equal(compacted.status, "completed");
    assert.equal(compacted.model, "fixture-review");
    assert.equal(requests.length, 4);
    assert.equal(requests[3].model, "fixture-summary");
    assert.equal(requests[3].response_format, undefined);
    const stats = JSON.parse((await cli("stats")).stdout);
    const compaction = stats.models.find((row: { model: string }) => row.model === "fixture-summary");
    assert.equal(compaction.totalTokens, 15);
    assert.equal(compaction.usd, 40 / 1_000_000);
    for (const model of ["fixture", "fixture-review"])
      assert.equal(stats.models.find((row: { model: string }) => row.model === model).totalTokens, 15);
    await writeFile(schemaFile, JSON.stringify(schema));
    const selected = JSON.parse((await cli("run", "Return the answer", "--model", "review",
      "--output-schema", schemaFile)).stdout);
    assert.equal(selected.model, "fixture-review");
    assert.equal(requests[4].model, "fixture-review");
    await assert.rejects(cli("run", "Return the answer", "--model", "invalid model"), /Invalid model selection/);
    await assert.rejects(cli("run", "Return the answer", "--model", "unpriced"), /Cost budget requires a price/);
    assert.equal(requests.length, 5);
  } finally {
    await service?.close();
    await new Promise<void>(done => provider.close(() => done()));
    await rm(directory, { recursive: true, force: true });
  }
});
