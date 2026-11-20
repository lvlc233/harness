/**
 * 上下文构造的协议：这一次给模型看哪些材料。
 *
 * 选择是组织方式的事，这里只约定形状；材料本身不被解释。
 */
export type ContextSelection<Material> = (
  material: readonly Material[],
  call: number,
) => readonly Material[];
