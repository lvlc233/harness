import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { NativeRuntime } from "../scripts/kernel/runtime";
import type { HostEvent } from "../src/domain/protocol";

test("active permission changes apply to later writes and preserve pending approvals", { timeout: 15000 }, async () => {
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createServer } = await import("node:http");
  const { createNativeServer } = await import("../scripts/serve-native");
  const directory = await mkdtemp(join(tmpdir(), "harness-permission-"));
  let calls = 0;
  const provider = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const turn = ++calls;
      const message = turn <= 2 ? { role: "assistant", content: null, tool_calls: [{
        id: "write-" + turn, type: "function", function: { name: "write",
          arguments: JSON.stringify({ path: turn + ".txt", text: "write " + turn }) },
      }] } : { role: "assistant", content: "done" };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ finish_reason: turn <= 2 ? "tool_calls" : "stop", message }] }));
    });
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const address = (server: typeof provider) => "http://127.0.0.1:" + (server.address() as { port: number }).port;
  let service: Awaited<ReturnType<typeof createNativeServer>> | undefined;
  try {
    service = await createNativeServer({ cwd: directory, storage: join(directory, "runs"),
      port: 0, model: "fixture", baseUrl: address(provider) + "/v1",
      maxSteps: 4, maxTokens: 1000, timeoutMs: 5000 });
    const { server, runs } = service;
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const send = (route: string, method: string, input: unknown) =>
      fetch(address(server) + "/api/harness/" + route, {
        method, headers: { "content-type": "application/json" }, body: JSON.stringify(input),
      });
    const created = await send("runs", "POST", { workspaceId: "w", boxId: "b", permission: "ask", prompt: "Write two files" });
    assert.equal(created.status, 201);
    const { id } = await created.json();
    const route = "runs/" + id;
    const deadline = Date.now() + 5000;
    while (!runs.requests(id).length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    const [request] = runs.requests(id);
    assert(request, JSON.stringify(runs.get(id).events.at(-2)));
    const changed = await send(route, "PATCH", { permission: "workspace" });
    assert.equal(changed.status, 200);
    assert.deepEqual(await changed.json(), { id, permission: "workspace" });
    assert.equal(runs.requests(id)[0]?.id, request.id);
    await assert.rejects(readFile(join(directory, "1.txt")), { code: "ENOENT" });
    const approved = await send(route + "/respond", "POST", { requestId: request.id, response: { decision: "allow-once" } });
    assert.equal(approved.status, 200);
    while (["running", "waiting"].includes(runs.get(id).status) && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 10));
    const record = runs.get(id);
    assert.equal(record.status, "completed");
    assert.equal(record.permission, "workspace");
    assert.equal(await readFile(join(directory, "2.txt"), "utf8"), "write 2");
    assert.equal((await send(route, "PATCH", { permission: "ask" })).status, 400);
  } finally {
    await service?.close();
    provider.close();
    provider.closeAllConnections();
    await rm(directory, { recursive: true, force: true });
  }
});

test("native loop returns tool results to model and never executes a denied call", async () => {
  const events: HostEvent[] = [];
  let rounds = 0,
    executions = 0;
  const runtime = new NativeRuntime({
    maxSteps: 4,
    async generate(messages) {
      rounds++;
      if (rounds === 1)
        return {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "c1",
              type: "function",
              function: {
                name: "write",
                arguments: '{"path":"a.txt","text":"a"}',
              },
            },
          ],
        };
      assert.equal(messages.at(-1)?.role, "tool");
      assert.match(messages.at(-1)?.content ?? "", /denied/i);
      return { role: "assistant", content: "Operation denied." };
    },
    tools: [
      {
        name: "write",
        description: "Write",
        parameters: { type: "object" },
        approval: true,
        async execute() {
          executions++;
          return "done";
        },
      },
    ],
  });
  const running = runtime.run(
    "test",
    (e) => {
      events.push(e);
      if (e.type === "request")
        void runtime.respond(e.request.id, { decision: "deny" });
    },
    new AbortController().signal,
  );
  await running;
  assert.equal(executions, 0);
  assert.equal(rounds, 2);
  assert(
    events.some((e) => e.type === "text" && e.text === "Operation denied."),
  );
});

test("native loop bounds tool rounds and cancellation expires pending approvals", async () => {
  const controller = new AbortController();
  const runtime = new NativeRuntime({
    maxSteps: 2,
    async generate() {
      return {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "terminal", arguments: "{}" },
          },
        ],
      };
    },
    tools: [
      {
        name: "terminal",
        description: "Run",
        parameters: { type: "object" },
        approval: true,
        async execute() {
          throw new Error("must not execute");
        },
      },
    ],
  });
  let requestId = "";
  await assert.rejects(
    runtime.run(
      "test",
      (e) => {
        if (e.type === "request") {
          requestId = e.request.id;
          controller.abort(new Error("cancelled"));
        }
      },
      controller.signal,
    ),
    /cancelled/,
  );
  await assert.rejects(runtime.respond(requestId, { decision: "allow-once" }));
});

test("native HTTP service executes project tools through its own provider loop without DSH", async () => {
  const { createNativeServer } = await import("../scripts/serve-native");
  const { createServer } = await import("node:http");
  const { mkdir, mkdtemp, readFile, writeFile, rm } = await import("node:fs/promises");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { resolve, sep } = await import("node:path");
  await mkdir(".local/tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".local/tmp/native-"));
  let calls = 0;
  const provider = createServer((req, res) => {
    void (async () => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const input = JSON.parse(body);
      calls++;
      assert.equal(req.url, "/v1/chat/completions");
      assert(input.tools.some((t: any) => t.function.name === "write"));
      if (calls === 2) assert.match(input.messages.at(-1).content, /Written/);
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: calls === 1 ? "tool_calls" : "stop",
              message:
                calls === 1
                  ? {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "write-1",
                          type: "function",
                          function: {
                            name: "write",
                            arguments: JSON.stringify({
                              path: "result.txt",
                              text: "native-tool-result",
                            }),
                          },
                        },
                      ],
                    }
                  : { role: "assistant", content: "Verified native execution" },
            },
          ],
        }),
      );
    })().catch((error) => {
      res.statusCode = 500;
      res.end(String(error));
    });
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const { server, runs, close } = await createNativeServer({
    cwd: directory,
    storage: resolve(directory, "records"),
    port: 0,
    maxSteps: 4,
    maxTokens: 1000,
    timeoutMs: 10000,
    model: "fixture",
    baseUrl: `http://127.0.0.1:${(provider.address() as any).port}/v1`,
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${(server.address() as any).port}`;
    const response = await fetch(origin + "/api/harness/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: "w",
        boxId: "b",
        prompt: "Create result",
        permission: "workspace",
      }),
    });
    assert.equal(response.status, 201);
    const { id } = await response.json();
    const events = await (
      await fetch(origin + `/api/harness/runs/${id}/events`)
    ).text();
    assert.match(events, /Verified native execution/);
    assert.equal(runs.get(id).status, "completed");
    assert.equal(
      await readFile(resolve(directory, "result.txt"), "utf8"),
      "native-tool-result",
    );
    assert.equal(calls, 2);
    const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(
      process.execPath, ["bin/harness.mjs", ...args, "--url", origin, "--format", "json"],
    )).stdout);
    const { entries } = await cli("checkpoints", id);
    assert.equal(entries.length, 1);
    const target = resolve(directory, "result.txt");
    const restore = ["restore", id, "--checkpoint", entries[0].id];
    const preview = await cli(...restore);
    assert.equal(preview.applied, false);
    assert.equal(await readFile(target, "utf8"), "native-tool-result");
    await writeFile(target, "external change");
    await assert.rejects(cli(...restore, "--confirm", preview.confirmation), /File changed after checkpoint/);
    assert.equal(await readFile(target, "utf8"), "external change");
    await writeFile(target, "native-tool-result");
    assert.equal((await cli(...restore, "--confirm", preview.confirmation)).applied, true);
    await assert.rejects(readFile(target), { code: "ENOENT" });
    const redo = await cli("restore-run", id, "--direction", "redo");
    const redone = await cli("restore-run", id, "--direction", "redo", "--confirm", redo.confirmation);
    assert.equal(redone.applied, true);
    const receipt = await (await fetch(origin + `/api/harness/runs/${id}/restores/${redone.operationId}`)).json();
    assert.deepEqual(receipt.completed, ["result.txt"]);
    assert.equal(await readFile(target, "utf8"), "native-tool-result");
    assert.equal(calls, 2);
    const resumed = await runs.resume(
      id,
      "Continue without repeating the write",
    );
    await (
      await fetch(origin + `/api/harness/runs/${resumed.id}/events`)
    ).text();
    assert.equal(runs.get(resumed.id).status, "completed");
    assert.equal(runs.get(resumed.id).resumedFrom, id);
    assert.equal(calls, 3);
    const range = await cli("restore-run", resumed.id, "--from", id);
    assert.deepEqual(range.runIds, [id, resumed.id]);
    assert.equal(range.files[0].path, "result.txt");
    await assert.rejects(cli("restore-run", id, "--from", resumed.id), /Start run is not/);
    assert(
      runs
        .get(resumed.id)
        .transcript!.some(
          (message) =>
            message.role === "tool" && message.content?.includes("Written"),
        ),
    );
    assert.equal(
      (await fetch(origin + "/api/dsh/turn", { method: "POST" })).status,
      404,
    );
  } finally {
    await close();
    provider.close();
    provider.closeAllConnections();
    assert(directory.startsWith(resolve(".local/tmp") + sep));
    await rm(directory, { recursive: true, force: true });
  }
});

test("native provider assembles split SSE text and tool arguments", async () => {
  const { compatibleProvider } = await import("../scripts/kernel/provider");
  const { createServer } = await import("node:http");
  const provider = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const frames =
      [
        { choices: [{ delta: { content: "你好" } }] },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call-1",
                    type: "function",
                    function: { name: "read", arguments: '{"pa' },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, function: { arguments: 'th":"a.txt"}' } },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        },
      ]
        .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
        .join("") + "data: [DONE]\n\n";
    const bytes = Buffer.from(frames);
    res.write(bytes.subarray(0, 53));
    res.end(bytes.subarray(53));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  try {
    const generate = compatibleProvider({
      baseUrl: `http://127.0.0.1:${(provider.address() as any).port}`,
      model: "fixture",
      maxTokens: 100,
      timeoutMs: 10000,
    });
    const message = await generate(
      [{ role: "user", content: "test" }],
      [],
      new AbortController().signal,
    );
    assert.equal(message.content, "你好");
    assert.equal(
      message.tool_calls?.[0].function.arguments,
      '{"path":"a.txt"}',
    );
  } finally {
    provider.close();
    provider.closeAllConnections();
  }
});

test("native tool schema rejects malformed arguments before approval or execution", async () => {
  let rounds = 0,
    executed = false,
    approved = false;
  const runtime = new NativeRuntime({
    maxSteps: 2,
    async generate() {
      return ++rounds === 1
        ? {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "bad",
                type: "function",
                function: { name: "write", arguments: '{"path":42}' },
              },
            ],
          }
        : { role: "assistant", content: "Invalid input handled" };
    },
    tools: [
      {
        name: "write",
        description: "write",
        approval: true,
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
        async execute() {
          executed = true;
          return "bad";
        },
      },
    ],
  });
  await runtime.run(
    "test",
    (e) => {
      if (e.type === "request") {
        approved = true;
        void runtime.respond(e.request.id, { decision: "deny" });
      }
    },
    new AbortController().signal,
  );
  assert.equal(executed, false);
  assert.equal(approved, false);
});

test("two native services cannot own the same persistent storage", async () => {
  const { createNativeServer } = await import("../scripts/serve-native");
  const { mkdir, mkdtemp, rm } = await import("node:fs/promises");
  const { resolve, sep } = await import("node:path");
  await mkdir(".local/tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".local/tmp/native-lock-"));
  const config = {
    cwd: directory,
    storage: directory,
    port: 0,
    maxSteps: 1,
    maxTokens: 100,
    timeoutMs: 1000,
    model: "fixture",
    baseUrl: "http://127.0.0.1:1/v1",
  };
  const first = await createNativeServer(config);
  let second: Awaited<ReturnType<typeof createNativeServer>> | undefined;
  try {
    await assert.rejects(async () => {
      second = await createNativeServer(config);
    }, /lock|already|ELOCKED/i);
  } finally {
    await first.close();
    if (second) await second.close();
    assert(directory.startsWith(resolve(".local/tmp") + sep));
    await rm(directory, { recursive: true, force: true });
  }
});

test("native continuation preserves tool results without executing past calls again", async () => {
  let executed = false;
  const runtime = new NativeRuntime({
    maxSteps: 1,
    history: [
      { role: "system", content: "prior instructions" },
      { role: "user", content: "prior" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "past",
            type: "function",
            function: { name: "write", arguments: "{}" },
          },
        ],
      },
    ],
    async generate(messages) {
      assert.equal(messages.at(-2)?.role, "tool");
      assert.match(messages.at(-2)?.content ?? "", /unknown|interrupted/i);
      assert.equal(messages.at(-1)?.content, "Continue carefully");
      return { role: "assistant", content: "Checking state first" };
    },
    tools: [
      {
        name: "write",
        description: "write",
        parameters: { type: "object" },
        approval: true,
        async execute() {
          executed = true;
          return "bad";
        },
      },
    ],
  });
  await runtime.run(
    "Continue carefully",
    () => {},
    new AbortController().signal,
  );
  assert.equal(executed, false);
});

test("context compaction reduces model input while preserving original transcript", async () => {
  let compacted = false;
  let saved = "";
  const runtime = new NativeRuntime({
    maxSteps: 1,
    maxContextChars: 3000,
    history: [
      { role: "system", content: "instructions" },
      { role: "user", content: "ORIGINAL_MARKER" + "x".repeat(8000) },
      { role: "assistant", content: "old answer" },
      { role: "user", content: "recent" },
      { role: "assistant", content: "recent answer" },
      { role: "user", content: "last" },
      { role: "assistant", content: "last answer" },
    ],
    tools: [],
    async compact(messages) {
      compacted = true;
      assert(JSON.stringify(messages).includes("ORIGINAL_MARKER"));
      return "Earlier context summary";
    },
    async checkpoint(messages) {
      saved = JSON.stringify(messages);
    },
    async generate(messages) {
      assert(JSON.stringify(messages).length < 3000);
      assert(messages.some(message => message.role === "user" && message.content === "recent"));
      assert(messages.some(message => message.role === "assistant" && message.content === "recent answer"));
      return { role: "assistant", content: "continued" };
    },
  });
  await runtime.run("continue", () => {}, new AbortController().signal);
  assert(compacted);
  assert(saved.includes("ORIGINAL_MARKER"));
});

test("native ask_user suspends the loop and returns explicit user answers to the model", async () => {
  let rounds = 0;
  let runtime: NativeRuntime;
  runtime = new NativeRuntime({
    maxSteps: 2,
    tools: [],
    async generate(messages, tools) {
      assert(tools.some((tool) => tool.name === "ask_user"));
      if (++rounds === 1)
        return {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "question",
              type: "function",
              function: {
                name: "ask_user",
                arguments: JSON.stringify({
                  title: "Choose scope",
                  questions: [{ id: "scope", question: "Which project?" }],
                }),
              },
            },
          ],
        };
      assert.match(messages.at(-1)?.content ?? "", /current project/);
      return { role: "assistant", content: "Understood" };
    },
  });
  await runtime.run(
    "ask me",
    (event) => {
      if (event.type === "request" && event.request.kind === "input")
        void runtime.respond(event.request.id, {
          answers: { scope: "current project" },
        });
    },
    new AbortController().signal,
  );
  assert.equal(rounds, 2);
});

test("provider retries transient HTTP admission failures", async () => {
  const { compatibleProvider } = await import("../scripts/kernel/provider");
  const { createServer } = await import("node:http");
  let calls = 0;
  const server = createServer((_req, res) => {
    if (++calls === 1) {
      res.writeHead(429, { "retry-after": "0" });
      res.end("temporary");
    } else {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: { role: "assistant", content: "recovered" },
            },
          ],
        }),
      );
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const generate = compatibleProvider({
      baseUrl: `http://127.0.0.1:${(server.address() as any).port}/v1`,
      model: "fixture",
      maxTokens: 10,
      timeoutMs: 1000,
      maxRetries: 1,
    });
    const result = await generate(
      [{ role: "user", content: "test" }],
      [],
      new AbortController().signal,
    );
    assert.equal(result.content, "recovered");
    assert.equal(calls, 2);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("tool schemas support MCP draft 2020-12 and validate standard formats", async () => {
  let rounds = 0,
    executed = false;
  const runtime = new NativeRuntime({
    maxSteps: 2,
    tools: [
      {
        name: "check_email",
        description: "validate email",
        approval: false,
        parameters: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties: { email: { type: "string", format: "email" } },
          required: ["email"],
          additionalProperties: false,
        },
        async execute() {
          executed = true;
          return "bad";
        },
      },
    ],
    async generate() {
      return ++rounds === 1
        ? {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "format",
                type: "function",
                function: {
                  name: "check_email",
                  arguments: '{"email":"invalid"}',
                },
              },
            ],
          }
        : { role: "assistant", content: "invalid handled" };
    },
  });
  await runtime.run("check", () => {}, new AbortController().signal);
  assert.equal(executed, false);
});

test("steering received during generation prevents stale tool execution and reaches the next model step", async () => {
  let executed = false,
    rounds = 0;
  let runtime: NativeRuntime;
  runtime = new NativeRuntime({
    maxSteps: 2,
    tools: [
      {
        name: "write",
        description: "write",
        parameters: { type: "object" },
        approval: false,
        async execute() {
          executed = true;
          return "written";
        },
      },
    ],
    async generate(messages) {
      if (++rounds === 1) {
        await runtime.steer("Do not write; inspect only");
        return {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "stale",
              type: "function",
              function: { name: "write", arguments: "{}" },
            },
          ],
        };
      }
      assert.equal(messages.at(-1)?.content, "Do not write; inspect only");
      assert(
        messages.some(
          (message) =>
            message.role === "tool" &&
            message.content?.includes("not executed"),
        ),
      );
      return { role: "assistant", content: "Changed direction" };
    },
  });
  await runtime.run("start", () => {}, new AbortController().signal);
  assert.equal(executed, false);
});

test("steering received while an ordinary final answer is generated forces a next inference", async () => {
  let rounds = 0;
  let runtime: NativeRuntime;
  runtime = new NativeRuntime({
    maxSteps: 2,
    tools: [],
    async generate(messages) {
      if (++rounds === 1) {
        await runtime.steer("withdraw this", "discarded");
        await runtime.steer("new direction", "instruction");
        assert.equal(runtime.withdrawSteering("discarded"), true);
        return { role: "assistant", content: "old answer" };
      }
      assert.equal(messages.at(-1)?.content, "new direction");
      assert(!messages.some(message => message.instructionId === "discarded"));
      assert.equal(runtime.withdrawSteering("instruction"), false);
      return { role: "assistant", content: "updated answer" };
    },
  });
  await runtime.run("start", () => {}, new AbortController().signal);
  assert.equal(rounds, 2);
});
