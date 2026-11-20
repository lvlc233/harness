import assert from "node:assert/strict";
import test from "node:test";
import { contextOf, fold, type FoldOptions } from "../src/agent/context.ts";
import type { Model, ModelItem } from "../src/providers/contract.ts";
import { createMemoryBackend, createStorage, type Session } from "../src/storage/session.ts";

const options: FoldOptions = { foldAfter: 100, keepRecent: 1, mode: "m" };

function summarizer(text = "摘要"): Model {
  return { id: "fake", async ask() { return { kind: "final", text }; } };
}

const said = (text: string): ModelItem => ({ kind: "text", from: "outside", text });
const call = (id: string): ModelItem => ({ kind: "tool-call", call: { id, name: "read_file", input: {} } });
const result = (id: string): ModelItem => ({
  kind: "tool-result",
  call: { id, name: "read_file", input: {} },
  value: "内容",
});

async function sessionWith(items: readonly ModelItem[]): Promise<Session> {
  const storage = createStorage(createMemoryBackend());
  const session = await storage.create("w");
  for (const item of items) await session.append({ kind: "item", item }, "m");
  return session;
}

test("折叠不把调用和结果拆开", async () => {
  const session = await sessionWith([said("读一下"), call("c1"), result("c1")]);

  // 只要留一条的话，留下的第一条会是一条没有调用的结果；折叠线要往前退一格。
  const summary = await fold(session, summarizer(), options, new AbortController().signal);
  assert.equal(summary, "摘要");

  const events = await session.events();
  const foldRecord = events.find(event => event.kind === "fold");
  assert.ok(foldRecord && foldRecord.kind === "fold");
  assert.equal(foldRecord.through, 0);

  const kept = contextOf(events).items;
  assert.deepEqual(kept, [call("c1"), result("c1")]);
});

test("孤零零的结果不进上下文", () => {
  const events = [
    { seq: 0, at: 1, mode: "m", kind: "item", item: call("c1") },
    { seq: 1, at: 2, mode: "m", kind: "item", item: result("c1") },
    { seq: 2, at: 3, mode: "m", kind: "fold", through: 0, summary: "前面那次调用折了" },
    { seq: 3, at: 4, mode: "m", kind: "item", item: said("接着") },
  ] as unknown as Parameters<typeof contextOf>[0];

  assert.deepEqual(contextOf(events).items, [said("接着")]);
});
