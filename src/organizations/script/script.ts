/**
 * 脚本形态：按固定步骤跑，不需要模型。
 *
 * 材料只记每步开始与完成。恢复时跳过已完成的步骤，绝不再跑
 * "开始过但没有完成"的步骤——那一步的副作用是未知的。
 */
import type { Organization } from "../../constitution/organization";

export type ScriptMaterial = Readonly<{
  step: string;
  status: "started" | "done";
}>;

export type ScriptStep = Readonly<{
  name: string;
  run(context: Readonly<{ input: string | undefined; signal: AbortSignal }>): Promise<unknown>;
}>;

export function createScriptOrganization(
  steps: readonly ScriptStep[],
): Organization<ScriptMaterial, string, string> {
  const names = steps.map(step => step.name);
  if (new Set(names).size !== names.length) throw new Error("Script steps need unique names");

  return (material, { append }) => async (input, { signal }) => {
    const done = new Set(material.filter(item => item.status === "done").map(item => item.step));
    const unknown = material
      .filter(item => item.status === "started" && !done.has(item.step))
      .map(item => item.step);
    if (unknown.length) {
      throw new Error(`Script steps have unknown outcomes; verify before continuing: ${unknown.join(", ")}`);
    }

    for (const step of steps) {
      if (done.has(step.name)) continue;
      signal.throwIfAborted();
      await append({ step: step.name, status: "started" });
      await step.run({ input, signal });
      signal.throwIfAborted();
      await append({ step: step.name, status: "done" });
    }
    return `completed ${steps.length} steps`;
  };
}
