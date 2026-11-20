import assert from "node:assert/strict";
import test from "node:test";
import { agentMode, type Agent } from "../src/agent/mode.ts";
import { createAssembly } from "../src/harness/assembly.ts";
import type { Model, ModelReply } from "../src/providers/contract.ts";
import { modelsCapability } from "../src/providers/plugin.ts";
import { skillsCapability } from "../src/skills/plugin.ts";
import { storageCapability, type Storage } from "../src/storage/plugin.ts";
import {
  createMemoryBackend,
  interruptOpenTurn,
  turnIsOpen,
} from "../src/storage/session.ts";
import type { SessionEvent } from "../src/storage/session.ts";
import { toolsCapability } from "../src/tools/registry.ts";

async function mounted(model: Model) {
  const assembly = createAssembly();
  await assembly.load([
    { id: "tools", plugin: toolsCapability },
    { id: "skills", plugin: skillsCapability },
    { id: "storage", plugin: storageCapability(createMemoryBackend()) },
    { id: "models", plugin: modelsCapability([{ id: "fake", open: () => model }]) },
    { id: "mode", plugin: agentMode({ name: "读一读", provider: "fake", model: "m" }) },
  ]);
  return { assembly, agent: assembly.get<Agent>("agent")!, storage: assembly.get<Storage>("storage")! };
}

test("判断落定：只有工具调用和结果不算落定", () => {
  const event = (seq: number, record: object): SessionEvent =>
    ({ seq, at: seq, mode: "m", ...record }) as unknown as SessionEvent;

  assert.equal(turnIsOpen([]), false);
  assert.equal(turnIsOpen([event(0, { kind: "turn" })]), true);
  assert.equal(turnIsOpen([
    event(0, { kind: "turn" }),
    event(1, { kind: "item", item: { kind: "text", from: "outside", text: "在吗" } }),
    event(2, { kind: "item", item: { kind: "text", from: "agent", text: "在" } }),
  ]), false);
  assert.equal(turnIsOpen([
    event(0, { kind: "turn" }),
    event(1, { kind: "item", item: { kind: "tool-call", call: { id: "a", name: "x", input: {} } } }),
  ]), true);
  assert.equal(turnIsOpen([
    event(0, { kind: "turn" }),
    event(1, { kind: "interrupt" }),
  ]), false);
});

test("一轮还在跑，就不许开第二轮", async () => {
  let release!: (reply: ModelReply) => void;
  const gate = new Promise<ModelReply>(resolve => { release = resolve; });
  let asked!: () => void;
  const reached = new Promise<void>(resolve => { asked = resolve; });
  const model: Model = {
    id: "fake",
    ask: () => {
      asked();
      return gate;
    },
  };

  const { assembly, agent, storage } = await mounted(model);
  try {
    const session = await storage.create("w");
    const first = agent.turn(session, "第一轮", new AbortController().signal);
    // 等第一轮真的问到模型（那时日志里已经有它那条没落定的 turn）。
    await reached;

    const second = await agent.turn(session, "第二轮", new AbortController().signal);
    assert.equal(second.type, "error");
    if (second.type === "error") assert.match(second.message, /还没落定/);

    release({ kind: "final", text: "好了" });
    assert.deepEqual(await first, { type: "final", text: "好了" });
  } finally {
    await assembly.dispose();
  }
});

test("崩掉的一轮可以标记成打断，然后接着走", async () => {
  const model: Model = { id: "fake", async ask() { return { kind: "final", text: "接着" }; } };
  const { assembly, agent, storage } = await mounted(model);
  try {
    const session = await storage.create("w");
    // 模拟进程被砍：turn 落了，但没有任何收尾。
    await session.append({ kind: "turn" }, "读一读");
    await session.append({ kind: "item", item: { kind: "text", from: "outside", text: "崩之前" } }, "读一读");

    const blocked = await agent.turn(session, "再来", new AbortController().signal);
    assert.equal(blocked.type, "error");

    assert.equal(await interruptOpenTurn(session, "读一读"), true);
    const result = await agent.turn(session, "再来", new AbortController().signal);
    assert.deepEqual(result, { type: "final", text: "接着" });

    // 打断那次没有编一句谁都没说过的话，条目全是真说过的。
    const texts = (await session.events()).flatMap(event =>
      event.kind === "item" && event.item.kind === "text" ? [event.item.text] : []);
    assert.deepEqual(texts, ["崩之前", "再来", "接着"]);
  } finally {
    await assembly.dispose();
  }
});
