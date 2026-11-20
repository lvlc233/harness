/**
 * 组织方式的形状：给定已发生的材料，产出一次运行的执行函数。
 *
 * 它是构成而不是实现：只描述"怎么组织一次运行"这件事，不规定任何具体形态。
 * 材料是什么、怎么用，只有实现方自己知道。
 */
import type { ActivityRecorder } from "../contract/activity";
import type { RunExecution } from "../contract/run";

/** 组织方式拿到的写入口。runId 是这次运行自己的身份，用来给子运行记谱系。 */
export type OrganizationPorts<Material> = Readonly<{
  append(material: Material): Promise<void>;
  runId: string;
  /** 模型、工具这类共用机制用它记活动；harness 没配活动记录时为 undefined。 */
  activity?: ActivityRecorder;
}>;

/**
 * 一次运行的执行函数。
 *
 * `input` 为 undefined 表示接着已有材料续跑，不再追加新的输入。
 * Request/Response 会经过 Run 的等待通道，harness 不解释它们。
 */
export type Organization<Material, Input, Output, Request = null, Response = never> = (
  material: readonly Material[],
  ports: OrganizationPorts<Material>,
) => RunExecution<Input | undefined, Output, Request, Response>;
