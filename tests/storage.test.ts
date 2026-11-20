import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssembly } from "../src/harness/assembly.ts";
import { createFileBackend } from "../src/storage/file-backend.ts";
import { storageCapability, type Storage } from "../src/storage/plugin.ts";
import { createMemoryBackend, createStorage, itemsOf, type StorageBackend } from "../src/storage/session.ts";

const said = (text: string) => ({ kind: "text" as const, from: "outside" as const, text });
const answered = (text: string) => ({ kind: "text" as const, from: "agent" as const, text });
const item = (value: ReturnType<typeof said> | ReturnType<typeof answered>) =>
  ({ kind: "item" as const, item: value });

async function behaves(backend: StorageBackend): Promise<void> {
  const storage = createStorage(backend);
  const session = await storage.create("w1");
  assert.equal(session.workspace, "w1");

  const first = await session.append(item(said("你好")), "chat");
  const second = await session.append({ kind: "turn" }, "plan");
  assert.deepEqual([first.seq, second.seq], [0, 1]);
  assert.equal(second.mode, "plan");
  assert.deepEqual(itemsOf(await session.events()), [said("你好")]);

  // 四种记录都存得住，读回来种类不变。
  await session.append({ kind: "usage", usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } }, "chat");
  await session.append({ kind: "error", message: "坏了" }, "chat");
  assert.deepEqual((await session.events()).map(event => event.kind), ["item", "turn", "usage", "error"]);

  // 同一会话并发追加，序号也不撞。
  const many = await Promise.all(
    Array.from({ length: 8 }, (_, index) => session.append(item(said(`n${index}`)), "chat")),
  );
  assert.deepEqual(many.map(event => event.seq).sort((left, right) => left - right), [4, 5, 6, 7, 8, 9, 10, 11]);
  assert.deepEqual(itemsOf(await session.events()).at(-1), said("n7"));

  // 分区：另一个工作区不会混进来。
  const other = await storage.create("w2");
  await other.append(item(said("那边")), "chat");

  const w1 = await storage.list("w1");
  assert.equal(w1.length, 1);
  assert.equal(w1[0].events, 12);
  assert.equal((await storage.list()).length, 2);

  const reopened = await storage.open(session.id);
  assert.equal(reopened?.workspace, "w1");
  assert.equal((await reopened!.events()).length, 12);
}

test("内存介质：会话、顺序、分区、四种记录", async () => {
  await behaves(createMemoryBackend());
});

test("文件介质：同样的事情，重启之后还在", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-storage-"));
  try {
    await behaves(createFileBackend(dir));

    // 换一个实例读同一个目录，等于重启。
    const restarted = createStorage(createFileBackend(dir));
    const all = await restarted.list();
    assert.equal(all.length, 2);
    for (const summary of all) {
      const session = await restarted.open(summary.id);
      assert.equal((await session!.events()).length, summary.events);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("存储能力：别的插件按名字取到它", async () => {
  const seen: number[] = [];
  const assembly = createAssembly();
  await assembly.load([
    { id: "storage", plugin: storageCapability(createMemoryBackend()) },
    {
      id: "writer",
      plugin: {
        needs: ["storage"],
        async install(host) {
          const storage = host.get<Storage>("storage");
          assert.ok(storage);
          const session = await storage.create("w");
          await session.append(item(said("hi")), "chat");
          seen.push((await session.events()).length);
        },
      },
    },
  ]);

  assert.deepEqual(seen, [1]);
  await assembly.dispose();
});
