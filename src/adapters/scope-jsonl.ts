/**
 * 作用域的 JSON Lines 实现：一个文件一行一个作用域，只追加。
 *
 * 创建时检查 id 是否已被占用；读回按写入顺序。
 */
import { mkdir, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Scope, ScopeStore } from "../constitution/scope";

export function createJsonlScopes(directory: string): ScopeStore {
  const path = join(directory, "scopes.jsonl");
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <Result>(task: () => Promise<Result>): Promise<Result> => {
    const next = queue.then(task);
    queue = next.then(() => {}, () => {});
    return next;
  };
  const read = async (): Promise<readonly Scope[]> => {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return text.split("\n").filter(line => line.trim()).map(line => JSON.parse(line) as Scope);
  };

  return {
    create: scope => serial(async () => {
      if (!scope.id.trim()) throw new Error("Scope id is required");
      if (!scope.harness.trim()) throw new Error("Scope harness is required");
      if (!scope.organization.trim()) throw new Error("Scope organization is required");
      const existing = await read();
      if (existing.some(item => item.id === scope.id)) throw new Error(`Scope already exists: ${scope.id}`);
      await mkdir(directory, { recursive: true });
      const handle = await open(path, "a");
      try {
        await handle.writeFile(JSON.stringify(scope) + "\n", "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
    }),
    get: async id => (await read()).find(item => item.id === id),
    list: read,
  };
}
