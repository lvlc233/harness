import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssembly } from "../src/harness/assembly.ts";
import { createLocalSandbox, type Sandbox } from "../src/sandbox/sandbox.ts";
import { fileTools } from "../src/tools/files.ts";
import { toolsCapability, type ToolRegistry } from "../src/tools/registry.ts";

/** 被 kill 掉的子进程会短暂占着自己的 cwd，删目录要等它退干净。 */
async function cleanup(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise(wait => setTimeout(wait, 200));
    }
  }
}

async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "harness-sandbox-"));
}

test("本机目录：读、写、列都在里面", async () => {
  const dir = await workspace();
  try {
    const sandbox = createLocalSandbox(dir);
    await sandbox.write("a/b.txt", "内容");
    assert.equal(await sandbox.read("a/b.txt"), "内容");
    assert.deepEqual(await sandbox.list("a"), [{ name: "b.txt", kind: "file" }]);
    assert.deepEqual(await sandbox.list("."), [{ name: "a", kind: "dir" }]);
  } finally {
    await cleanup(dir);
  }
});

test("本机目录：越界的路径走不到底下", async () => {
  const dir = await workspace();
  try {
    const sandbox = createLocalSandbox(dir);
    await assert.rejects(sandbox.read("../secret"), /路径越界/);
    await assert.rejects(sandbox.write("../out.txt", "x"), /路径越界/);
    await assert.rejects(sandbox.list(".."), /路径越界/);
  } finally {
    await cleanup(dir);
  }
});

test("本机目录：命令在里面跑，拿到输出和退出码", async () => {
  const dir = await workspace();
  try {
    const sandbox = createLocalSandbox(dir);
    const result = await sandbox.run(`"${process.execPath}" -e "console.log(process.cwd())"`);
    assert.equal(result.code, 0);
    assert.equal(result.stdout.trim().toLowerCase(), dir.toLowerCase());

    const failed = await sandbox.run(`"${process.execPath}" -e "process.exit(3)"`);
    assert.equal(failed.code, 3);
  } finally {
    await cleanup(dir);
  }
});

test("本机目录：超时会停下，取消也会停下", async () => {
  const dir = await workspace();
  try {
    const sandbox = createLocalSandbox(dir);
    const timed = await sandbox.run(`"${process.execPath}" -e "setTimeout(()=>{}, 5000)"`, { timeoutMs: 100 });
    assert.equal(timed.code, -1);

    const controller = new AbortController();
    const running = sandbox.run(`"${process.execPath}" -e "setTimeout(()=>{}, 5000)"`, { signal: controller.signal });
    controller.abort(new Error("收手"));
    await assert.rejects(running, /收手/);
  } finally {
    await cleanup(dir);
  }
});

/** 一个完全在内存里的位置，用来证明工具不依赖底下是什么。 */
function memorySandbox(): Sandbox {
  const files = new Map<string, string>();
  return {
    name: "memory",
    root: "/memory",
    async read(path) {
      const found = files.get(path);
      if (found === undefined) throw new Error(`没有这个文件：${path}`);
      return found;
    },
    async write(path, content) {
      files.set(path, content);
    },
    async list(path) {
      const prefix = path === "." ? "" : `${path}/`;
      const seen = new Map<string, "file" | "dir">();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const [head, ...tail] = rest.split("/");
        seen.set(head, tail.length > 0 ? "dir" : "file");
      }
      return [...seen].map(([name, kind]) => ({ name, kind }));
    },
    async run(command) {
      return { code: 0, stdout: `memory ran: ${command}`, stderr: "" };
    },
  };
}

test("换一个位置，文件工具照样能用", async () => {
  const assembly = createAssembly();
  const memory = memorySandbox();
  await assembly.load([
    { id: "tools", plugin: toolsCapability },
    { id: "sandbox", plugin: { install: host => host.provide("sandbox", memory) } },
    { id: "files", plugin: fileTools },
  ]);

  const tools = assembly.get<ToolRegistry>("tools")!;
  const signal = new AbortController().signal;
  await tools.call({ id: "1", name: "write_file", input: { path: "x/y.txt", content: "在内存里" } }, signal);
  const outcome = await tools.call({ id: "2", name: "read_file", input: { path: "x/y.txt" } }, signal);

  assert.deepEqual(outcome, { type: "ok", value: "在内存里" });
  await assembly.dispose();
});
