import type { HarnessRun } from "../contract/harness";
import { validTokenEstimate, validTokenUsage } from "../contract/usage";

function totals() {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedTokens: 0,
    reasoningTokens: undefined as number | undefined,
    reportedCalls: 0, estimatedCalls: 0, usd: 0, pricedCalls: 0, unpricedCalls: 0 };
}

export function runStats(runs: Iterable<HarnessRun>) {
  const days = new Map<string, ReturnType<typeof totals>>();
  const models = new Map<string, ReturnType<typeof totals>>();
  const sessions = new Map<string, ReturnType<typeof totals>>();
  const bucket = (map: typeof days, key: string) => {
    let value = map.get(key);
    if (!value) { value = totals(); map.set(key, value); }
    return value;
  };
  for (const run of runs) {
    if (run.importedFrom) continue;
    for (const { time, event } of run.events) {
      if (event.type !== "activity" || event.status !== "done" || !Number.isFinite(time) || Math.abs(time) > 8.64e15) continue;
      if (!["Model token usage", "Compaction token usage", "Estimated model token usage", "Estimated compaction token usage", "Model cost (USD)"].includes(event.label)) continue;
      let data: unknown;
      try { data = JSON.parse(event.detail); } catch { continue; }
      const model = data && typeof data === "object" && "model" in data && typeof data.model === "string" &&
        data.model.length > 0 && data.model.length <= 256 ? data.model : run.model;
      const targets = [
        bucket(days, new Date(time).toISOString().split("T")[0]),
        bucket(models, JSON.stringify([run.metadata?.provider ?? null, model])),
        bucket(sessions, JSON.stringify([run.workspaceId, run.boxId])),
      ];
      if (event.label === "Model cost (USD)") {
        if (!data || typeof data !== "object" || !("usd" in data)) continue;
        const usd = data.usd;
        for (const target of targets) {
          if (usd === null) target.unpricedCalls++;
          else if (typeof usd === "number" && Number.isFinite(usd) && usd >= 0) {
            target.usd += usd;
            target.pricedCalls++;
          }
        }
      } else if (event.label.startsWith("Estimated")) {
        if (!validTokenEstimate(data)) continue;
        for (const target of targets) {
          target.estimatedTokens += data.totalTokens;
          target.estimatedCalls++;
        }
      } else if (validTokenUsage(data)) {
        for (const target of targets) {
          target.inputTokens += data.inputTokens;
          target.outputTokens += data.outputTokens;
          target.totalTokens += data.totalTokens;
          if (data.reasoningTokens !== undefined)
            target.reasoningTokens = (target.reasoningTokens ?? 0) + data.reasoningTokens;
          target.reportedCalls++;
        }
      }
    }
  }
  const priced = (value: ReturnType<typeof totals>) => ({ ...value, usd: value.pricedCalls ? value.usd : null });
  return {
    timezone: "UTC", currency: "USD",
    days: [...days].sort(([a], [b]) => b.localeCompare(a)).map(([date, value]) => ({ date, ...priced(value) })),
    models: [...models].map(([key, value]) => {
      const [provider, model] = JSON.parse(key) as [string | null, string];
      return { provider, model, ...priced(value) };
    }),
    sessions: [...sessions].map(([key, value]) => {
      const [workspaceId, boxId] = JSON.parse(key) as [string, string];
      return { workspaceId, boxId, ...priced(value) };
    }),
  };
}
