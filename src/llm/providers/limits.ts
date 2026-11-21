// 来源：本仓库迁移前的 old/src/kernel/provider-limits.ts（60b9da8）。
const resources = ["requests", "tokens", "input-tokens", "output-tokens"] as const;

export type ProviderLimits = Readonly<{
  observedAt: number;
  buckets: readonly Readonly<{
    resource: typeof resources[number];
    limit?: number;
    remaining?: number;
    resetAt?: number;
  }>[];
}>;

function count(header: string | null) {
  if (!header || !/^\d{1,16}$/.test(header)) return undefined;
  const value = Number(header);
  return Number.isSafeInteger(value) ? value : undefined;
}

function duration(header: string | null) {
  if (!header || header.length > 64 || !/^(?:\d+(?:\.\d+)?(?:ms|s|m|h|d))+$/.test(header))
    return undefined;
  const units = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };
  let value = 0;
  for (const [, amount, unit] of header.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g))
    value += Number(amount) * units[unit as keyof typeof units];
  return Number.isSafeInteger(Math.ceil(value)) ? Math.ceil(value) : undefined;
}

/** 把供应商的相对时长和绝对时间统一为毫秒时间戳。 */
export function providerLimits(headers: Headers, observedAt = Date.now()): ProviderLimits | undefined {
  const buckets = resources.flatMap(resource => {
    const anthropic = `anthropic-ratelimit-${resource}`;
    const hasAnthropic = ["limit", "remaining", "reset"].some(field => headers.has(`${anthropic}-${field}`));
    const field = (name: string) => headers.get(hasAnthropic ? `${anthropic}-${name}` : `x-ratelimit-${name}-${resource}`);
    const limit = count(field("limit"));
    const remaining = count(field("remaining"));
    const reset = field("reset");
    const delay = hasAnthropic ? undefined : duration(reset);
    const resetTime = hasAnthropic
      ? (reset && /^\d{4}-\d{2}-\d{2}T/.test(reset) ? Date.parse(reset) : NaN)
      : (delay === undefined ? NaN : observedAt + delay);
    const resetAt = Number.isSafeInteger(resetTime) && Math.abs(resetTime) <= 8.64e15 ? resetTime : undefined;
    return limit === undefined && remaining === undefined && resetAt === undefined
      ? [] : [{ resource, limit, remaining, resetAt }];
  });
  return buckets.length ? { observedAt, buckets } : undefined;
}
