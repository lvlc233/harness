/**
 * 采样形态：同一任务让模型答几次，按分数挑一条。
 *
 * 材料记任务、每个候选和最终答案。续跑时已有的候选直接复用，
 * 出过结果的采样不必重跑。
 */
import type { TextModel } from "../../contract/model";
import type { Organization } from "../../constitution/organization";
import { withTextActivity } from "../activity";

export type SamplingMaterial =
  | Readonly<{ kind: "task"; task: string }>
  | Readonly<{ kind: "candidate"; index: number; text: string }>
  | Readonly<{ kind: "answer"; index: number; text: string }>;

export type SamplingOptions = Readonly<{ attempts: number; score(text: string): number }>;

type SamplingTask = Extract<SamplingMaterial, { kind: "task" }>;
type SamplingAnswer = Extract<SamplingMaterial, { kind: "answer" }>;

const candidatePrompt = (task: string, index: number, attempts: number): string =>
  [
    `任务：${task}`,
    `这是第 ${index + 1} 次作答，共 ${attempts} 次。`,
    "直接给出答复，不要解释思路。",
  ].join("\n");

export function createSamplingOrganization(
  model: TextModel,
  options: SamplingOptions,
): Organization<SamplingMaterial, string, string> {
  const { attempts, score } = options;
  if (!Number.isSafeInteger(attempts) || attempts < 1) {
    throw new RangeError("attempts must be a positive safe integer");
  }

  return (material, { append, activity }) => async (input, { signal }) => {
    const ask = withTextActivity(model, activity);
    const answered = material.find((item): item is SamplingAnswer => item.kind === "answer");
    if (answered) return answered.text;

    signal.throwIfAborted();
    let task = material.find((item): item is SamplingTask => item.kind === "task")?.task;
    if (task === undefined) {
      if (input === undefined) throw new Error("Sampling run has neither a task nor an input");
      task = input;
      await append({ kind: "task", task });
    }

    // 材料里的候选按 index 归位；缺哪个补哪个，补到的同时打分。
    const candidates = new Map<number, string>();
    for (const item of material) {
      if (item.kind === "candidate") candidates.set(item.index, item.text);
    }

    let best = 0;
    let bestText = "";
    let bestScore = 0;
    for (let index = 0; index < attempts; index += 1) {
      signal.throwIfAborted();
      let text = candidates.get(index);
      if (text === undefined) {
        text = await ask(candidatePrompt(task, index, attempts), signal);
        signal.throwIfAborted();
        await append({ kind: "candidate", index, text });
      }
      const value = score(text);
      if (index === 0 || value > bestScore) {
        best = index;
        bestText = text;
        bestScore = value;
      }
    }

    signal.throwIfAborted();
    await append({ kind: "answer", index: best, text: bestText });
    return bestText;
  };
}
