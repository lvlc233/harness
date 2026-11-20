/**
 * 记录元数据：材料记在哪个跨度、什么顺序、由哪次运行产生。
 *
 * 只描述元数据。材料本身由组织方式定义，这一层不解释。
 */

/** 记忆的作用域取值。 */
export type MemoryScope = "run" | "session";

/** 一条待写入的记录。序号由存储实现分配。 */
export type MemoryDraft<Material> = Readonly<{
  scope: MemoryScope;
  scopeId: string;
  runId: string;
  /** 写这条材料的组织方式；跨实现时用来判断材料还能不能接着用。 */
  organization?: string;
  material: Material;
}>;

/** 一条落下来的记录。 */
export type MemoryRecord<Material> = MemoryDraft<Material> & Readonly<{ index: number }>;
