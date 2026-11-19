import { test } from "node:test";
import assert from "node:assert/strict";
import { validRequest } from "../../src/contract/protocol-validation";

test("resolved requests require actual decisions and matching nonblank required answers", () => {
  const approval = { id: "a", title: "approve", kind: "approval", description: "operation", status: "resolved" };
  assert.equal(validRequest(approval), false);
  assert(validRequest({ ...approval, decision: "deny" }));
  const question = { id: "q", title: "question", kind: "input", status: "resolved", fields: [{ id: "code", label: "code", required: true }] };
  for (const answers of [undefined, {}, { code: " " }, { code: "valid", unknown: "extra" }])
    assert.equal(validRequest({ ...question, answers }), false);
  assert(validRequest({ ...question, answers: { code: "valid" } }));
  assert(validRequest({ ...question, status: "expired" }));
});
