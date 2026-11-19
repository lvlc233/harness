export type ProviderLimits = {
  observedAt: number;
  buckets: { resource: string; limit?: number; remaining?: number; resetAt?: number }[];
};
