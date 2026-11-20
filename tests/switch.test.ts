import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { answerMode } from "../src/agent/answer.ts";
import { agentMode, type Agent } from "../src/agent/mode.ts";
import { createAssembly, type Row } from "../src/harness/assembly.ts";
import type { Model, ModelReply, ModelRequest } from "../src/providers/contract.ts";
import { modelsCapability } from "../src/providers/plugin.ts";
import { localSandbox } from "../src/sandbox/plugin.ts";
import { skillsCapability } from "../src/skills/plugin.ts";
import { storageCapability, type Storage } from "../src/storage/plugin.ts";
import { createMemoryBackend } from "../src/storage/session.ts";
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

test("同一个会话，换一个模式接着说，历史照样在", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-switch-"));
  await writeFile(join(dir, "a.txt"), "甲", "utf8");

  const calling = scripted([
    {
      kind: "tool-calls",
      calls: [{ id: "c1", name: "read_file", input: { path: "a.txt" } }],
      continuation: [{ kind: "native", protocol: "fake", value: { step: 1 } }],
    },
    { kind: "final", text: "文件里是甲" },
  ]);
  const answering = scripted([{ kind: "final", text: "你刚才读了一个文件" }]);

  // 介质活得比模式长：换模式时它不该跟着消失。
  const backend = createMemoryBackend();
  const withTools: Row[] = [
    { id: "tools", plugin: toolsCapability },
    { id: "sandbox", plugin: localSandbox(dir) },
    { id: "files", plugin: fileTools },
    { id: "skills", plugin: skillsCapability },
    { id: "storage", plugin: storageCapability(backend) },
    { id: "models", plugin: modelsCapability([{ id: "fake", open: () => calling.model }]) },
    { id: "mode", plugin: agentMode({ name: "读一读", provider: "fake", model: "m" }) },
  ];
  const answeringOnly: Row[] = [
    { id: "storage", plugin: storageCapability(backend) },
    { id: "models", plugin: modelsCapability([{ id: "fake", open: () => answering.model }]) },
    { id: "mode", plugin: answerMode({ name: "答话", provider: "fake", model: "m" }) },
  ];

  const assembly = createAssembly();
  try {
    await assembly.load(withTools);
    const session = await (assembly.get<Storage>("storage")!).create("w");
    const first = await (assembly.get<Agent>("agent")!).turn(session, "读一下 a.txt", new AbortController().signal);
    assert.deepEqual(first, { type: "final", text: "文件里是甲" });

    // 换模式：整串换掉，工具不在了。
    await assembly.replace(answeringOnly);
    assert.equal(assembly.get("tools"), undefined);

    // 同一个会话从新的存储入口打开。
    const reopened = await (assembly.get<Storage>("storage")!).open(session.id);
    assert.ok(reopened);
    const second = await (assembly.get<Agent>("agent")!).turn(reopened, "刚才干了什么", new AbortController().signal);
    assert.deepEqual(second, { type: "final", text: "你刚才读了一个文件" });

    // 第二个模式看到了第一个模式留下的整段历史，而且它没有工具。
    const items = answering.requests[0].items;
    assert.deepEqual(items.map(item => item.kind), ["text", "tool-call", "tool-result", "text", "text"]);
    assert.equal(answering.requests[0].tools, undefined);

    // 日志里两条记录的写法不同，但都在一条线上。
    const events = await reopened.events();
    assert.deepEqual(events.map(event => event.mode), [...Array(5).fill("读一读"), ...Array(3).fill("答话")]);
    assert.deepEqual(events.filter(event => event.kind === "turn").map(event => event.mode), ["读一读", "答话"]);

    await assembly.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
