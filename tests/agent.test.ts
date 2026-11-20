import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentMode, type Agent } from "../src/agent/mode.ts";
import { createAssembly, type Plugin } from "../src/harness/assembly.ts";
import type { Model, ModelReply, ModelRequest } from "../src/providers/contract.ts";
import { modelsCapability } from "../src/providers/plugin.ts";
import { localSandbox } from "../src/sandbox/plugin.ts";
import { skillsCapability } from "../src/skills/plugin.ts";
import { skillTools } from "../src/skills/tools.ts";
import type { SkillRegistry } from "../src/skills/skill.ts";
import { storageCapability, type Storage } from "../src/storage/plugin.ts";
import { createMemoryBackend, itemsOf } from "../src/storage/session.ts";
import { fileTools } from "../src/tools/files.ts";
import { toolsCapability } from "../src/tools/registry.ts";

/** 按剧本回话的模型，顺便把每次请求记下来。 */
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

type MountOptions = Readonly<{ name?: string; maxSteps?: number; instructions?: string; skill?: boolean; model?: Model }>;

/** 一条直接登记进去的 skill，不走目录。 */
function skillFixture(): Plugin {
  return {
    needs: ["skills"],
    install(host) {
      const skills = host.get<SkillRegistry>("skills")!;
      host.effect(skills.add({ name: "deploy", description: "怎么发版", body: async () => "先跑检查再发" }));
    },
  };
}

async function mounted(script: readonly ModelReply[], dir: string, options: MountOptions = {}) {
  const fake = scripted(script);
  const assembly = createAssembly();
  await assembly.load([
    { id: "tools", plugin: toolsCapability },
    { id: "sandbox", plugin: localSandbox(dir) },
    { id: "files", plugin: fileTools },
    { id: "skills", plugin: skillsCapability },
    ...(options.skill ? [{ id: "skill-tools", plugin: skillTools }, { id: "skill-fixture", plugin: skillFixture() }] : []),
    { id: "storage", plugin: storageCapability(createMemoryBackend()) },
    { id: "models", plugin: modelsCapability([{ id: "fake", open: () => options.model ?? fake.model }]) },
    {
      id: "mode",
      plugin: agentMode({
        name: options.name ?? "读一读",
        provider: "fake",
        model: "m",
        ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
        ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
      }),
    },
  ]);
  return { assembly, fake, agent: assembly.get<Agent>("agent")! };
}

test("一轮里模型直接给结论：日志里留下人和 agent 各一句", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-agent-"));
  try {
    const { assembly, fake, agent } = await mounted([
      { kind: "final", text: "好", usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } },
    ], dir, { instructions: "别废话" });
    const storage = assembly.get<Storage>("storage")!;
    const session = await storage.create("w");

    const result = await agent.turn(session, "在吗", new AbortController().signal);
    assert.deepEqual(result, { type: "final", text: "好" });

    const events = await session.events();
    assert.deepEqual(events.map(event => event.kind), ["turn", "item", "usage", "item"]);
    assert.deepEqual(itemsOf(events), [
      { kind: "text", from: "outside", text: "在吗" },
      { kind: "text", from: "agent", text: "好" },
    ]);
    assert.deepEqual(events.map(event => event.mode), ["读一读", "读一读", "读一读", "读一读"]);
    assert.deepEqual(events[2].kind === "usage" ? events[2].usage.totalTokens : undefined, 5);

    assert.equal(fake.requests[0].instructions, "别废话");
    assert.deepEqual(fake.requests[0].tools?.map(tool => tool.name).sort(), ["list_dir", "read_file", "write_file"]);

    await assembly.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("模型要调工具：真跑一遍，结果写回日志，再问一次", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-agent-"));
  await writeFile(join(dir, "a.txt"), "内容", "utf8");
  const call = { id: "c1", name: "read_file", input: { path: "a.txt" } };
  try {
    const { assembly, fake, agent } = await mounted([
      { kind: "tool-calls", calls: [call], continuation: [{ kind: "native", protocol: "fake", value: { step: 1 } }] },
      { kind: "final", text: "读到了" },
    ], dir);

    const storage = assembly.get<Storage>("storage")!;
    const session = await storage.create("w");

    const result = await agent.turn(session, "读一下", new AbortController().signal);
    assert.deepEqual(result, { type: "final", text: "读到了" });

    const events = await session.events();
    assert.deepEqual(itemsOf(events), [
      { kind: "text", from: "outside", text: "读一下" },
      { kind: "tool-call", call },
      { kind: "tool-result", call, value: "内容" },
      { kind: "text", from: "agent", text: "读到了" },
    ]);

    // 第二次请求带上了续接片段（留在这一轮里）和工具结果。
    const second = fake.requests[1].items;
    assert.deepEqual(second.at(-2), { kind: "native", protocol: "fake", value: { step: 1 } });
    assert.deepEqual(second.at(-1), { kind: "tool-result", call, value: "内容" });

    await assembly.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("问了 maxSteps 次还没结论：给错误，不往日志里编一句话", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-agent-"));
  const call = { id: "c", name: "list_dir", input: { path: "." } };
  const loop: ModelReply = { kind: "tool-calls", calls: [call], continuation: [] };
  try {
    const { assembly, agent } = await mounted([loop, loop, loop], dir, { name: "转圈", maxSteps: 2 });

    const storage = assembly.get<Storage>("storage")!;
    const session = await storage.create("w");

    const result = await agent.turn(session, "转吧", new AbortController().signal);
    assert.equal(result.type, "error");
    if (result.type !== "error") return;
    assert.match(result.message, /2 次/);

    const events = await session.events();
    assert.equal(itemsOf(events).filter(item => item.kind === "text" && item.from === "agent").length, 0);
    assert.ok(events.every(event => event.mode === "转圈"));
    assert.equal(events.at(-1)?.kind, "error");

    await assembly.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("skill 进指令位，正文靠 read_skill 取", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-agent-"));
  const call = { id: "c1", name: "read_skill", input: { name: "deploy" } };
  try {
    const { assembly, fake, agent } = await mounted([
      { kind: "tool-calls", calls: [call], continuation: [{ kind: "native", protocol: "fake", value: { step: 1 } }] },
      { kind: "final", text: "照做了" },
    ], dir, { skill: true });

    const storage = assembly.get<Storage>("storage")!;
    const session = await storage.create("w");
    const result = await agent.turn(session, "怎么发版", new AbortController().signal);
    assert.deepEqual(result, { type: "final", text: "照做了" });

    // 目录在指令位里：名字和描述，正文不在。
    const instructions = fake.requests[0].instructions ?? "";
    assert.match(instructions, /deploy/);
    assert.match(instructions, /怎么发版/);
    assert.doesNotMatch(instructions, /先跑检查再发/);

    // 正文要模型自己调工具来取。
    const events = await session.events();
    const outcome = events.find(event => event.kind === "item" && event.item.kind === "tool-result");
    assert.ok(outcome && outcome.kind === "item" && outcome.item.kind === "tool-result");
    assert.equal(outcome.item.value, "先跑检查再发");

    await assembly.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("一轮能把增量报出来，但日志里只落完整的话", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-agent-"));
  try {
    const deltas: string[] = [];
    const streaming: Model = {
      id: "fake",
      async ask(_request, _signal, observer) {
        observer?.onText?.("半");
        observer?.onText?.("句话");
        return { kind: "final", text: "半句话" };
      },
    };

    const { assembly, agent } = await mounted([], dir, { model: streaming });
    const session = await (assembly.get<Storage>("storage")!).create("w");

    const result = await agent.turn(session, "说点什么", new AbortController().signal, {
      onText: delta => deltas.push(delta),
    });

    assert.deepEqual(result, { type: "final", text: "半句话" });
    assert.deepEqual(deltas, ["半", "句话"]);
    assert.deepEqual(itemsOf(await session.events()).at(-1), { kind: "text", from: "agent", text: "半句话" });

    await assembly.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("打断这一轮：结果是 cancelled，日志里记 interrupt，不记成错误", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-agent-"));
  try {
    const hanging: Model = {
      id: "fake",
      ask(_request, signal) {
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    };

    const { assembly, agent } = await mounted([], dir, { model: hanging });
    const session = await (assembly.get<Storage>("storage")!).create("w");

    const controller = new AbortController();
    const running = agent.turn(session, "慢慢想", controller.signal);
    controller.abort(new Error("收手"));

    assert.deepEqual(await running, { type: "cancelled" });
    const events = await session.events();
    assert.equal(events.at(-1)?.kind, "interrupt");
    assert.equal(events.filter(event => event.kind === "error").length, 0);

    await assembly.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
