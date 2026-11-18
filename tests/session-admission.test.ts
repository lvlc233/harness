import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HarnessRuns } from "../scripts/harness-runs";
import { validRunRecord } from "../scripts/run-record";
import { readStoredRun } from "../scripts/run-storage";
import type { RuntimeFactory } from "../scripts/runtime-contract";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "harness-admission-"));
  let executions = 0;
  const options = { cwd: directory, env: {}, provider: "test", model: "test", supportsCompaction: true };
  const factory: RuntimeFactory = (options, checkpoint) => ({
    async run(prompt) {
      executions++;
      await checkpoint?.([...(options.history ?? []), { role: "user", content: prompt }, { role: "assistant", content: "answer" }]);
    }, async stop() {}, async respond() {},
  });
  let runs = new HarnessRuns(directory, options, factory);
  await runs.initialize();
  const input = { cwd: directory, workspaceId: "w", boxId: "b", permission: "ask" as const, prompt: "first" };
  return {
    get runs() { return runs; }, directory, input, get executions() { return executions; },
    async wait(id: string) {
      for (let i = 0; i < 200; i++) {
        if (runs.eventBatch(id, 0).terminal) return;
        await new Promise(done => setTimeout(done, 5));
      }
      throw new Error("Run did not finish");
    },
    async restart() { await runs.close(); runs = new HarnessRuns(directory, options, factory); await runs.initialize(); },
    async close() { await runs.close(); await rm(directory, { recursive: true, force: true }); },
  };
}

test("request identity survives concurrent admission, changed heads, restart and archive import", async () => {
  const f = await fixture();
  try {
    const session = await f.runs.createSession({ workspaceId: "w" });
    const input = { ...f.input, sessionId: session.id, clientRequestId: "request", expectedHeadRunId: null };
    const [first, duplicate] = await Promise.all([f.runs.create(input), f.runs.create(input)]);
    assert.equal(duplicate.id, first.id);
    await f.wait(first.id);
    const second = await f.runs.create({ ...f.input, sessionId: session.id, prompt: "second" }); await f.wait(second.id);
    assert.equal((await f.runs.create({ ...input, prompt: "ignored retry payload" })).id, first.id);
    await assert.rejects(f.runs.create({ ...input, boxId: "other" }), /another session or box/);
    await f.restart();
    assert.equal((await f.runs.create(input)).id, first.id);
    assert.equal(f.executions, 2);
    const imported = await f.runs.importRecord({ schemaVersion: 1, run: f.runs.get(first.id) });
    assert.equal(imported.clientRequestId, undefined);
    assert.equal(imported.clientRequestSessionId, undefined);
    await f.runs.archiveSession(session.id);
    await assert.rejects(f.runs.create(input), /删除/);
  } finally { await f.close(); }
});

test("expected head rejects stale appends while omitted expectations remain compatible", async () => {
  const f = await fixture();
  try {
    const session = await f.runs.createSession({ workspaceId: "w" });
    const first = await f.runs.create({ ...f.input, sessionId: session.id, expectedHeadRunId: null }); await f.wait(first.id);
    await assert.rejects(f.runs.create({ ...f.input, sessionId: session.id, expectedHeadRunId: null }), /head has changed/);
    const second = await f.runs.create({ ...f.input, sessionId: session.id, expectedHeadRunId: first.id }); await f.wait(second.id);
    const third = await f.runs.create({ ...f.input, sessionId: session.id }); await f.wait(third.id);
    assert.equal(f.runs.getSession(session.id).headRunId, third.id);
  } finally { await f.close(); }
});

test("historical compaction preserves the current head and current-head compaction succeeds", async () => {
  const f = await fixture();
  try {
    const first = await f.runs.create(f.input); await f.wait(first.id);
    const second = await f.runs.create({ ...f.input, sessionId: first.sessionId, prompt: "second" }); await f.wait(second.id);
    await assert.rejects(f.runs.compact(first.id), /current session head/);
    assert.equal(f.runs.getSession(first.sessionId!).headRunId, second.id);
    const compacted = await f.runs.compact(second.id); await f.wait(compacted.id);
    assert.equal(f.runs.getSession(first.sessionId!).headRunId, compacted.id);
    assert(f.runs.sessionMessages(first.sessionId!).data.some(message => message.content === "second"));
  } finally { await f.close(); }
});

test("message identities reject duplicates in imports and stored indexes while legacy messages remain valid", async () => {
  const f = await fixture();
  try {
    const run = await f.runs.create(f.input); await f.wait(run.id);
    const record = f.runs.get(run.id);
    const duplicate = { ...record, transcript: [record.transcript![0], record.transcript![0]] };
    assert.equal(validRunRecord(duplicate), false);
    await assert.rejects(f.runs.importRecord({ schemaVersion: 1, run: duplicate }), /valid terminal/);
    assert(validRunRecord({ ...record, transcript: [{ role: "user", content: "legacy" }, { role: "assistant", content: "legacy" }] }));
    const path = join(f.directory, run.id + ".json");
    const stored = JSON.parse(await readFile(path, "utf8"));
    const originalRefs = [...stored.transcriptRefs];
    stored.transcriptRefs = [stored.transcriptRefs[0], stored.transcriptRefs[0]];
    stored.transcriptMessageIds = [stored.transcriptMessageIds[0], stored.transcriptMessageIds[0]];
    await writeFile(path, JSON.stringify(stored));
    assert("issue" in await readStoredRun(f.directory, run.id + ".json", undefined, true));
    stored.transcriptRefs = originalRefs;
    await writeFile(path, JSON.stringify(stored));
    assert("issue" in await readStoredRun(f.directory, run.id + ".json", undefined, true));
  } finally { await f.close(); }
});
