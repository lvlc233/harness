import { test } from "node:test";
import assert from "node:assert/strict";
import { validTokenUsage } from "../../src/contract/usage";
import { summarizeUsage } from "../../src/run/usage";
import { tokenCostUsd } from "../../src/contract/pricing";
import type { HarnessRun } from "../../src/contract/harness";

test("usage summary counts model messages and compaction events without double counting activities", () => {
  const usage = { inputTokens: 8, outputTokens: 2, totalTokens: 10, cacheReadTokens: 3, cacheWriteTokens: 1, reasoningTokens: 1 };
  assert(validTokenUsage(usage));
  assert(!validTokenUsage({ ...usage, reasoningTokens: 3 }));
  assert.equal(tokenCostUsd({ input: 1, output: 2 }, usage), 12 / 1_000_000);
  const estimate = { method: "utf8-bytes-v1", inputTokens: 12, outputTokens: 3, totalTokens: 15 } as const;
  const run = { transcript: [{ role: "assistant", content: "answer", usage }, { role: "assistant", content: "unknown", estimatedUsage: estimate }],
    events: [{ event: { type: "activity", label: "Model token usage", detail: JSON.stringify(usage) } },
      { event: { type: "activity", label: "Compaction token usage", detail: JSON.stringify(usage), status: "done" } }] } as HarnessRun;
  assert.deepEqual(summarizeUsage(run), { inputTokens: 16, outputTokens: 4, totalTokens: 20, cacheReadTokens: 6, cacheWriteTokens: 2, reasoningTokens: 2, reportedModelCalls: 1, unreportedModelCalls: 1, reportedCompactions: 1,
    estimated: { ...estimate, modelCalls: 1, compactions: 0 } });
});
