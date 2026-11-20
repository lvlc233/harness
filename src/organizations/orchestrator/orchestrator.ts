/**
 * 编排形态：模型给出分工，每条子任务交给另一个 harness，最后汇总。
 *
 * 父运行只把自己的 runId 交给 Delegate；子运行的材料、协议、恢复都由子方负责。
 */
import type { Delegate } from "../../contract/delegate";
import type { TextModel } from "../../contract/model";
import type { Organization } from "../../constitution/organization";
import { withTextActivity } from "../activity";

type DelegationStep = Readonly<{ to: string; task: string }>;
type Delivery = Readonly<{ kind: "delivery"; index: number; to: string; task: string; runId: string; output?: string }>;

export type OrchestrationMaterial =
  | Readonly<{ kind: "task"; task: string }>
  | Readonly<{ kind: "plan"; steps: readonly DelegationStep[] }>
  | Delivery
  | Readonly<{ kind: "answer"; text: string }>;

export type OrchestratorOptions = Readonly<{
  delegates: Readonly<Record<string, Delegate>>;
}>;

function parsePlan(text: string): readonly DelegationStep[] {
  const steps: DelegationStep[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const at = trimmed.indexOf(":");
    if (at < 1) throw new Error(`Cannot read a delegation from: ${trimmed}`);
    const to = trimmed.slice(0, at).trim();
    const task = trimmed.slice(at + 1).trim();
    if (!to || !task) throw new Error(`Cannot read a delegation from: ${trimmed}`);
    steps.push({ to, task });
  }
  return steps;
}

export function createOrchestratorOrganization(
  model: TextModel,
  { delegates }: OrchestratorOptions,
): Organization<OrchestrationMaterial, string, string> {
  const names = Object.keys(delegates);
  if (!names.length) throw new Error("An orchestrator needs at least one delegate");

  return (material, { append, runId, activity }) => async (input, { signal }) => {
    const ask = withTextActivity(model, activity);
    const answered = material.find((item): item is Extract<OrchestrationMaterial, { kind: "answer" }> =>
      item.kind === "answer");
    if (answered) return answered.text;

    const stored = material.find((item): item is Extract<OrchestrationMaterial, { kind: "task" }> =>
      item.kind === "task");
    if (!stored && input === undefined) throw new Error("An orchestrator needs a task");
    const task = stored ? stored.task : input!;
    if (!stored) await append({ kind: "task", task });

    const plan = material.find((item): item is Extract<OrchestrationMaterial, { kind: "plan" }> =>
      item.kind === "plan");
    let steps: readonly DelegationStep[];
    if (plan) {
      steps = plan.steps;
    } else {
      const text = await ask(
        `任务：${task}\n可用执行者：${names.join("、")}\n给出分工，每行一条，格式「执行者: 子任务」，不要解释。`,
        signal,
      );
      signal.throwIfAborted();
      steps = parsePlan(text);
      if (!steps.length) throw new Error("The model gave no delegations");
      for (const step of steps) {
        if (!names.includes(step.to)) throw new Error(`Unknown delegate: ${step.to}`);
      }
      await append({ kind: "plan", steps });
    }

    const deliveries = material.filter((item): item is Delivery => item.kind === "delivery");
    for (const [index, step] of steps.entries()) {
      if (deliveries.some(delivery => delivery.index === index)) continue;
      signal.throwIfAborted();
      const result = await delegates[step.to]!(step.task, { parent: runId, signal });
      signal.throwIfAborted();
      const delivery: Delivery = {
        kind: "delivery", index, to: step.to, task: step.task, runId: result.runId,
        ...(result.output !== undefined ? { output: result.output } : {}),
      };
      await append(delivery);
      deliveries.push(delivery);
    }

    const summary = deliveries
      .sort((left, right) => left.index - right.index)
      .map(delivery => `${delivery.to}（${delivery.task}）：${delivery.output ?? "（没有结论）"}`)
      .join("\n");
    const answer = await ask(`任务：${task}\n已有结论：\n${summary}\n据此给出最终答复。`, signal);
    signal.throwIfAborted();
    await append({ kind: "answer", text: answer });
    return answer;
  };
}
