import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { compatibleProvider } from "../scripts/kernel/provider";
import { NativeRuntime } from "../scripts/kernel/runtime";
import { validRunRecord } from "../scripts/run-record";
import type { HostEvent } from "../src/domain/protocol";

function sse(frames: object[]) {
  return frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n";
}

async function listening(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

test("streamed reasoning becomes reasoning events and never enters reply text or context", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sse([
      { choices: [{ delta: { reasoning_content: "先想" } }] },
      { choices: [{ delta: { reasoning_content: "" } }] },
      { choices: [{ delta: { reasoning: "再想" } }] },
      { choices: [{ delta: { content: "答案" } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
    ]));
  });
  const baseUrl = await listening(server);
  try {
    const runtime = new NativeRuntime({
      maxSteps: 1,
      textOnly: true,
      tools: [],
      generate: compatibleProvider({ baseUrl, model: "fixture", maxTokens: 100, timeoutMs: 5000 }),
    });
    const events: HostEvent[] = [];
    await runtime.run("test", event => events.push(event), new AbortController().signal);
    const reasoning = events.filter((event): event is Extract<HostEvent, { type: "reasoning" }> => event.type === "reasoning");
    assert.equal(reasoning.map(event => event.text).join(""), "先想再想");
    assert(reasoning.every(event => event.text.length > 0));
    const text = events.filter((event): event is Extract<HostEvent, { type: "text" }> => event.type === "text");
    assert.equal(text.map(event => event.text).join(""), "答案");
    assert(!text.some(event => event.text.includes("想")));
    assert(events.findIndex(event => event.type === "reasoning") < events.findIndex(event => event.type === "text"));
  } finally {
    await close(server);
  }
});

test("cancelling a streamed reasoning turn emits no done event and fabricates nothing", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "思考中" } }] })}\n\n`);
  });
  const baseUrl = await listening(server);
  try {
    const controller = new AbortController();
    const runtime = new NativeRuntime({
      maxSteps: 1,
      textOnly: true,
      tools: [],
      generate: compatibleProvider({ baseUrl, model: "fixture", maxTokens: 100, timeoutMs: 5000 }),
    });
    const events: HostEvent[] = [];
    await assert.rejects(runtime.run("test", event => {
      events.push(event);
      if (event.type === "reasoning") controller.abort();
    }, AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])));
    assert.deepEqual(events.filter(event => event.type === "reasoning").map(event => (event as { text: string }).text), ["思考中"]);
    assert(!events.some(event => event.type === "done"));
  } finally {
    await close(server);
  }
});

test("a persisted reasoning event passes run record validation", () => {
  const record = {
    id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    workspaceId: "w",
    boxId: "b",
    cwd: process.cwd(),
    model: "m",
    permission: "ask",
    prompt: "test",
    status: "completed",
    createdAt: 1,
    updatedAt: 1,
    events: [
      { seq: 1, time: 1, event: { type: "text", text: "answer" } },
      { seq: 2, time: 2, event: { type: "reasoning", text: "thought" } },
      { seq: 3, time: 3, event: { type: "done" } },
    ],
  };
  assert(validRunRecord(record));
  assert.equal(validRunRecord({
    ...record,
    events: [{ seq: 1, time: 1, event: { type: "reasoning", text: 1 } }],
  }), false);
});
