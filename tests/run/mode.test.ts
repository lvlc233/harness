import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessRuns } from "../../src/run/runs";
import { activeRun } from "../../src/contract/harness";

test("plan continuation stays restricted until an explicit execution request", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-mode-"));
  const modes: unknown[] = [];
  const runs = new HarnessRuns(directory, { cwd: directory, model: "fixture", provider: "fixture", env: {},
    executionPolicy: { mode: "execute", osSandbox: false, toolPolicy: {} } }, options => {
    modes.push(options.executionPolicy?.mode);
    return { async run() {}, async stop() {}, async respond() {} };
  });
  await runs.initialize();
  try {
    const source = await runs.importRecord({ schemaVersion: 1, run: { id: "12345678-1234-1234-1234-123456789abc", cwd: directory,
      workspaceId: "w", boxId: "b", permission: "ask", mode: "plan", prompt: "plan", model: "fixture", status: "completed", createdAt: 1, updatedAt: 1, events: [], transcript: [{ role: "user", content: "plan" }] } });
    const continued = await runs.resume(source.id, "continue");
    for (let attempt = 0; attempt < 100 && activeRun(runs.get(continued.id).status); attempt++) await new Promise(accept => setTimeout(accept, 10));
    assert.equal(runs.get(continued.id).status, "completed");
    const approved = await runs.resume(source.id, "implement the approved plan", "execute");
    assert.equal(approved.mode, "execute");
    assert.deepEqual(modes, ["plan", "execute"]);
    assert.equal(runs.get(source.id).mode, "plan");
  } finally { await runs.close(); }
});

test("run plan mode reaches custom factories even without a service policy", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-custom-mode-"));
  let received: unknown;
  const runs = new HarnessRuns(directory, { cwd: directory, model: "fixture", provider: "fixture", env: {} }, options => {
    received = options.executionPolicy?.mode;
    return { async run() {}, async stop() {}, async respond() {} };
  });
  await runs.initialize();
  try {
    const run = await runs.create({ cwd: directory, workspaceId: "w", boxId: "b", prompt: "plan", permission: "ask", mode: "plan" });
    assert.equal(received, "plan");
    assert.equal(run.metadata?.executionPolicy?.mode, "plan");
  } finally { await runs.close(); }
});
