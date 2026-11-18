import type { HostEvent } from "../src/domain/protocol";
import type { RunMessage, ExecutionPolicy, ReasoningEffort } from "../src/domain/harness";
import type { ProviderLimits } from "./kernel/provider-limits";
/** Only controlled diagnostics may cross into persistent/UI errors. */
export class PublicRuntimeError extends Error {}
export type DelegationBudget = { maxTokens?: number; maxCostUsd?: number };
export type DelegationRoles = Record<string, { description: string; instructions: string; model: string }>;
export type Delegate = (prompt: string, signal: AbortSignal, budget: DelegationBudget, role?: string) =>
  Promise<{ id: string; status: string; text: string; tokens: number | null; usd: number | null }>;
export type RuntimeOptions = {
  cwd: string;
  provider: string;
  model: string;
  env: NodeJS.ProcessEnv;
  serviceToken?: string;
  executable?: string;
  args?: string[];
  harness?: boolean;
  permission?: "ask" | "workspace" | "full";
  currentPermission?: () => NonNullable<RuntimeOptions["permission"]>;
  sessionId?: string;
  runId?: string;
  history?: RunMessage[];
  historyRunId?: string;
  maxConcurrentRuns?: number;
  modelAdmissionStatus?: () => {
    concurrency: { limit: number; active: number; waiting: number };
    primaryRouteConcurrency?: Record<string, { limit: number; active: number; waiting: number }>;
    rateWindow: { windowMs: number; limit: number; remaining: number; nextSlotInMs: number } | null;
    providerLimits: (ProviderLimits & { model: string; route?: "delegation" | "fallback" | "named-primary"; role?: string; primaryRoute?: string })[];
  };
  maxQueuedRuns?: number;
  runTimeoutMs?: number;
  runStorageLimits?: import("./run-storage").RunStorageLimits;
  supportsSteering?: boolean;
  supportsPermissionUpdates?: boolean;
  supportsCompaction?: boolean;
  supportsOutputSchema?: boolean;
  supportsReasoningEffort?: boolean;
  reasoningEffort?: ReasoningEffort;
  outputSchema?: Record<string, unknown>;
  supportsGoalTokenBudget?: boolean;
  supportsGoalCostBudget?: boolean;
  hasFallbackProvider?: boolean;
  goalBudget?: { maxTokens?: number; maxCostUsd?: number };
  primaryRoute?: string;
  primaryRoutes?: Record<string, { model: string; provider: string; priced: boolean; supportsCostBudget?: boolean; delegationRoles?: string[]; hasFallbackProvider?: boolean; denyTools?: string[] }>;
  delegatedFrom?: string;
  delegationRole?: string;
  delegationRoles?: DelegationRoles;
  delegate?: Delegate;
  supportsDelegation?: boolean;
  delegationModel?: string;
  delegationProvider?: string;
  delegationRoleProviders?: Record<string, string>;
  selectModel?: (value: unknown, resolveAlias: boolean) => string;
  compactOnly?: true;
  executionPolicy?: ExecutionPolicy;
  protectedPaths?: string[];
};
export type RuntimeFactory = (
  options: RuntimeOptions,
  checkpoint?: (messages: RunMessage[]) => Promise<void>,
) => AgentRuntime;
export interface AgentRuntime {
  steer?(text: string, id?: string): Promise<void>;
  withdrawSteering?(id: string): boolean;
  run(
    prompt: string,
    emit: (event: HostEvent) => void,
    signal: AbortSignal,
  ): Promise<void>;
  stop(): Promise<void>;
  respond(
    id: string,
    response: { decision?: string; answers?: Record<string, string> },
  ): Promise<void>;
}
