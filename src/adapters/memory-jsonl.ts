/**
 * 记忆的 JSON Lines 实现：每个作用域一个文件，一行一条记录。
 *
 * 追加即落盘；读时按行解析。文件名用作用域 id 的摘要，记录里保留原值，读回时校验，
 * 防止两条不同的 id 命中同一个文件。材料对这里不透明，原样写入、原样读回。
 */
import { createHash } from "node:crypto";
import { mkdir, open, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { MemoryRecord, MemoryScope } from "../contract/record";
import type { Memory } from "../constitution/memory";

const fileName = (scope: MemoryScope, scopeId: string) =>
  `${scope}-${createHash("sha256").update(scopeId).digest("hex").slice(0, 32)}.jsonl`;

export function createJsonlMemory<Material>(directory: string): Memory<Material> {
  /** 同一文件的追加串行执行：并发开会打乱行序。 */
  const queues = new Map<string, Promise<unknown>>();
  /** 每个作用域下一个可用的序号；首次用到时按文件行数初始化。 */
  const next = new Map<string, number>();
  const file = (scope: MemoryScope, scopeId: string) => join(directory, fileName(scope, scopeId));
  const serial = (path: string, task: () => Promise<void>) => {
    const previous = queues.get(path) ?? Promise.resolve();
    const nextTask = previous.then(task);
    queues.set(path, nextTask.then(() => {}, () => {}));
    return nextTask;
  };
  const count = async (path: string) => {
    try {
      const text = await readFile(path, "utf8");
      return text.split("\n").filter(line => line.trim()).length;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  };

  return {
    async append(draft) {
      const path = file(draft.scope, draft.scopeId);
      await serial(path, async () => {
        await mkdir(directory, { recursive: true });
        const key = `${draft.scope}:${draft.scopeId}`;
        let index = next.get(key);
        if (index === undefined) {
          index = await count(path);
          next.set(key, index);
        }
        const handle = await open(path, "a");
        try {
          await handle.writeFile(JSON.stringify({ ...draft, index }) + "\n", "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        next.set(key, index + 1);
      });
    },
    async read(scope, scopeId) {
      const path = file(scope, scopeId);
      let text: string;
      try {
        text = await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
      const records: MemoryRecord<Material>[] = [];
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        const record = JSON.parse(line) as MemoryRecord<Material>;
        if (record.scope !== scope || record.scopeId !== scopeId)
          throw new Error("Memory record belongs to another scope");
        records.push(record);
      }
      return records;
    },
    async list(scope) {
      let names: string[];
      try {
        names = await readdir(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
      const ids = new Set<string>();
      for (const name of names) {
        if (!name.startsWith(`${scope}-`) || !name.endsWith(".jsonl")) continue;
        const text = await readFile(join(directory, name), "utf8");
        const first = text.split("\n").find(line => line.trim());
        if (!first) continue;
        const record = JSON.parse(first) as MemoryRecord<unknown>;
        if (record.scope === scope) ids.add(record.scopeId);
      }
      return [...ids];
    },
  };
}
