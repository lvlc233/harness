/**
 * 记忆的内存实现：进程内保存，重启即失。
 *
 * 给短命的 harness 和测试用；要跨重启就换 jsonl 那份。
 */
import type { MemoryDraft, MemoryRecord, MemoryScope } from "../contract/record";
import type { Memory } from "../constitution/memory";

export function createVolatileMemory<Material>(): Memory<Material> {
  const buckets = new Map<string, MemoryRecord<Material>[]>();
  const key = (scope: MemoryScope, scopeId: string) => `${scope}:${scopeId}`;
  return {
    async append(draft: MemoryDraft<Material>) {
      const bucket = buckets.get(key(draft.scope, draft.scopeId)) ?? [];
      bucket.push({ ...draft, index: bucket.length });
      buckets.set(key(draft.scope, draft.scopeId), bucket);
    },
    async read(scope, scopeId) {
      return buckets.get(key(scope, scopeId)) ?? [];
    },
    async list(scope) {
      const ids = new Set<string>();
      for (const id of buckets.keys()) {
        if (id.startsWith(`${scope}:`)) ids.add(id.slice(scope.length + 1));
      }
      return [...ids];
    },
  };
}
