import { test } from "node:test";
import assert from "node:assert/strict";
import { auditTranscript } from "../src/domain/run-audit";

test("transcript audit distinguishes unknown outcomes from orphaned tool results", () => {
  const call = { role: "assistant" as const, content: null, tool_calls: [{ id: "call", type: "function" as const, function: { name: "write", arguments: "{}" } }] };
  assert.equal(auditTranscript([call]).unknownOutcomes[0].toolName, "write");
  const complete = auditTranscript([call, { role: "tool", tool_call_id: "call", content: "written" }]);
  assert.equal(complete.consistent, true); assert.equal(complete.unknownOutcomes.length, 0);
  assert.equal(auditTranscript([{ role: "tool", tool_call_id: "missing", content: "result" }]).consistent, false);
});
