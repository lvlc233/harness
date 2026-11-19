import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HarnessRuns } from "../../src/run/runs";
import type { RuntimeFactory, RuntimeOptions } from "../../src/contract/runtime";

test("session append inherits context and provider identity and excludes parallel boxes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-session-identity-"));
  const seen: RuntimeOptions[] = [];
  const factory: RuntimeFactory = (options, checkpoint) => ({
    async run(prompt, _emit, signal) {
      seen.push(options);
      if (prompt === "hold") await new Promise<void>(done => signal.addEventListener("abort", () => done(), { once: true }));
      else await checkpoint?.([{ role: "user", content: prompt }, { role: "assistant", content: "saved answer" }]);
    }, async stop() {}, async respond() {},
  });
  const runs = new HarnessRuns(directory, { cwd: directory, env: {}, provider: "test", model: "test" }, factory);
  try {
    await runs.initialize();
    const input = { cwd: directory, workspaceId: "w", boxId: "first", permission: "ask" as const, prompt: "first" };
    const first = await runs.create(input);
    while (runs.get(first.id).status !== "completed") await new Promise(done => setTimeout(done, 5));
    const next = await runs.create({ ...input, boxId: "second", sessionId: first.sessionId, prompt: "hold" });
    while (!seen.some(options => options.runId === next.id)) await new Promise(done => setTimeout(done, 5));
    const context = seen.find(options => options.runId === next.id)!;
    assert.equal(context.sessionId, first.sessionId);
    assert.equal(context.history?.at(-1)?.content, "saved answer");
    assert.equal(runs.get(next.id).resumedFrom, first.id);
    await assert.rejects(runs.create({ ...input, boxId: "third", sessionId: first.sessionId }), /未结束|先结束|active/);
  } finally { await runs.close(); await rm(directory, { recursive: true, force: true }); }
});

test("failed joint admission recovers metadata without invoking runtime and purge redo is idempotent", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-session-transaction-"));
  const options = { cwd: directory, env: {}, provider: "test", model: "test" };
  let executions = 0;
  const factory: RuntimeFactory = () => ({ async run() { executions++; }, async stop() {}, async respond() {} });
  let runs = new HarnessRuns(directory, options, factory);
  try {
    await runs.initialize();
    await mkdir(join(directory, "sessions.json"));
    await assert.rejects(runs.create({ cwd: directory, workspaceId: "w", boxId: "b", permission: "ask", prompt: "task" }));
    assert.equal(runs.list().length, 0);
    assert.equal(executions, 0);
    const journal = JSON.parse(await readFile(join(directory, "sessions.json.transaction"), "utf8"));
    await runs.close();
    await rm(join(directory, "sessions.json"), { recursive: true });
    runs = new HarnessRuns(directory, options, factory);
    await runs.initialize();
    assert.equal(runs.list()[0].status, "interrupted");
    assert.equal(runs.list()[0].sessionId, journal.sessions[0].id);
    assert.equal(executions, 0);
    await runs.close();
    await writeFile(join(directory, "sessions.json.transaction"), JSON.stringify({ schemaVersion: 1, runs: [], sessions: [], deleted: [journal.runs[0].id] }));
    runs = new HarnessRuns(directory, options, factory);
    await runs.initialize();
    assert.deepEqual(runs.list(), []);
    assert.deepEqual(runs.listSessions(), []);
  } finally { await runs.close(); await rm(directory, { recursive: true, force: true }); }
});


test("stream bursts share disk snapshots and every published event is already durable", async () => {
  const { watch, readFileSync } = await import("node:fs");
  const directory = await mkdtemp(join(tmpdir(), "harness-stream-storage-"));
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  let published = 0;
  const failures: unknown[] = [];
  let acceptDone!: () => void;
  const done = new Promise<void>(accept => { acceptDone = accept; });
  let watching = false;
  let runs: HarnessRuns;
  runs = new HarnessRuns(directory, { cwd: directory, env: {}, provider: "test", model: "test" }, ({ runId }) => {
    if (!runId) throw new Error("Run options require a run id");
    // Subscribe while the run is being admitted so the queued-to-running state event is observed live.
    if (!watching) {
      watching = true;
      runs.subscribe(runId, row => {
        try {
          const disk = JSON.parse(readFileSync(join(directory, runId + ".json"), "utf8"));
          assert.deepEqual(disk.events[row.seq - 1], row);
          published++;
        } catch (error) { failures.push(error); }
        if (row.event.type === "done") acceptDone();
      });
    }
    return {
      async run(_prompt, emit) {
        await gate;
        for (let i = 0; i < 500; i++) emit({ type: "text", text: String(i) });
      }, async stop() {}, async respond() {},
    };
  });
  const writes = new Set<string>();
  const watcher = watch(directory, (_event, name) => { if (name?.endsWith(".tmp")) writes.add(String(name)); });
  try {
    await runs.initialize();
    const run = await runs.create({ cwd: directory, workspaceId: "w", boxId: "b", permission: "ask", prompt: "stream" });
    release();
    await done;
    await runs.close();
    await new Promise(done => setTimeout(done, 30));
    assert.deepEqual(failures, []);
    assert.equal(published, 503);
    const snapshots = [...writes].filter(name => name.startsWith(`.${run.id}.json.`));
    assert(snapshots.length > 0 && snapshots.length < 10, `Expected a bounded number of snapshots, got ${snapshots.length}`);
    const disk = JSON.parse(await readFile(join(directory, run.id + ".json"), "utf8"));
    assert.equal(disk.status, "completed");
    assert.equal(disk.events.length, 504);
  } finally { release(); await runs.close(); watcher.close(); await rm(directory, { recursive: true, force: true }); }
});


test("an empty failed first run permits another explicit task in its session", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-empty-session-"));
  let calls = 0;
  const runs = new HarnessRuns(directory, { cwd: directory, env: {}, provider: "test", model: "test" }, (_options, checkpoint) => ({
    async run(prompt) { calls++; if (calls === 1) throw new Error("initial failure"); await checkpoint?.([{ role: "user", content: prompt }]); },
    async stop() {}, async respond() {},
  }));
  try {
    await runs.initialize();
    const input = { cwd: directory, workspaceId: "w", boxId: "b", permission: "ask" as const, prompt: "first" };
    const first = await runs.create(input);
    while (runs.get(first.id).status !== "failed") await new Promise(done => setTimeout(done, 5));
    const next = await runs.create({ ...input, sessionId: first.sessionId, prompt: "retry explicitly" });
    while (runs.get(next.id).status !== "completed") await new Promise(done => setTimeout(done, 5));
    assert.equal(calls, 2);
    assert.equal(next.sessionId, first.sessionId);
    assert.equal(runs.get(next.id).transcript?.[0].content, "retry explicitly");
  } finally { await runs.close(); await rm(directory, { recursive: true, force: true }); }
});

test("session append carries queued steering and a model change notice", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-queued-session-"));
  const seen: RuntimeOptions[] = [];
  let started!: () => void;
  const ready = new Promise<void>(done => { started = done; });
  const runs = new HarnessRuns(directory, { cwd: directory, env: {}, provider: "test", model: "one", supportsSteering: true,
    selectModel: model => String(model) }, (options, checkpoint) => ({
    async run(prompt, _emit, signal) {
      seen.push(options);
      await checkpoint?.([...(options.history ?? []), { role: "user", content: prompt }]);
      if (prompt === "hold") { started(); await new Promise<void>(done => signal.addEventListener("abort", () => done(), { once: true })); }
    }, async stop() {}, async respond() {}, async steer() {},
  }));
  try {
    await runs.initialize();
    const input = { cwd: directory, workspaceId: "w", boxId: "b", permission: "ask" as const, prompt: "hold" };
    const first = await runs.create(input); await ready;
    const instruction = await runs.steer(first.id, "pending instruction");
    await runs.cancel(first.id);
    while (["queued", "running", "waiting"].includes(runs.get(first.id).status)) await new Promise(done => setTimeout(done, 5));
    const next = await runs.create({ ...input, sessionId: first.sessionId, prompt: "continue", model: "two" });
    while (runs.get(next.id).status !== "completed") await new Promise(done => setTimeout(done, 5));
    const history = seen.find(options => options.runId === next.id)!.history!;
    assert.equal(history.filter(message => message.instructionId === instruction.id).length, 1);
    assert(history.some(message => message.origin === "host" && message.content?.includes('"two"')));
  } finally { await runs.close(); await rm(directory, { recursive: true, force: true }); }
});

test("failed session metadata publication keeps the last committed view", async () => {
  for (const operation of ["update", "archive", "restore", "create"]) {
    const directory = await mkdtemp(join(tmpdir(), "harness-session-publication-"));
    const runs = new HarnessRuns(directory, { cwd: directory, env: {}, provider: "test", model: "test" });
    try {
      await runs.initialize();
      const session = await runs.createSession({ workspaceId: "w", title: "committed" });
      if (operation === "restore") await runs.archiveSession(session.id);
      const before = runs.listSessions(undefined, true);
      await rm(join(directory, "sessions.json")); await mkdir(join(directory, "sessions.json"));
      const action = operation === "update" ? runs.updateSession(session.id, { title: "unsaved", pinned: true }) :
        operation === "archive" ? runs.archiveSession(session.id) : operation === "restore" ? runs.restoreSession(session.id) :
        runs.createSession({ workspaceId: "w", title: "unsaved" });
      await assert.rejects(action);
      assert.deepEqual(runs.listSessions(undefined, true), before);
    } finally { await runs.close(); await rm(directory, { recursive: true, force: true }); }
  }
});


test("failed event persistence ends replay without exposing a sequence gap", async () => {
  const { rename } = await import("node:fs/promises");
  const directory = await mkdtemp(join(tmpdir(), "harness-event-durability-"));
  const records = join(directory, "runs");
  let finish!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>(done => { entered = done; });
  let publish!: (event: import("../../src/contract/protocol").HostEvent) => void;
  const runs = new HarnessRuns(records, { cwd: directory, env: {}, provider: "test", model: "test" }, () => ({
    async run(_prompt, emit) { publish = emit; entered(); await new Promise<void>(done => { finish = done; }); },
    async stop() {
      await rename(records, join(directory, "saved-runs"));
      await writeFile(records, "block writes");
      for (let index = 0; index < 4; index++) publish({ type: "text", text: "unpersisted" });
    }, async respond() {},
  }));
  try {
    await runs.initialize();
    const run = await runs.create({ cwd: directory, workspaceId: "w", boxId: "b", permission: "ask", prompt: "task" });
    await ready;
    const notifications: string[] = [];
    runs.subscribe(run.id, row => { notifications.push(row.event.type); });
    finish();
    while (runs.get(run.id).status !== "failed") await new Promise(done => setTimeout(done, 5));
    await runs.close();
    assert.equal(notifications.at(-1), "done");
    // Replay stops at the last durable row; asking past it must fail instead of skipping the gap.
    const durable = runs.eventBatch(run.id, 0).events.length;
    assert(durable > 0 && durable < runs.get(run.id).events.length);
    assert.throws(() => runs.eventBatch(run.id, durable), /保存失败/);
    assert(runs.get(run.id).events.length > 2);
  } finally { await runs.close(); await rm(directory, { recursive: true, force: true }); }
});


test("session heads persist and retry and historical resume keep explicit history sources", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-session-head-"));
  const options = { cwd: directory, env: {}, provider: "test", model: "test" };
  const factory: RuntimeFactory = (options, checkpoint) => ({
    async run(prompt) { await checkpoint?.([...(options.history ?? []), { role: "user", content: prompt }, { role: "assistant", content: "answer " + prompt }]); },
    async stop() {}, async respond() {},
  });
  let runs = new HarnessRuns(directory, options, factory);
  const wait = async (id: string) => { while (["queued", "running", "waiting"].includes(runs.get(id).status)) await new Promise(done => setTimeout(done, 5)); };
  try {
    await runs.initialize();
    const input = { cwd: directory, workspaceId: "w", boxId: "b", permission: "ask" as const, prompt: "first" };
    const first = await runs.create(input); await wait(first.id);
    const second = await runs.create({ ...input, sessionId: first.sessionId, prompt: "second" }); await wait(second.id);
    const retry = await runs.retry(first.id); await wait(retry.id);
    assert.notEqual(retry.sessionId, first.sessionId);
    assert.deepEqual(runs.get(retry.id).transcript?.map(message => message.content), ["first", "answer first"]);
    const historical = await runs.resume(first.id, "other direction"); await wait(historical.id);
    assert.notEqual(historical.sessionId, first.sessionId);
    assert.equal(runs.getSession(first.sessionId!).headRunId, second.id);
    const page = runs.sessionMessages(first.sessionId!, 1);
    assert.equal(page.data[0].content, "first");
    assert(page.next);
    assert.equal(runs.sessionMessages(first.sessionId!, 1, page.next!).data[0].content, "answer first");
    const selected = runs.sessionMessage(first.sessionId!, page.data[0].messageId!);
    const fork = await runs.fork(second.id, selected.messageId!, "fork"); await wait(fork.id);
    assert.equal(runs.getSession(fork.sessionId!).forkMessageId, selected.messageId);
    await runs.close();
    runs = new HarnessRuns(directory, options, factory); await runs.initialize();
    assert.equal(runs.getSession(first.sessionId!).headRunId, second.id);
    assert.equal(runs.sessionMessages(first.sessionId!, 1).data[0].messageId, selected.messageId);
  } finally { await runs.close(); await rm(directory, { recursive: true, force: true }); }
});


test("fork CLI accepts stable message IDs and rejects ambiguous positions", async () => {
  const { parseHarnessArgs } = await import("../../src/cli/cli");
  const id = "11111111-1111-4111-8111-111111111111";
  assert.equal(parseHarnessArgs(["fork", id, "--message-id", "stable-message", "--prompt", "continue"])["message-id"], "stable-message");
  assert.throws(() => parseHarnessArgs(["fork", id, "--message-id", "stable-message", "--message", "0", "--prompt", "continue"]), /Fork requires/);
});
