/**
 * 记忆的抽象构成：材料记在哪个跨度上、怎么读写。
 *
 * 材料对这里不透明：只要求可序列化。介质（内存、文件）由实现决定。
 */
import type { MemoryDraft, MemoryRecord, MemoryScope } from "../contract/record";

/** 记忆的读写端。 */
export type Memory<Material> = Readonly<{
  append(draft: MemoryDraft<Material>): Promise<void>;
  /** 按作用域读回记录，顺序即写入顺序。 */
  read(scope: MemoryScope, scopeId: string): Promise<readonly MemoryRecord<Material>[]>;
  /** 某个作用域下已经出现过的所有 id。 */
  list(scope: MemoryScope): Promise<readonly string[]>;
}>;
