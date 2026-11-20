import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssembly } from "../src/harness/assembly.ts";
import { localSandbox } from "../src/sandbox/plugin.ts";
import type { ToolOutcome } from "../src/tools/contract.ts";
import { fileTools } from "../src/tools/files.ts";
import { createToolRegistry, toolsCapability, type ToolRegistry } from "../src/tools/registry.ts";

async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "harness-tools-"));
}

function ok(outcome: ToolOutcome): unknown {
  assert.equal(outcome.type, "ok");
  return outcome.type === "ok" ? outcome.value : undefined;
}

function failed(outcome: ToolOutcome): string {
  assert.equal(outcome.type, "error");
  return outcome.type === "error" ? outcome.message : "";
}

test("只挂工具能力时，没有工具", async () => {
  const assembly = createAssembly();
  await assembly.load([{ id: "tools", plugin: toolsCapability }]);

  assert.deepEqual(assembly.get<ToolRegistry>("tools")?.declare(), []);
  await assembly.dispose();
});

test("没有 sandbox 时，文件工具挂不上", async () => {
  const assembly = createAssembly();
  await assert.rejects(
    assembly.load([
      { id: "tools", plugin: toolsCapability },
      { id: "files", plugin: fileTools },
    ]),
    /sandbox/,
  );
  await assembly.dispose();
});

test("文件工具是装进能力里的三行", async () => {
  const dir = await workspace();
  const assembly = createAssembly();
  await assembly.load([
    { id: "tools", plugin: toolsCapability },
    { id: "sandbox", plugin: localSandbox(dir) },
    { id: "files", plugin: fileTools },
  ]);

  const tools = assembly.get<ToolRegistry>("tools");
  assert.ok(tools);
  const names = tools.declare().map(definition => definition.name).sort();
  assert.deepEqual(names, ["list_dir", "read_file", "write_file"]);

  const read = tools.declare().find(definition => definition.name === "read_file");
  assert.equal(read?.input.kind, "json");

  await assembly.dispose();
  await rm(dir, { recursive: true, force: true });
});

test("写得进去，读得出来", async () => {
  const dir = await workspace();
  const assembly = createAssembly();
  await assembly.load([
    { id: "tools", plugin: toolsCapability },
    { id: "sandbox", plugin: localSandbox(dir) },
    { id: "files", plugin: fileTools },
  ]);

  const tools = assembly.get<ToolRegistry>("tools")!;
  const signal = new AbortController().signal;

  ok(await tools.call({ id: "1", name: "write_file", input: { path: "a/b.txt", content: "hi" } }, signal));
  assert.equal(ok(await tools.call({ id: "2", name: "read_file", input: { path: "a/b.txt" } }, signal)), "hi");
  assert.deepEqual(ok(await tools.call({ id: "3", name: "list_dir", input: { path: "a" } }, signal)), [
    { name: "b.txt", kind: "file" },
  ]);

  await assembly.dispose();
  await rm(dir, { recursive: true, force: true });
});

test("输入不合规时带字段名回来，不抛", async () => {
  const dir = await workspace();
  const assembly = createAssembly();
  await assembly.load([
    { id: "tools", plugin: toolsCapability },
    { id: "sandbox", plugin: localSandbox(dir) },
    { id: "files", plugin: fileTools },
  ]);

  const tools = assembly.get<ToolRegistry>("tools")!;
  const message = failed(
    await tools.call({ id: "1", name: "read_file", input: { path: 42 } }, new AbortController().signal),
  );
  assert.match(message, /path/);

  await assembly.dispose();
  await rm(dir, { recursive: true, force: true });
});

test("没有加载的工具，和带着输入错误的调用，都变成错误结果", async () => {
  const tools = createToolRegistry();
  const signal = new AbortController().signal;

  assert.match(failed(await tools.call({ id: "1", name: "nope", input: {} }, signal)), /nope/);

  tools.add({
    definition: { id: "read_file", name: "read_file", description: "", input: { kind: "json", schema: {} } },
    execute: async () => "never",
  });
  assert.match(
    failed(await tools.call({ id: "2", name: "read_file", input: {}, inputError: "参数不是 JSON" }, signal)),
    /参数不是 JSON/,
  );
});

test("工具执行抛错时变成错误结果", async () => {
  const dir = await workspace();
  const assembly = createAssembly();
  await assembly.load([
    { id: "tools", plugin: toolsCapability },
    { id: "sandbox", plugin: localSandbox(dir) },
    { id: "files", plugin: fileTools },
  ]);

  const tools = assembly.get<ToolRegistry>("tools")!;
  const message = failed(
    await tools.call({ id: "1", name: "read_file", input: { path: "../../etc/passwd" } }, new AbortController().signal),
  );
  assert.match(message, /路径越界/);

  await assembly.dispose();
  await rm(dir, { recursive: true, force: true });
});

test("卸下之后，工具跟着没了", async () => {
  const dir = await workspace();
  const assembly = createAssembly();
  await assembly.load([
    { id: "tools", plugin: toolsCapability },
    { id: "sandbox", plugin: localSandbox(dir) },
    { id: "files", plugin: fileTools },
  ]);
  const tools = assembly.get<ToolRegistry>("tools")!;
  assert.equal(tools.declare().length, 3);

  await assembly.dispose();
  assert.deepEqual(tools.declare(), []);
  await rm(dir, { recursive: true, force: true });
});
