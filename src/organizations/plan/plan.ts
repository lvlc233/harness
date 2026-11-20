/**
 * 计划形态：先让模型拆步，再逐步执行，最后综合出答复。
 *
 * 材料记计划、每步结果和最终答复。续跑时拿材料里的计划接着往下走：
 * 已有结果的步骤跳过，没有结果的步骤重跑——模型调用不留副作用，
 * 只是可能多付一次钱。
 */
import type { TextModel } from "../../contract/model";
import type { Organization } from "../../constitution/organization";
import { withTextActivity } from "../activity";

export type PlanMaterial =
  | Readonly<{ kind: "plan"; task: string; steps: readonly string[] }>
  | Readonly<{ kind: "step"; index: number; step: string; result: string }>
  | Readonly<{ kind: "answer"; text: string }>;

/** 要求模型只输出步骤清单：一行一步，不带解释，方便直接解析。 */
function planPrompt(task: string): string {
  return [
    `任务：${task}`,
    "",
    "把任务拆成不超过 6 步，每行一步，不要解释。",
    "只输出步骤清单，不要写编号以外的编号说明、前言或总结。",
  ].join("\n");
}

/** 去掉空行和行首编号、项目符号，剩下的每行算一步。 */
function parseSteps(text: string): readonly string[] {
  const numbered = /^(?:\d+\s*[.、)．]|[-*•]|[（(]\d+[)）])\s*/;
  return text
    .split("\n")
    .map(line => line.trim().replace(numbered, "").trim())
    .filter(line => line.length > 0);
}

/** 当前步骤的提示：任务、计划全文、之前各步结果，都要给到。 */
function stepPrompt(
  task: string,
  steps: readonly string[],
  index: number,
  previous: readonly string[],
): string {
  const plan = steps.map((step, i) => `${i + 1}. ${step}`).join("\n");
  const done = previous.length
    ? steps
        .slice(0, previous.length)
        .map((step, i) => `第 ${i + 1} 步：${step}\n结果：${previous[i]}`)
        .join("\n\n")
    : "（还没有完成的步骤）";

  return [
    `任务：${task}`,
    "",
    "计划：",
    plan,
    "",
    "之前各步的结果：",
    done,
    "",
    `当前步骤（第 ${index + 1} 步）：${steps[index]}`,
    "只给这一步的结果，不要重复计划，也不要解释过程。",
  ].join("\n");
}

/** 最终答复的提示：把每一步的结果放在一起让模型综合。 */
function answerPrompt(task: string, steps: readonly string[], results: readonly string[]): string {
  const body = steps
    .map((step, i) => `第 ${i + 1} 步：${step}\n结果：${results[i]}`)
    .join("\n\n");

  return [
    `任务：${task}`,
    "",
    "各步结果：",
    body,
    "",
    "综合以上结果，直接给出对任务的最终答复。",
  ].join("\n");
}

export function createPlanOrganization(
  model: TextModel,
): Organization<PlanMaterial, string, string> {
  return (material, { append, activity }) => async (input, { signal }) => {
    const ask = withTextActivity(model, activity);
    const answered = material.find(
      (item): item is PlanMaterial & { kind: "answer" } => item.kind === "answer",
    );
    if (answered) return answered.text;

    const results = new Map<number, string>();
    for (const item of material) if (item.kind === "step") results.set(item.index, item.result);

    const planned = material.find(
      (item): item is PlanMaterial & { kind: "plan" } => item.kind === "plan",
    );

    let task: string;
    let steps: readonly string[];
    if (planned) {
      task = planned.task;
      steps = planned.steps;
    } else {
      // 没有计划又没有输入：既不能拆步也没有可继续的任务，只能停。
      if (input === undefined) {
        throw new Error("计划形态续跑需要材料里已有 plan；现在既没有 input 也没有 plan");
      }
      signal.throwIfAborted();
      const parsed = parseSteps(await ask(planPrompt(input), signal));
      if (parsed.length === 0) throw new Error("模型没有给出可用的步骤");
      task = input;
      steps = parsed;
      await append({ kind: "plan", task, steps });
    }

    for (const [index, step] of steps.entries()) {
      if (results.has(index)) continue;
      signal.throwIfAborted();
      const previous = steps.slice(0, index).map((_, i) => results.get(i) ?? "");
      const result = await ask(stepPrompt(task, steps, index, previous), signal);
      results.set(index, result);
      await append({ kind: "step", index, step, result });
    }

    signal.throwIfAborted();
    const text = await ask(
      answerPrompt(task, steps, steps.map((_, i) => results.get(i) ?? "")),
      signal,
    );
    await append({ kind: "answer", text });
    return text;
  };
}
