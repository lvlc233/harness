import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessRuns } from "../scripts/harness-runs";

test("import validates version, preserves source and never schedules execution", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-import-"));
  const options = { executable: "unused", args: [], cwd: process.cwd(), env: {}, provider: "test", model: "test",
    executionPolicy: { mode: "plan" as const, osSandbox: false as const, toolPolicy: { terminal: "deny" as const } } };
  let executions = 0;
  const runs = new HarnessRuns(directory, options, () => { executions++; throw Error("must not execute"); });
  await runs.initialize();
  const source = { id: "12345678-1234-1234-1234-123456789abc", cwd: process.cwd(), workspaceId: "w", boxId: "b", permission: "ask", prompt: "archive", model: "test", status: "completed", createdAt: 1, updatedAt: 1, events: [], transcript: [{ role: "user", content: "archive" }] };
  const imported = await runs.importRecord({ schemaVersion: 1, run: source });
  assert.notEqual(imported.id, source.id);
  assert.equal(imported.schemaVersion, 1);
  assert.equal(JSON.parse(await readFile(join(directory, imported.id + ".json"), "utf8")).schemaVersion, 1);
  assert.equal(imported.resumedFrom, source.id);
  assert.deepEqual(imported.transcript?.map(({ messageId, createdAt, sourceRunId, ...message }) => {
    assert(messageId);
    assert.equal(createdAt, source.createdAt);
    assert.equal(sourceRunId, imported.id);
    return message;
  }), source.transcript);
  assert.equal(executions, 0);
  assert.equal(runs.latest("w").id, imported.id);
  await runs.rename(imported.id, "归档会话");
  assert.equal(runs.get(imported.id).title, "归档会话");
  assert.equal(runs.search("归档会话")[0].id, imported.id);
  await assert.rejects(runs.rename(imported.id, " "));
  await assert.rejects(runs.create({ workspaceId: "w", boxId: "blocked", cwd: directory, permission: "ask", prompt: "execute", mode: "execute" }), /mode/i);
  assert.throws(() => runs.latest("other"));
  const matches = runs.search("archive");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].id, imported.id);
  assert.equal(runs.search("absent").length, 0);
  const pathRun = await runs.importRecord({ schemaVersion: 1, run: { ...source, transcript: [{ role: "user", content: 'C:\\work\\x.ts "quoted"' }] } });
  assert.equal(runs.search('C:\\work\\x.ts "quoted"')[0].id, pathRun.id);
  assert.equal(runs.search("archive", "other").length, 0);
  assert.throws(() => runs.search(" "));
  await assert.rejects(runs.importRecord({ schemaVersion: 2, run: source }));
  await assert.rejects(runs.importRecord({ schemaVersion: 1, run: { ...source, status: "running" } }));
  const withRequest = await runs.importRecord({ schemaVersion: 1, run: {
    ...source, events: [{ seq: 1, time: 1, event: { type: "request", request: {
      id: "old-approval", kind: "approval", title: "Old approval", description: "Archive", status: "pending",
    } } }],
  } });
  assert.equal(runs.requests(withRequest.id).length, 0);
  const restored = new HarnessRuns(directory, options);
  await restored.initialize();
  assert.equal(restored.get(imported.id).title, "归档会话");
  assert.deepEqual(restored.get(imported.id).transcript, imported.transcript);
  const fork = await runs.fork(imported.id, 0, "different direction");
  assert.equal(fork.resumedFrom, imported.id);
  assert.equal(fork.forkMessageIndex, 0);
  assert(runs.tree("w").some(node => node.id === fork.id && node.parentId === imported.id && node.forkMessageIndex === 0));
  assert.deepEqual(fork.transcript, imported.transcript);
  assert.notEqual(fork.boxId, imported.boxId);
  assert.equal(fork.metadata?.provider, "test");
  assert.equal(fork.metadata?.nodeVersion, process.version);
  assert(fork.metadata?.harnessVersion);
  assert.equal(fork.metadata?.executionPolicy?.mode, "plan");
  assert.equal(fork.metadata?.executionPolicy?.toolPolicy.terminal, "deny");
  const restrictedResume = await runs.resume(imported.id, "continue planning");
  assert.equal(restrictedResume.mode, "plan");
  assert.equal(runs.get(imported.id).prompt, "archive");
  await assert.rejects(runs.fork(imported.id, 99, "bad index"));
  await runs.close();
  await restored.close();
});
