import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { contextOf, sizeOf } from "../src/agent/context.ts";
import { agentMode, type Agent } from "../src/agent/mode.ts";
import { createAssembly } from "../src/harness/assembly.ts";
import type { Model, ModelReply, ModelRequest } from "../src/providers/contract.ts";
import { modelsCapability } from "../src/providers/plugin.ts";
import { localSandbox } from "../src/sandbox/plugin.ts";
import { skillsCapability } from "../src/skills/plugin.ts";
import { storageCapability, type Storage } from "../src/storage/plugin.ts";
import { createMemoryBackend, itemsOf, type SessionEvent } from "../src/storage/session.ts";
import { fileTools } from "../src/tools/files.ts";
import { toolsCapability } from "../src/tools/registry.ts";

function scripted(script: readonly ModelReply[]): { model: Model; requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  const queue = [...script];
  return {
    requests,
    model: {
      id: "fake",
      async ask(request) {
        requests.push(request);
        const reply = queue.shift();
        if (!reply) throw new Error("剧本用完了");
        return reply;
      },
    },
  };
}

async function mounted(script: readonly ModelReply[], dir: string, foldAfter: number, keepRecent: number) {
  const fake = scripted(script);
  const assembly = createAssembly();
  await assembly.load([
    { id: "tools", plugin: toolsCapability },
    { id: "sandbox", plugin: localSandbox(dir) },
    { id: "files", plugin: fileTools },
    { id: "skills", plugin: skillsCapability },
    { id: "storage", plugin: storageCapability(createMemoryBackend()) },
    { id: "models", plugin: modelsCapability([{ id: "fake", open: () => fake.model }]) },
    { id: "mode", plugin: agentMode({ name: "读一读", provider: "fake", model: "m", foldAfter, keepRecent }) },
  ]);
  return { assembly, fake, agent: assembly.get<Agent>("agent")! };
}

test("拼上下文：最后一次折叠之前的条目被摘置换掉", () => {
  const events = [
    { seq: 0, at: 1, mode: "m", kind: "item", item: { kind: "text", from: "outside", text: "一" } },
    { seq: 1, at: 2, mode: "m", kind: "item", item: { kind: "text", from: "agent", text: "二" } },
    { seq: 2, at: 3, mode: "m", kind: "fold", through: 1, summary: "前面那些" },
    { seq: 3, at: 4, mode: "m", kind: "item", item: { kind: "text", from: "outside", text: "三" } },
  ] as unknown as SessionEvent[];

  const context = contextOf(events);
  assert.equal(context.summary, "前面那些");
  assert.deepEqual(context.items, [{ kind: "text", from: "outside", text: "三" }]);
  assert.ok(sizeOf(context) > 0);
});

test("够短就不折，日志里没有 fold", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-fold-"));
  try {
    const { assembly, agent } = await mounted([{ kind: "final", text: "好" }], dir, 10_000, 2);
    const session = await (assembly.get<Storage>("storage")!).create("w");
    await agent.turn(session, "在吗", new AbortController().signal);

    assert.equal((await session.events()).filter(event => event.kind === "fold").length, 0);
    await assembly.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("够长就折一次：日志一条不删，下一次请求只带摘要和最近的条目", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-fold-"));
  await writeFile(join(dir, "a.txt"), "甲", "utf8");
  const call = { id: "c1", name: "read_file", input: { path: "a.txt" } };
  const longAnswer = "读到了" + "x".repeat(200);
  try {
    const { assembly, fake, agent } = await mounted([
      { kind: "tool-calls", calls: [call], continuation: [] },
      { kind: "final", text: longAnswer },
      { kind: "final", text: "压缩后的要点" },
      { kind: "final", text: "接着说" },
    ], dir, 300, 2);

    const session = await (assembly.get<Storage>("storage")!).create("w");
    await agent.turn(session, "读一下", new AbortController().signal);
    const before = await session.events();
    const beforeItems = itemsOf(before);
    assert.ok(beforeItems.length > 2);

    await agent.turn(session, "再说一句", new AbortController().signal);

    const events = await session.events();
    const folds = events.filter(event => event.kind === "fold");
    assert.equal(folds.length, 1);
    const folded = folds[0];
    assert.equal(folded.kind === "fold" ? folded.summary : undefined, "压缩后的要点");

    // 折叠只是记了一条，原来那些条目一条没少、顺序也没变。
    assert.deepEqual(itemsOf(events).slice(0, beforeItems.length), beforeItems);
    assert.ok(itemsOf(events).length > beforeItems.length);

    // 折叠那次调用没有工具；真正的那次只带摘要和最近两条条目。
    const summarize = fake.requests[2];
    assert.equal(summarize.tools, undefined);
    assert.match(summarize.instructions ?? "", /压成一段要点/);

    const real = fake.requests[3];
    assert.deepEqual(real.items, [
      { kind: "text", from: "agent", text: longAnswer },
      { kind: "text", from: "outside", text: "再说一句" },
    ]);
    assert.equal(contextOf(events).summary, "压缩后的要点");
    assert.match(real.instructions ?? "", /压缩后的要点/);

    await assembly.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("轮内也会折：工具结果堆起来就折，续接片段不再发出去", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-fold-"));
  await writeFile(join(dir, "big.txt"), "x".repeat(600), "utf8");
  const call = { id: "c1", name: "read_file", input: { path: "big.txt" } };
  try {
    const { assembly, fake, agent } = await mounted([
      {
        kind: "tool-calls",
        calls: [call],
        continuation: [{ kind: "native", protocol: "fake", value: { blob: "y".repeat(50) } }],
      },
      { kind: "final", text: "轮内摘要" },
      { kind: "final", text: "答" },
    ], dir, 400, 1);

    const session = await (assembly.get<Storage>("storage")!).create("w");
    const result = await agent.turn(session, "读大文件", new AbortController().signal);
    assert.deepEqual(result, { type: "final", text: "答" });

    const events = await session.events();
    const folds = events.filter(event => event.kind === "fold");
    assert.equal(folds.length, 1);
    assert.equal(folds[0].kind === "fold" ? folds[0].summary : undefined, "轮内摘要");

    // 折叠发生在这一轮写完之前。
    const answered = events.filter(
      event => event.kind === "item" && event.item.kind === "text" && event.item.from === "agent",
    ).at(-1);
    assert.ok(answered !== undefined && folds[0].seq < answered.seq);

    // 折叠之后的请求变短了，而且不再带只在内存里的续接片段。
    const last = fake.requests[2];
    assert.ok(last.items.every(item => item.kind !== "native"));
    assert.ok(last.items.length <= 2);
    assert.match(last.instructions ?? "", /轮内摘要/);

    await assembly.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
