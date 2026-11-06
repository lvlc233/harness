import type { HarnessRun, RunMessage, TokenEstimate } from "./harness";

type Usage = NonNullable<RunMessage["usage"]>;
export function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function validTokenUsage(value: unknown): value is Usage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const usage = value as Record<string, unknown>;
  if (!isTokenCount(usage.inputTokens) || !isTokenCount(usage.outputTokens) || !isTokenCount(usage.totalTokens)) return false;
  const { cacheReadTokens = 0, cacheWriteTokens = 0 } = usage;
  const { reasoningTokens = 0 } = usage;
  return isTokenCount(cacheReadTokens) && isTokenCount(cacheWriteTokens) &&
    cacheReadTokens + cacheWriteTokens <= usage.inputTokens &&
    isTokenCount(reasoningTokens) && reasoningTokens <= usage.outputTokens;
}

export function validTokenEstimate(value: unknown): value is TokenEstimate {
  return validTokenUsage(value) && (value as Usage & { method?: unknown }).method === "utf8-bytes-v1" &&
    value.cacheReadTokens === undefined && value.cacheWriteTokens === undefined &&
    value.reasoningTokens === undefined &&
    value.totalTokens === value.inputTokens + value.outputTokens;
}

/** Transcript totals include inherited messages; they are not account billing totals. */
export function summarizeUsage(run: HarnessRun) {
  const result: Usage & {
    reportedModelCalls: number; unreportedModelCalls: number; reportedCompactions: number;
    estimated?: TokenEstimate & { modelCalls: number; compactions: number };
    delegated?: { totalTokens: number; usd: number; runs: number; unknownTokenRuns: number; unknownCostRuns: number };
  } = {
    inputTokens: 0, outputTokens: 0, totalTokens: 0,
    reportedModelCalls: 0, unreportedModelCalls: 0, reportedCompactions: 0 };
  const add = (usage: NonNullable<RunMessage["usage"]>) => {
    result.inputTokens += usage.inputTokens;
    result.outputTokens += usage.outputTokens;
    result.totalTokens += usage.totalTokens;
    if (usage.cacheReadTokens !== undefined)
      result.cacheReadTokens = (result.cacheReadTokens ?? 0) + usage.cacheReadTokens;
    if (usage.cacheWriteTokens !== undefined)
      result.cacheWriteTokens = (result.cacheWriteTokens ?? 0) + usage.cacheWriteTokens;
    if (usage.reasoningTokens !== undefined)
      result.reasoningTokens = (result.reasoningTokens ?? 0) + usage.reasoningTokens;
  };
  const addEstimate = (estimate: TokenEstimate, kind: "modelCalls" | "compactions") => {
    const total = result.estimated ??= { method: estimate.method, inputTokens: 0, outputTokens: 0, totalTokens: 0, modelCalls: 0, compactions: 0 };
    total.inputTokens += estimate.inputTokens;
    total.outputTokens += estimate.outputTokens;
    total.totalTokens += estimate.totalTokens;
    total[kind]++;
  };
  for (const message of run.transcript ?? []) {
    if (message.role !== "assistant") continue;
    if (message.usage) { add(message.usage); result.reportedModelCalls++; }
    else {
      result.unreportedModelCalls++;
      if (message.estimatedUsage) addEstimate(message.estimatedUsage, "modelCalls");
    }
  }
  for (const row of run.events) {
    const event = row.event;
    if (event.type === "activity" && event.status === "done" && event.label === "Delegated usage") {
      try {
        const data = JSON.parse(event.detail);
        const total = result.delegated ??= { totalTokens: 0, usd: 0, runs: 0, unknownTokenRuns: 0, unknownCostRuns: 0 };
        total.runs++;
        if (isTokenCount(data.tokens)) total.totalTokens += data.tokens;
        else total.unknownTokenRuns++;
        if (typeof data.usd === "number" && Number.isFinite(data.usd) && data.usd >= 0) total.usd += data.usd;
        else total.unknownCostRuns++;
      } catch { /* Ignore invalid archived activity. */ }
      continue;
    }
    if (event.type !== "activity" || event.status !== "done" ||
        !["Compaction token usage", "Estimated compaction token usage"].includes(event.label)) continue;
    try {
      const usage = JSON.parse(event.detail);
      if (event.label === "Estimated compaction token usage") {
        if (validTokenEstimate(usage)) addEstimate(usage, "compactions");
      } else if (validTokenUsage(usage)) {
        add(usage); result.reportedCompactions++;
      }
    } catch { /* Historical activity text is not guaranteed to be usage JSON. */ }
  }
  return result;
}
