/**
 * 投影前的选择：这一次给模型看哪些材料。
 *
 * 选择不知道协议，但必须知道材料的形状，否则会把一次调用和它的结果切开。
 */
import type { ContextSelection } from "../../contract/context";

/** 全量线性：材料怎么写下来的，就怎么交给模型。 */
export function linear<Material>(): ContextSelection<Material> {
  return material => material;
}

/** 只保留最近若干条，并回退到最近一条 user 材料，避免切开一次调用。 */
export function recent<Material extends { source: string }>(limit: number): ContextSelection<Material> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be a positive safe integer");
  return material => {
    if (material.length <= limit) return material;
    let start = material.length - limit;
    while (start > 0 && material[start]!.source !== "user") start--;
    return material.slice(start);
  };
}
