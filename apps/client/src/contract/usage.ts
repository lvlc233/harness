import type { RunMessage, TokenEstimate } from "./harness";

export type Usage = NonNullable<RunMessage["usage"]>;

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
