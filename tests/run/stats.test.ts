import { test } from "node:test";
import assert from "node:assert/strict";
import { runStats } from "../../src/run/stats";
import type { HarnessRun } from "../../src/contract/harness";

test("stats count response dates and exclude archived copies and inherited usage", () => {
  const usage = { inputTokens: 3, outputTokens: 2, totalTokens: 5, reasoningTokens: 1 };
  const run = {
    workspaceId: "project", boxId: "session", model: "model",
    metadata: { provider: "responses" }, transcript: [{ role: "assistant", usage }],
    events: [
      { time: Date.parse("2026-11-05T23:59:59Z"), event: { type: "activity", status: "done", label: "Model token usage", detail: JSON.stringify(usage) } },
      { time: Date.parse("2026-11-06T00:00:01Z"), event: { type: "activity", status: "done", label: "Model cost (USD)", detail: '{"usd":0.02}' } },
    ],
  } as HarnessRun;
  const resumed = { ...run, events: [], resumedFrom: "source" };
  const imported = { ...run, importedFrom: "source" };
  const stats = runStats([run, resumed, imported]);
  assert.deepEqual(stats.days.map(day => [day.date, day.totalTokens, day.usd]), [
    ["2026-11-06", 0, 0.02], ["2026-11-05", 5, null],
  ]);
  assert.equal(stats.models[0]?.totalTokens, 5);
  assert.equal(stats.models[0]?.reasoningTokens, 1);
  assert.equal(stats.days[0]?.reasoningTokens, undefined);
  assert.equal(stats.sessions[0]?.usd, 0.02);
  assert.equal(stats.sessions.length, 1);
});
