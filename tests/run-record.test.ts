import { test } from "node:test";
import assert from "node:assert/strict";
import { validRunRecord } from "../scripts/run-record";

test("restored runs validate permissions, event order and transcript shape before admission", () => {
  const record = {
    id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    workspaceId: "w",
    boxId: "b",
    cwd: process.cwd(),
    model: "m",
    permission: "ask",
    prompt: "test",
    status: "completed",
    createdAt: 1,
    updatedAt: 1,
    events: [{ seq: 1, time: 1, event: { type: "done" } }],
  };
  assert(validRunRecord(record));
  assert(validRunRecord({ ...record, schemaVersion: 1 }));
  assert.equal(validRunRecord({ ...record, schemaVersion: 2 }), false);
  assert.equal(validRunRecord({ ...record, schemaVersion: "1" }), false);
  for (const corrupted of [
    { ...record, permission: "yolo" },
    { ...record, cwd: "../outside" },
    { ...record, events: [{ seq: 5, time: 1, event: { type: "done" } }] },
    { ...record, transcript: [{ role: "unknown", content: "bad" }] },
  ])
    assert.equal(validRunRecord(corrupted), false);
});
