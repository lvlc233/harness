/**
 * 辩论形态：几个角色轮流就同一任务发言，说完由模型综合收口。
 *
 * 材料记任务、逐条发言和最终答案。续跑按已有发言数接着补，
 * 已经说过的话不再让角色重说。
 */
import type { TextModel } from "../../contract/model";
import type { Organization } from "../../constitution/organization";
import { withTextActivity } from "../activity";

export type DebateMaterial =
  | Readonly<{ kind: "task"; task: string }>
  | Readonly<{ kind: "turn"; speaker: string; text: string }>
  | Readonly<{ kind: "answer"; text: string }>;

export type DebateRole = Readonly<{ name: string; instruction: string }>;
export type DebateOptions = Readonly<{ rounds: number }>;

type DebateTask = Extract<DebateMaterial, { kind: "task" }>;
type DebateTurn = Extract<DebateMaterial, { kind: "turn" }>;
type DebateAnswer = Extract<DebateMaterial, { kind: "answer" }>;

const turnPrompt = (task: string, role: DebateRole, turns: readonly DebateTurn[]): string => {
  const lines = [`任务：${task}`, `你扮演${role.name}。${role.instruction}`];
  if (turns.length === 0) lines.push("还没有人发言。");
  else lines.push("已有发言：", ...turns.map(turn => `${turn.speaker}：${turn.text}`));
  lines.push("给出你这一轮的发言，直接说内容。");
  return lines.join("\n");
};

const answerPrompt = (task: string, turns: readonly DebateTurn[]): string =>
  [
    `任务：${task}`,
    "各方发言：",
    ...turns.map(turn => `${turn.speaker}：${turn.text}`),
    "综合以上发言，给出最终结论。",
  ].join("\n");

export function createDebateOrganization(
  model: TextModel,
  roles: readonly DebateRole[],
  options?: DebateOptions,
): Organization<DebateMaterial, string, string> {
  const rounds = options?.rounds ?? 2;
  if (roles.length === 0) throw new Error("Debate needs at least one role");
  const names = roles.map(role => role.name);
  if (names.some(name => name.trim() === "")) throw new Error("Debate role names must be non-empty");
  if (new Set(names).size !== names.length) throw new Error("Debate role names must be unique");
  if (!Number.isSafeInteger(rounds) || rounds < 1) {
    throw new RangeError("rounds must be a positive safe integer");
  }
  const total = rounds * roles.length;

  return (material, { append, activity }) => async (input, { signal }) => {
    const ask = withTextActivity(model, activity);
    const answered = material.find((item): item is DebateAnswer => item.kind === "answer");
    if (answered) return answered.text;

    signal.throwIfAborted();
    let task = material.find((item): item is DebateTask => item.kind === "task")?.task;
    if (task === undefined) {
      if (input === undefined) throw new Error("Debate run has neither a task nor an input");
      task = input;
      await append({ kind: "task", task });
    }

    // 第 k 条发言归 roles[k % roles.length]；已有的发言只交给模型看，不重说。
    const turns: DebateTurn[] = material.filter((item): item is DebateTurn => item.kind === "turn");
    for (let index = turns.length; index < total; index += 1) {
      signal.throwIfAborted();
      const role = roles[index % roles.length];
      const text = await ask(turnPrompt(task, role, turns), signal);
      signal.throwIfAborted();
      const turn: DebateTurn = { kind: "turn", speaker: role.name, text };
      turns.push(turn);
      await append(turn);
    }

    signal.throwIfAborted();
    const text = await ask(answerPrompt(task, turns), signal);
    signal.throwIfAborted();
    await append({ kind: "answer", text });
    return text;
  };
}
