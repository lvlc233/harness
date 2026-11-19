import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HarnessRuns } from "../../src/run/runs";
import { NativeRuntime } from "../../src/kernel/loop";
import { MessageStream } from "../../src/contract/message-stream";
import { RunItemReducer } from "../../clients/web/src/shared/harness-session";
import { recoveryContext } from "../../src/kernel/recovery-context";
import type { RunMessage } from "../../src/contract/harness";
import type { HostEvent } from "../../src/contract/protocol";
import type { RuntimeFactory } from "../../src/contract/runtime";

test("cold pages read selected objects and session observation crosses runs and restarts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-cold-observe-"));
  const options = { cwd: directory, env: {}, provider: "fixture", model: "fixture" };
  const factory: RuntimeFactory = (options, checkpoint) => ({
    async run(prompt, emit) {
      await checkpoint?.([...(options.history ?? []), { role: "user", content: prompt }, { role: "assistant", content: "result" }]);
      emit({ type: "text", text: "result" });
    }, async stop() {}, async respond() {},
  });
  let runs = new HarnessRuns(directory, options, factory);
  const wait = async (id: string) => { for (let i = 0; i < 200; i++) {
    if (runs.get(id).status === "completed" && runs.eventBatch(id, 0).terminal) return;
    await new Promise(done => setTimeout(done, 5));
  } throw new Error("run did not complete"); };
  try {
    await runs.initialize();
    const input = { cwd: directory, workspaceId: "w", boxId: "b", permission: "ask" as const, prompt: "one" };
    const first = await runs.create(input); await wait(first.id);
    const sessionId = first.sessionId!;
    const initial = runs.sessionEventBatch(sessionId);
    assert(initial.data.some(row => row.event.type === "done"));
    const cursor = initial.next!;
    const second = await runs.create({ ...input, sessionId, prompt: "two" }); await wait(second.id);
    const next = runs.sessionEventBatch(sessionId, cursor);
    assert(next.data.every(row => row.runId === second.id));
    assert.equal(next.data[0].seq, 0);
    await runs.close();
    runs = new HarnessRuns(directory, options, factory); await runs.initialize();
    assert.deepEqual(runs.sessionEventBatch(sessionId, cursor), next);
    const manifest = JSON.parse(await readFile(join(directory, second.id + ".json"), "utf8"));
    const object = join(directory, "messages", manifest.transcriptRefs.at(-1) + ".json");
    await rename(object, object + ".held");
    assert.equal(runs.listSessions().length, 1);
    assert.equal(runs.list().length, 2);
    assert.equal(runs.sessionMessages(sessionId, 1).data[0].content, "one");
    assert.equal(runs.sessionMessage(sessionId, manifest.transcriptMessageIds[0]).content, "one");
    assert.throws(() => runs.get(second.id));
    assert.equal(runs.getStorageIssues()[0].runId, second.id);
    await rename(object + ".held", object);
  } finally { await runs.close(); await rm(directory, { recursive: true, force: true }); }
});

test("attempt settlement shares persisted identity and client replay deduplicates text", async () => {
  const events: HostEvent[] = [];
  let saved: RunMessage[] = [];
  const runtime = new NativeRuntime({ maxSteps: 1, tools: [], checkpoint: async messages => { saved = structuredClone(messages); },
    async generate(_messages, _tools, _signal, stream) { stream?.("hel"); stream?.("lo"); return { role: "assistant", content: "hello" }; },
  });
  await runtime.run("hi", event => events.push(event), AbortSignal.timeout(5000));
  const settled = events.find(event => event.type === "message" && event.status === "completed");
  assert(settled?.type === "message");
  assert.equal(saved.at(-1)?.messageId, settled.messageId);
  assert.equal(saved.at(-1)?.attemptId, settled.attemptId);
  const fold = new MessageStream();
  for (const event of [...events, ...events]) fold.accept(event);
  assert.equal(fold.accept(settled)?.text, "hello");
  const rows = events.map((event, index) => ({ event, seq: index + 1, time: index }));
  const client = new RunItemReducer(); client.apply(rows); client.apply(rows);
  assert.deepEqual(client.items.filter(item => item.kind === "assistant").map(item => item.text), ["hello"]);
  const controller = new AbortController();
  const cancelled: HostEvent[] = [];
  const interrupted = new NativeRuntime({ maxSteps: 1, tools: [], async generate(_m, _t, _s, stream) {
    stream?.("partial"); controller.abort(); throw new Error("cancelled");
  } });
  await assert.rejects(interrupted.run("hi", event => cancelled.push(event), controller.signal));
  assert(cancelled.some(event => event.type === "message" && event.status === "cancelled"));
  assert(!cancelled.some(event => event.type === "message" && event.status === "completed"));
});

test("working state reconstructs recorded references and unknown jobs without execution", () => {
  const state = recoveryContext([{ role: "assistant", content: null, tool_calls: [{ id: "read", type: "function", function: { name: "read", arguments: '{"path":"src/a.ts"}' } }] }],
    [{ id: "job", status: "unknown", statusDetail: "completion unconfirmed" }]);
  assert(state.includes("src/a.ts"));
  assert(state.includes('"status":"unknown"'));
  assert(state.includes("Verify their current state"));
});
