/**
 * 流水线形态：一段接一段地把文本往下传，每段由调用方给提示。
 *
 * 一个 stage 一个名字，材料的最后一条同名产物就是它的输出。
 * 续跑时已有产物的 stage 直接复用、不调模型；剩下的接着跑。
 */
import type { TextModel } from "../../contract/model";
import type { Organization } from "../../constitution/organization";
import { withTextActivity } from "../activity";

export type PipelineMaterial = Readonly<{ stage: string; text: string }>;

export type PipelineStage = Readonly<{ name: string; prompt(previous: string): string }>;

/** 同名产物取最后一条：同一次运行里重跑过的 stage 以最新为准。 */
function latest(material: readonly PipelineMaterial[], stage: string): string | undefined {
  for (let index = material.length - 1; index >= 0; index--) {
    if (material[index].stage === stage) return material[index].text;
  }
  return undefined;
}

export function createPipelineOrganization(
  model: TextModel,
  stages: readonly PipelineStage[],
): Organization<PipelineMaterial, string, string> {
  if (stages.length === 0) throw new Error("流水线至少要有一个 stage");
  const names = stages.map(stage => stage.name);
  for (const name of names) {
    if (name.trim() === "") throw new Error("流水线的 stage 名字不能为空");
  }
  if (new Set(names).size !== names.length) {
    throw new Error(`流水线的 stage 名字必须唯一: ${names.join(", ")}`);
  }

  return (material, { append, activity }) => async (input, { signal }) => {
    const ask = withTextActivity(model, activity);
    let previous = input;
    if (previous === undefined) {
      // 续跑：第一个 stage 的已有产物就是后面的起点；没有就不知道从哪接。
      previous = latest(material, stages[0].name);
      if (previous === undefined) {
        throw new Error("流水线续跑需要第一个 stage 已有产物；材料里没有，也没有新的 input");
      }
    }

    for (const stage of stages) {
      signal.throwIfAborted();
      const reused = latest(material, stage.name);
      if (reused !== undefined) {
        previous = reused;
        continue;
      }
      const text = await ask(stage.prompt(previous), signal);
      await append({ stage: stage.name, text });
      previous = text;
    }
    return previous;
  };
}