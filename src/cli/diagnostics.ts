import type { NativeConfig } from "../kernel/config";
import { harnessVersion } from "../shared/version";

export function configDiagnostics(config: NativeConfig) {
  const endpoint = new URL(config.baseUrl);
  endpoint.username = "";
  endpoint.password = "";
  endpoint.search = "";
  endpoint.hash = "";
  return {
    schemaVersion: 1, version: harnessVersion, node: process.version, platform: process.platform,
    cwd: config.cwd, storage: config.storage, port: config.port,
    configFile: config.configFile,
    baseUrl: endpoint.toString(), model: config.model, credentialsConfigured: !!config.apiKey,
    localModelBackend: config.localModelBackend ?? null,
    terminalSandboxImage: config.terminalSandboxImage ?? null,
    delegationModel: config.delegationModel ?? config.model,
    compactionModel: config.compactionModel ?? config.model,
    modelAliases: config.modelAliases ?? {},
    reasoningEffort: config.reasoningEffort ?? null,
    limits: { maxTokens: config.maxTokens, maxSteps: config.maxSteps, maxTotalTokens: config.maxTotalTokens ?? null, maxCostUsd: config.maxCostUsd ?? null,
      maxContextChars: config.maxContextChars, compactKeepTurns: config.compactKeepTurns ?? 2, modelTimeoutMs: config.timeoutMs,
      maxRetries: config.maxRetries, maxConcurrentRuns: config.maxConcurrentRuns,
      maxConcurrentModelRequests: config.maxConcurrentModelRequests ?? 3,
      modelRequestsPerMinute: config.modelRequestsPerMinute ?? null,
      toolTimeoutMs: config.toolTimeoutMs ?? null,
      maxQueuedRuns: config.maxQueuedRuns, runTimeoutMs: config.runTimeoutMs ?? null },
    skillRoots: config.skillRoots ?? [], resourceRoots: config.resourceRoots ?? [],
    instructionFiles: config.instructionFiles ?? [],
    toolPolicy: config.toolPolicy ?? {},
    captureModelInput: config.captureModelInput ?? false,
    profile: config.profile ?? null,
    mode: config.mode ?? "execute",
    jobLimits: { maxConcurrent: config.jobLimits?.maxConcurrent ?? 4, maxJobs: config.jobLimits?.maxJobs ?? 200, timeoutMs: config.jobLimits?.timeoutMs ?? 300000 },
    mcpServers: (config.mcpServers ?? []).map(server => ({ name: server.name, transport: server.transport ?? "stdio" })),
    capabilities: { osSandbox: false, providerProtocol: config.modelProtocol ?? "chat-completions", mcpTransports: ["stdio", "http", "sse", "docker"] },
  };
}
