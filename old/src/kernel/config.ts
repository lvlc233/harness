import type { ProviderConfig } from "./provider";
import type { ModelProtocol } from "./routing";
import type { McpServerConfig } from "./mcp";
import type { JobLimits } from "../world/terminal/jobs";
import type { TerminalSandboxLimits } from "../world/terminal/terminal.mjs";
import type { DelegationRoles } from "../contract/runtime";
import type { TokenPrice } from "../contract/pricing";
import type { RunStorageLimits } from "../contract/storage";

export type NativeConfig = ProviderConfig & {
  localModelBackend?: "ollama" | "llama.cpp";
  modelProtocol?: ModelProtocol;
  fallbackProvider?: Pick<ProviderConfig, "baseUrl" | "apiKey"> & { model?: string; modelProtocol?: ModelProtocol; cooldownMs?: number; tokenPrice?: TokenPrice };
  nativeOutputSchema?: boolean;
  delegationModel?: string;
  delegationRoles?: Record<string, DelegationRoles[string] & { provider?: NativeConfig["delegationProvider"]; tokenPrice?: TokenPrice; allowTools?: string[] }>;
  primaryRoutes?: Record<string, PrimaryProviderRoute>;
  delegationProvider?: Pick<ProviderConfig, "baseUrl" | "apiKey"> & {
    modelProtocol: ModelProtocol;
  };
  compactionModel?: string;
  compactionMaxTokens?: number;
  compactionMaxContextChars?: number;
  modelAliases?: Record<string, string>;
  textOnlyModels?: string[];
  cwd: string;
  storage: string;
  port: number;
  maxSteps: number;
  maxConcurrentRuns?: number;
  maxConcurrentModelRequests?: number;
  modelRequestsPerMinute?: number;
  maxQueuedRuns?: number;
  runTimeoutMs?: number;
  runStorageLimits?: RunStorageLimits;
  maxContextChars?: number;
  compactKeepTurns?: number;
  maxTotalTokens?: number;
  modelPrices?: Record<string, TokenPrice>;
  maxCostUsd?: number;
  outputSchema?: Record<string, unknown>;
  toolPolicy?: Record<string, "ask" | "deny">;
  toolTimeoutMs?: number;
  captureModelInput?: boolean;
  profile?: string;
  mode?: "execute" | "plan";
  configFile?: string;
  jobLimits?: JobLimits;
  terminalSandboxImage?: string;
  terminalSandboxLimits?: TerminalSandboxLimits;
  skillRoots?: string[];
  resourceRoots?: string[];
  instructionFiles?: string[];
  mcpServers?: McpServerConfig[];
};

export type PrimaryProviderRoute = NonNullable<NativeConfig["delegationProvider"]> & {
  model: string;
  timeoutMs?: number;
  maxTokens?: number;
  maxConcurrentModelRequests?: number;
  tokenPrice?: TokenPrice;
  delegationRoles?: string[];
  denyTools?: string[];
  mcpServers?: string[];
  fallbackProvider?: NativeConfig["fallbackProvider"];
};

export type ConfigSelection = { cwd?: string; profile?: string };
