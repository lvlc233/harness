import type { HarnessRun } from "../contract/harness";

export function summarizeCost(run: HarnessRun) {
  let usd = 0;
  let pricedCalls = 0;
  let unpricedCalls = 0;
  for (const { event } of run.events) {
    if (event.type !== "activity" || event.label !== "Model cost (USD)" || event.status !== "done") continue;
    try {
      const value = JSON.parse(event.detail).usd;
      if (value === null) unpricedCalls++;
      else if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        usd += value;
        pricedCalls++;
      }
    } catch { /* Ignore unrecognized archived events. */ }
  }
  return pricedCalls || unpricedCalls ? { currency: "USD", usd, pricedCalls, unpricedCalls } : undefined;
}
