import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HarnessRuns } from "../scripts/harness-runs";
import type { RuntimeFactory, RuntimeOptions } from "../scripts/runtime-contract";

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
  const runs = new HarnessRuns(directory, { cwd: directory, env: {}, provider: "test", model: "test" }, () => ({
    async run(_prompt, emit) {
      await gate;
      for (let i = 0; i < 500; i++) emit({ type: "text", text: String(i) });
    }, async stop() {}, async respond() {},
  }));
  const writes = new Set<string>();
  const watcher = watch(directory, (_event, name) => { if (name?.endsWith(".tmp")) writes.add(String(name)); });
  const failures: unknown[] = [];
  try {
    await runs.initialize();
    const run = await runs.create({ cwd: directory, workspaceId: "w", boxId: "b", permission: "ask", prompt: "stream" });
    let published = 0;
    const done = new Promise<void>(accept => runs.subscribe(run.id, row => {
      try {
        const disk = JSON.parse(readFileSync(join(directory, run.id + ".json"), "utf8"));
        assert.deepEqual(disk.events[row.seq - 1], row);
        published++;
      } catch (error) { failures.push(error); }
      if (row.event.type === "done") accept();
    }));
    release();
    await done;
    await runs.close();
    await new Promise(done => setTimeout(done, 30));
    assert.deepEqual(failures, []);
    assert.equal(published, 501);
    const snapshots = [...writes].filter(name => name.startsWith(`.${run.id}.json.`));
    assert(snapshots.length > 0 && snapshots.length < 10, `Expected a bounded number of snapshots, got ${snapshots.length}`);
    const disk = JSON.parse(await readFile(join(directory, run.id + ".json"), "utf8"));
    assert.equal(disk.status, "completed");
    assert.equal(disk.events.length, 501);
  } finally { release(); await runs.close(); watcher.close(); await rm(directory, { recursive: true, force: true }); }
});
