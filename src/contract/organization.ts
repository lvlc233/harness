/**
 * 组织方式的协议：给定已发生的材料，产出一次运行的执行函数。
 *
 * 材料是什么、怎么用，只有组织方式自己知道；这一层只约定它的接口。
 */
import type { RunExecution } from "./run";

/**
 * 一次运行的执行函数。
 *
 * `input` 为 undefined 表示接着已有材料续跑，不再追加新的输入。
 * 写入端由 harness 绑定好作用域与运行，组织方式只管往下写。
 * Request/Response 会经过 Run 的等待通道，harness 不解释它们。
 */
export type Organization<Material, Input, Output, Request = null, Response = never> = (
  material: readonly Material[],
  append: (material: Material) => Promise<void>,
) => RunExecution<Input | undefined, Output, Request, Response>;
