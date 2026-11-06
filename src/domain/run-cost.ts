import type { HarnessRun, RunMessage } from "./harness";

export type TokenPrice = {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
};

export function validTokenPrice(value: unknown): value is TokenPrice {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const price = value as Record<string, unknown>;
  const valid = (rate: unknown) => typeof rate === "number" && Number.isFinite(rate) && rate >= 0 && rate <= 1_000_000;
  return valid(price.input) && valid(price.output) &&
    (price.cacheRead === undefined || valid(price.cacheRead)) &&
    (price.cacheWrite === undefined || valid(price.cacheWrite)) &&
    Object.keys(price).every(key => ["input", "output", "cacheRead", "cacheWrite"].includes(key));
}

/** Rates are USD per million tokens. Cache counts are subsets of input. */
export function tokenCostUsd(price: TokenPrice, usage: NonNullable<RunMessage["usage"]>): number | undefined {
  if ((price.cacheRead !== undefined && usage.cacheReadTokens === undefined) ||
      (price.cacheWrite !== undefined && usage.cacheWriteTokens === undefined)) return undefined;
  const cached = usage.cacheReadTokens ?? 0;
  const written = usage.cacheWriteTokens ?? 0;
  return ((usage.inputTokens - cached - written) * price.input + usage.outputTokens * price.output +
    cached * (price.cacheRead ?? price.input) + written * (price.cacheWrite ?? price.input)) / 1_000_000;
}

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
