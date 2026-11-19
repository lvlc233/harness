import { test } from "node:test";
import assert from "node:assert/strict";
import { NativeRuntime } from "../../src/kernel/loop";
import { identifyMessages } from "../../src/contract/message-projection";
import type { RunMessage } from "../../src/contract/harness";
import { validRunRecord } from "../../src/run/record";

test("structured history projects tool pairs and attachment references through the runtime", async () => {
  const history: RunMessage[] = [
    { role: "user", content: null, parts: [{ type: "text", text: "inspect" }, { type: "attachment", outputId: "a".repeat(64), name: "trace.txt", mediaType: "text/plain" }] },
    { role: "assistant", content: null, parts: [{ type: "tool-call", callId: "call", name: "read", arguments: "{}" }] },
    { role: "tool", content: null, parts: [{ type: "tool-result", callId: "call", text: "actual result" }] },
  ];
  const record = { id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", workspaceId: "w", boxId: "b", cwd: process.cwd(), model: "m", permission: "ask", prompt: "continue", status: "completed", createdAt: 1, updatedAt: 1, events: [], transcript: history };
  assert(validRunRecord(record));
  assert.equal(validRunRecord({ ...record, transcript: [{ ...history[1], tool_calls: [{ id: "other", type: "function", function: { name: "read", arguments: "{}" } }] }] }), false);
  const runtime = new NativeRuntime({ maxSteps: 1, tools: [], history,
    async generate(messages) {
      assert.match(messages[0].content!, /Attachment "trace.txt"/);
      assert.equal(messages[1].tool_calls?.[0].id, "call");
      assert.equal(messages[2].tool_call_id, "call");
      assert.equal(messages[2].content, "actual result");
      return { role: "assistant", content: "done" };
    },
  });
  await runtime.run("continue", () => {}, AbortSignal.timeout(5000));
  assert.equal(history[0].content, null);
});

test("stable identities survive inheritance and compaction uses a message anchor over legacy counts", async () => {
  const history: RunMessage[] = [
    { role: "system", content: "rules" }, { role: "user", content: "old" },
    { role: "assistant", content: "old reply" }, { role: "user", content: "keep" },
    { role: "assistant", content: "kept reply" },
  ];
  identifyMessages(history, "source", 1);
  const copied = structuredClone(history);
  copied.push({ role: "user", content: "new" });
  identifyMessages(copied, "next", 2, history);
  assert.equal(copied[3].messageId, history[3].messageId);
  assert.equal(copied[5].sourceRunId, "next");
  history.push({ role: "user", origin: "host", content: "summary", compactedContext: { keepMessages: 999, firstKeptMessageId: history[3].messageId } });
  const runtime = new NativeRuntime({ maxSteps: 1, tools: [], history,
    checkpoint: async messages => { assert(messages.every(message => message.messageId)); },
    async generate(messages) {
      assert(messages.every(message => message.messageId === undefined && message.createdAt === undefined && message.sourceRunId === undefined));
      assert(!messages.some(message => message.content === "old"));
      assert(messages.some(message => message.content === "keep"));
      assert(messages.some(message => message.content === "summary"));
      return { role: "assistant", content: "done" };
    },
  });
  await runtime.run("continue", () => {}, AbortSignal.timeout(5000));
});
