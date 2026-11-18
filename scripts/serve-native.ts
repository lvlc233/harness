import { readFile, mkdir, realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { once } from "node:events";
import { createHarnessServer } from "./serve-harness";
import { NativeRuntime } from "./kernel/runtime";
import type { ProviderConfig } from "./kernel/provider";
import { createNativeModelRouting, isModelProtocol, validFallbackModel, validateFallbackCooldown, type ModelProtocol } from "./native-model-routing";
import { isReasoningEffort } from "../src/domain/harness";
import { validTokenPrice, type TokenPrice } from "../src/domain/run-cost";
import { workspaceTools } from "./kernel/tools";
import { SkillCatalog } from "./kernel/skills";
import { instructions, resourceTools } from "./kernel/context";
import { OutputStore } from "./kernel/outputs";
import { FileCheckpoints } from "./kernel/file-checkpoints";
import { recoveryContext } from "./kernel/recovery-context";
import { planTools } from "./kernel/plan";
import { webTools } from "./kernel/web";
import { jobTools } from "./kernel/jobs";
import { TerminalJobs, type JobLimits } from "../runtime/terminal-jobs";
import { recoverTerminalSandboxes, runTerminal, terminalSandboxLimits, type TerminalSandboxLimits } from "../runtime/terminal.mjs";
import type { DelegationRoles } from "./runtime-contract";
import { randomUUID } from "node:crypto";
import { compileToolSchema } from "./kernel/tool-schema";
import { parseDocument } from "yaml";
import { lock } from "proper-lockfile";
import { validateRunStorageLimits } from "./run-storage";
import {
  McpConnections,
  recoverDockerMcp,
  validateMcpServers,
  type McpServerConfig,
} from "./kernel/mcp";

export type NativeConfig = ProviderConfig & {
  localModelBackend?: "ollama" | "llama.cpp";
  modelProtocol?: "chat-completions" | "anthropic-messages" | "responses";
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
  runStorageLimits?: import("./run-storage").RunStorageLimits;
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
function integer(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
) {
  const result = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(result) || result < min || result > max)
    throw new Error("Invalid numeric runtime configuration");
  return result;
}
export type ConfigSelection = { cwd?: string; profile?: string };
export async function nativeConfig(selection: ConfigSelection = {}): Promise<NativeConfig> {
  const profile = selection.profile ?? process.env.HARNESS_PROFILE;
  if (profile !== undefined && (!profile.trim() || profile.length > 256)) throw new Error("Invalid profile name");
  const project = fileURLToPath(new URL("../", import.meta.url));
  const sourceCheckout = await stat(resolve(project, ".git")).then(() => true, () => false);
  const runtimeHome = sourceCheckout ? resolve(project, ".local") : resolve(homedir(), ".harness");
  const configFile = resolve(process.env.HARNESS_CONFIG || resolve(runtimeHome, "harness.config.yml"));
  if (process.env.HARNESS_CAPTURE_MODEL_INPUT !== undefined && !["0", "1"].includes(process.env.HARNESS_CAPTURE_MODEL_INPUT))
    throw new Error("HARNESS_CAPTURE_MODEL_INPUT must be 0 or 1");
  const cwd = resolve(selection.cwd || process.env.HARNESS_WORKSPACE || process.env.NONLINEAR_WORKSPACE || (sourceCheckout ? project : process.cwd()));
  const projectStats = await stat(cwd).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new Error(`Project directory does not exist: ${cwd}`);
    if (error.code === "ENOTDIR") throw new Error(`Project path contains a non-directory component: ${cwd}`);
    throw error;
  });
  if (!projectStats.isDirectory()) throw new Error(`Project path is not a directory: ${cwd}`);
  let local: Record<string, unknown> = {};
  try {
    const configPath = configFile;
    if ((await stat(configPath)).size > 128 * 1024)
      throw new Error("Configuration exceeds 128 KiB");
    const doc = parseDocument(await readFile(configPath, "utf8"));
    if (doc.errors.length)
      throw new Error("Invalid runtime YAML configuration");
    local = doc.toJS({ maxAliasCount: 20 });
    if (local && typeof local === "object" && !Array.isArray(local)) {
      const profiles = local.profiles;
      if (profiles !== undefined && (!profiles || typeof profiles !== "object" || Array.isArray(profiles)))
        throw new Error("Invalid profiles map");
      if (profile) {
        const name = profile;
        if (!profiles || !Object.hasOwn(profiles, name)) throw new Error("Unknown profile: " + name);
        const selected = (profiles as Record<string, unknown>)[name];
        if (!selected || typeof selected !== "object" || Array.isArray(selected) || Object.hasOwn(selected, "profiles"))
          throw new Error("Invalid profile configuration");
        local = { ...local, ...selected };
      }
      delete local.profiles;
    }
    if (
      !local ||
      typeof local !== "object" ||
      Array.isArray(local) ||
      Object.keys(local).some(
        (key) =>
          ![
            "skillRoots",
            "resourceRoots",
            "instructionFiles",
            "mcpServers",
            "outputSchema",
            "nativeOutputSchema",
            "toolPolicy",
            "model",
            "baseUrl",
            "modelProtocol",
            "fallbackProvider",
            "primaryRoutes",
            "localModelBackend",
            "reasoningEffort",
            "delegationModel",
            "delegationRoles",
            "delegationProvider",
            "compactionModel",
            "compactionMaxTokens",
            "compactionMaxContextChars",
            "modelAliases",
            "textOnlyModels",
            "maxSteps",
            "maxTokens",
            "maxTotalTokens",
            "compactKeepTurns",
            "modelPrices",
            "maxCostUsd",
            "maxConcurrentRuns",
            "maxConcurrentModelRequests",
            "modelRequestsPerMinute",
            "maxQueuedRuns",
            "runTimeoutMs",
            "runStorageLimits",
            "toolTimeoutMs",
            "mode",
            "jobLimits",
            "terminalSandboxImage",
            "terminalSandboxLimits",
          ].includes(key),
      )
    )
      throw new Error("Unknown configuration field");
  } catch (error: any) {
    if (error.code !== "ENOENT" || process.env.HARNESS_CONFIG || profile) throw error;
  }
  const paths = (name: string, fallback: string[]) => {
    const value = local[name] ?? fallback;
    if (
      !Array.isArray(value) ||
      value.length > 32 ||
      value.some((path) => typeof path !== "string" || !path.trim())
    )
      throw new Error("Invalid configuration paths: " + name);
    return value.map((path) => resolve(String(path)));
  };
  const configuredInteger = (name: string, environment: string, fallback: number, min: number, max: number) => {
    const value = local[name];
    if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max))
      throw new Error("Invalid numeric configuration: " + name);
    return integer(process.env[environment], (value as number | undefined) ?? fallback, min, max);
  };
  for (const key of ["model", "baseUrl"])
    if (local[key] !== undefined && (typeof local[key] !== "string" || !String(local[key]).trim()))
      throw new Error("Invalid configuration field: " + key);
  const modelProtocol = process.env.HARNESS_MODEL_PROTOCOL ?? local.modelProtocol ?? "chat-completions";
  if (!isModelProtocol(modelProtocol))
    throw new Error("Invalid model protocol");
  const localModelBackend = process.env.HARNESS_LOCAL_MODEL_BACKEND ?? local.localModelBackend;
  if (localModelBackend !== undefined && localModelBackend !== "ollama" && localModelBackend !== "llama.cpp")
    throw new Error("Invalid local model backend");
  if (localModelBackend && modelProtocol !== "chat-completions")
    throw new Error("Local model backend presets require chat-completions");
  const reasoningEffort = process.env.HARNESS_REASONING_EFFORT ?? local.reasoningEffort;
  if (reasoningEffort !== undefined && !isReasoningEffort(reasoningEffort))
    throw new Error("Invalid reasoning effort");
  if (reasoningEffort !== undefined && modelProtocol === "anthropic-messages")
    throw new Error("reasoningEffort requires chat-completions or responses");
  const aliases = local.modelAliases;
  if (aliases !== undefined && (!aliases || typeof aliases !== "object" || Array.isArray(aliases) ||
      Object.entries(aliases).some(([alias, target]) =>
        !/^[a-z][a-z0-9_-]{0,63}$/.test(alias) || typeof target !== "string" ||
        !target.trim() || target.trim() !== target || target.length > 256 || Object.hasOwn(aliases, target))))
    throw new Error("modelAliases must map aliases directly to model IDs");
  const modelAliases = aliases as Record<string, string> | undefined;
  const textOnlyModels = local.textOnlyModels;
  if (textOnlyModels !== undefined && (!Array.isArray(textOnlyModels) || textOnlyModels.length > 256 ||
      textOnlyModels.some(model => typeof model !== "string" || !model.length || model.length > 256 || /\s/.test(model))))
    throw new Error("textOnlyModels must list model IDs");
  const resolveModel = (selection: string | undefined) => {
    const name = selection?.trim();
    return name && modelAliases && Object.hasOwn(modelAliases, name) ? modelAliases[name] : name;
  };
  const configuredModel = resolveModel(process.env.HARNESS_MODEL || (local.model as string | undefined));
  const model = configuredModel || "deepseek-v4.1-flash";
  const delegationModel = process.env.HARNESS_DELEGATION_MODEL ?? local.delegationModel;
  const compactionModel = process.env.HARNESS_COMPACTION_MODEL ?? local.compactionModel;
  if (compactionModel !== undefined && (typeof compactionModel !== "string" ||
      !compactionModel.trim() || compactionModel.length > 256))
    throw new Error("Invalid compaction model");
  if (delegationModel !== undefined && (typeof delegationModel !== "string" ||
      !delegationModel.trim() || delegationModel.length > 256))
    throw new Error("Invalid delegation model");
  const modelPrices = local.modelPrices;
  if (modelPrices !== undefined && (!modelPrices || typeof modelPrices !== "object" || Array.isArray(modelPrices) ||
      Object.entries(modelPrices).some(([name, price]) => !name.trim() || !validTokenPrice(price))))
    throw new Error("Invalid modelPrices configuration");
  const maxCostUsd = process.env.HARNESS_MAX_COST_USD === undefined ? local.maxCostUsd : Number(process.env.HARNESS_MAX_COST_USD);
  if (maxCostUsd !== undefined && (typeof maxCostUsd !== "number" || !Number.isFinite(maxCostUsd) || maxCostUsd <= 0 ||
      !modelPrices || !Object.hasOwn(modelPrices, model)))
    throw new Error("A positive maxCostUsd requires a price for the configured model");
  if ((localModelBackend || modelProtocol !== "chat-completions") && !configuredModel?.trim())
    throw new Error(`Set HARNESS_MODEL or model for ${localModelBackend ?? modelProtocol}`);
  const localEndpoint = localModelBackend === "ollama" ? "http://127.0.0.1:11434/v1"
    : localModelBackend === "llama.cpp" ? "http://127.0.0.1:8080/v1" : undefined;
  const baseUrl =
    process.env.HARNESS_BASE_URL ||
    (local.baseUrl as string | undefined) ||
    localEndpoint ||
    (modelProtocol === "anthropic-messages" ? "https://api.anthropic.com/v1" : "https://opencode.ai/inference/go/openai/v1");
  const openCode = baseUrl === (modelProtocol === "anthropic-messages"
    ? "https://opencode.ai/inference/go/anthropic/v1"
    : "https://opencode.ai/inference/go/openai/v1");
  let apiKey =
    process.env.HARNESS_API_KEY ||
    (modelProtocol === "anthropic-messages" && baseUrl === "https://api.anthropic.com/v1"
      ? process.env.ANTHROPIC_API_KEY
      : undefined) ||
    (openCode
      ? process.env.OPENCODE_API_KEY || process.env.OPENCODE_GO_API_KEY
      : undefined);
  // Reuse the project's existing OpenCode credential only for that exact service.
  if (!apiKey && openCode) {
    try {
      apiKey = JSON.parse(
        await readFile(
          resolve(homedir(), ".local/share/opencode/auth.json"),
          "utf8",
        ),
      )["opencode-go"]?.key;
    } catch {
      /* local unauthenticated providers are also supported */
    }
  }
  const mcpServers = local.mcpServers ?? [];
  if (local.jobLimits !== undefined) new TerminalJobs("", "", local.jobLimits as JobLimits);
  const terminalSandboxImage = process.env.HARNESS_TERMINAL_SANDBOX_IMAGE ?? local.terminalSandboxImage;
  if (terminalSandboxImage !== undefined && (typeof terminalSandboxImage !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,254}$/.test(terminalSandboxImage)))
    throw new Error("Invalid terminalSandboxImage");
  const mode = process.env.HARNESS_MODE ?? local.mode ?? "execute";
  if (mode !== "execute" && mode !== "plan") throw new Error("Invalid Harness mode");
  validateMcpServers(mcpServers);
  if (local.nativeOutputSchema !== undefined && typeof local.nativeOutputSchema !== "boolean")
    throw new Error("nativeOutputSchema must be a boolean");
  if (local.toolPolicy !== undefined && (!local.toolPolicy || typeof local.toolPolicy !== "object" || Array.isArray(local.toolPolicy) ||
      Object.entries(local.toolPolicy).some(([name, policy]) => !name.trim() || !["ask", "deny"].includes(String(policy)))))
    throw new Error("toolPolicy must map tool names to ask or deny");
  if (local.outputSchema !== undefined) {
    if (!local.outputSchema || typeof local.outputSchema !== "object" || Array.isArray(local.outputSchema))
      throw new Error("outputSchema must be a JSON Schema object");
    compileToolSchema(local.outputSchema as Record<string, unknown>);
  }
  const delegationRoles = parseDelegationRoles(local.delegationRoles, resolveModel);
  validateRunStorageLimits(local.runStorageLimits);
  return {
    cwd,
    jobLimits: local.jobLimits as JobLimits | undefined,
    runStorageLimits: local.runStorageLimits as NativeConfig["runStorageLimits"],
    terminalSandboxImage,
    terminalSandboxLimits: local.terminalSandboxLimits === undefined ? undefined : terminalSandboxLimits(local.terminalSandboxLimits),
    configFile,
    mode,
    captureModelInput: process.env.HARNESS_CAPTURE_MODEL_INPUT === "1",
    profile,
    apiKey,
    baseUrl,
    modelProtocol,
    fallbackProvider: parseFallbackProvider(local.fallbackProvider, resolveModel),
    primaryRoutes: parsePrimaryRoutes(local.primaryRoutes, resolveModel, delegationRoles, mcpServers),
    localModelBackend,
    reasoningEffort,
    nativeOutputSchema: local.nativeOutputSchema as boolean | undefined,
    mcpServers,
    toolPolicy: local.toolPolicy as NativeConfig["toolPolicy"],
    ...(local.outputSchema === undefined ? {} : { outputSchema: local.outputSchema as Record<string, unknown> }),
    skillRoots: paths("skillRoots", [resolve(homedir(), ".codex/skills")]),
    instructionFiles: paths("instructionFiles", [
      resolve(homedir(), ".codex/AGENTS.md"),
    ]),
    resourceRoots: paths("resourceRoots", []),
    model,
    delegationModel: resolveModel(delegationModel),
    delegationRoles,
    delegationProvider: parseDelegationProvider(local.delegationProvider, resolveModel(delegationModel)),
    compactionModel: resolveModel(compactionModel),
    modelAliases,
    textOnlyModels: textOnlyModels as string[] | undefined,
    modelPrices: modelPrices as NativeConfig["modelPrices"],
    maxCostUsd: maxCostUsd as number | undefined,
    storage: resolve(
      process.env.HARNESS_STORAGE ||
        resolve(runtimeHome, "native-harness"),
    ),
    port: integer(process.env.PORT, 4173, 0, 65535),
    maxTokens: configuredInteger("maxTokens", "HARNESS_MAX_TOKENS", 8192, 1, 131072),
    ...(process.env.HARNESS_COMPACTION_MAX_TOKENS === undefined && local.compactionMaxTokens === undefined ? {} : {
      compactionMaxTokens: configuredInteger("compactionMaxTokens", "HARNESS_COMPACTION_MAX_TOKENS", 8192, 1, 131072),
    }),
    ...(process.env.HARNESS_COMPACTION_MAX_CONTEXT_CHARS === undefined && local.compactionMaxContextChars === undefined ? {} : {
      compactionMaxContextChars: configuredInteger("compactionMaxContextChars", "HARNESS_COMPACTION_MAX_CONTEXT_CHARS", 512000, 1000, 32000000),
    }),
    maxSteps: configuredInteger("maxSteps", "HARNESS_MAX_STEPS", 64, 1, 1000),
    compactKeepTurns: configuredInteger("compactKeepTurns", "HARNESS_COMPACT_KEEP_TURNS", 2, 1, 32),
    ...(process.env.HARNESS_TOOL_TIMEOUT_MS === undefined && local.toolTimeoutMs === undefined ? {} : {
      toolTimeoutMs: configuredInteger("toolTimeoutMs", "HARNESS_TOOL_TIMEOUT_MS", 60000, 1, 86400000),
    }),
    ...(process.env.HARNESS_MAX_TOTAL_TOKENS === undefined && local.maxTotalTokens === undefined ? {} : {
      maxTotalTokens: configuredInteger("maxTotalTokens", "HARNESS_MAX_TOTAL_TOKENS", 100000, 1, 1000000000),
    }),
    maxConcurrentRuns: configuredInteger("maxConcurrentRuns", "HARNESS_CONCURRENCY", 3, 1, 32),
    maxConcurrentModelRequests: configuredInteger("maxConcurrentModelRequests", "HARNESS_MODEL_CONCURRENCY", 3, 1, 32),
    ...(process.env.HARNESS_MODEL_REQUESTS_PER_MINUTE === undefined && local.modelRequestsPerMinute === undefined ? {} : {
      modelRequestsPerMinute: configuredInteger("modelRequestsPerMinute", "HARNESS_MODEL_REQUESTS_PER_MINUTE", 60, 1, 10000),
    }),
    maxQueuedRuns: configuredInteger("maxQueuedRuns", "HARNESS_QUEUE_LIMIT", 100, 1, 10000),
    ...(process.env.HARNESS_RUN_TIMEOUT_MS === undefined && local.runTimeoutMs === undefined ? {} : {
      runTimeoutMs: configuredInteger("runTimeoutMs", "HARNESS_RUN_TIMEOUT_MS", 1800000, 1000, 86400000),
    }),
    maxRetries: integer(process.env.HARNESS_MODEL_RETRIES, 2, 0, 5),
    maxContextChars: integer(
      process.env.HARNESS_MAX_CONTEXT_CHARS,
      512000,
      1000,
      32000000,
    ),
    timeoutMs: integer(
      process.env.HARNESS_MODEL_TIMEOUT_MS,
      localModelBackend ? 600000 : 180000,
      1000,
      1800000,
    ),
  };
}
const delegatedTools = ["read", "list", "search", "glob", "stat", "read_output", "search_output"];

function validateDelegatedTools(value: unknown): asserts value is string[] | undefined {
  if (value !== undefined && (!Array.isArray(value) || value.length > delegatedTools.length ||
      new Set(value).size !== value.length || value.some(tool => !delegatedTools.includes(tool))))
    throw new Error("Delegation role allowTools must list distinct read-only tools");
}

function parseDelegationRoles(value: unknown, resolveModel: (model: string) => string | undefined): NativeConfig["delegationRoles"] {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length > 16)
    throw new Error("delegationRoles must map up to 16 names to read-only agent roles");
  return Object.fromEntries(Object.entries(value).map(([name, role]) => {
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(name) || !role || typeof role !== "object" || Array.isArray(role) ||
        Object.keys(role).some(key => !["description", "instructions", "model", "provider", "tokenPrice", "allowTools"].includes(key)))
      throw new Error("Invalid delegation role");
    const { description, instructions, model, tokenPrice, allowTools } = role;
    if (typeof description !== "string" || !description.trim() || description.length > 250 ||
        typeof instructions !== "string" || !instructions.trim() || instructions.length > 8000 ||
        typeof model !== "string" || !model || model.length > 256 || /[\s\x00-\x1f\x7f]/.test(model))
      throw new Error("Delegation roles require a description, instructions, and model");
    if (tokenPrice !== undefined && !validTokenPrice(tokenPrice)) throw new Error("Invalid delegation role tokenPrice");
    validateDelegatedTools(allowTools);
    return [name, { description, instructions, model: resolveModel(model)!, tokenPrice, allowTools,
      provider: parseDelegationProvider(role.provider, model, "delegationRoles provider") }];
  }));
}
type PrimaryProviderRoute = NonNullable<NativeConfig["delegationProvider"]> & {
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

function validatePrimaryDelegationRoles(value: unknown, roles?: DelegationRoles): asserts value is string[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 16 || new Set(value).size !== value.length ||
      value.some(role => typeof role !== "string" || !roles || !Object.hasOwn(roles, role)))
    throw new Error("Primary provider route delegationRoles must list distinct configured delegation roles");
}

function validatePrimaryDenyTools(value: unknown): asserts value is string[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 256 || new Set(value).size !== value.length ||
      value.some(name => typeof name !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(name)))
    throw new Error("Primary provider route denyTools must list distinct exact tool names");
}

function validatePrimaryMcpServers(value: unknown, servers: McpServerConfig[]): asserts value is string[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > servers.length || new Set(value).size !== value.length ||
      value.some(name => typeof name !== "string" || !servers.some(server => server.name === name)))
    throw new Error("Primary provider route mcpServers must list distinct configured MCP server names");
}

function parsePrimaryRoutes(value: unknown, resolveModel: (model: string) => string | undefined,
  roles: DelegationRoles | undefined, servers: McpServerConfig[]): NativeConfig["primaryRoutes"] {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length > 16)
    throw new Error("primaryRoutes must map up to 16 names to primary provider routes");
  return Object.fromEntries(Object.entries(value).map(([name, config]) => {
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(name) || !config || typeof config !== "object" || Array.isArray(config))
      throw new Error("Invalid primary provider route");
    const { model, maxTokens, timeoutMs, tokenPrice, delegationRoles, denyTools, mcpServers, fallbackProvider, maxConcurrentModelRequests, ...provider } = config;
    if (typeof model !== "string" || !model || model.length > 256 || /[\s\x00-\x1f\x7f]/.test(model))
      throw new Error("Invalid primary provider route model");
    if (tokenPrice !== undefined && !validTokenPrice(tokenPrice))
      throw new Error("Invalid primary provider route tokenPrice");
    if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 131072))
      throw new Error("Invalid primary provider route maxTokens");
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 1800000))
      throw new Error("Invalid primary provider route timeoutMs");
    validatePrimaryDelegationRoles(delegationRoles, roles);
    validatePrimaryDenyTools(denyTools);
    validatePrimaryMcpServers(mcpServers, servers);
    if (maxConcurrentModelRequests !== undefined &&
        (!Number.isSafeInteger(maxConcurrentModelRequests) || maxConcurrentModelRequests < 1 || maxConcurrentModelRequests > 32))
      throw new Error("Invalid primary provider route model request concurrency");
    return [name, { ...parseDelegationProvider(provider, model, "primaryRoutes")!, model: resolveModel(model)!, tokenPrice, delegationRoles, denyTools, mcpServers,
      maxTokens, timeoutMs, maxConcurrentModelRequests, fallbackProvider: parseFallbackProvider(fallbackProvider, resolveModel) }];
  }));
}

function parseDelegationProvider(value: unknown, model: string | undefined, field = "delegationProvider"): NativeConfig["delegationProvider"] {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid " + field + " configuration");
  const { modelProtocol, baseUrl, apiKeyEnv } = value as Record<string, unknown>;
  if (!model || !isModelProtocol(modelProtocol) || typeof baseUrl !== "string" || !baseUrl.trim() ||
      Object.keys(value).some(key => !["modelProtocol", "baseUrl", "apiKeyEnv"].includes(key)))
    throw new Error(field + " requires a model, modelProtocol and baseUrl");
  if (apiKeyEnv !== undefined && (typeof apiKeyEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)))
    throw new Error("Invalid " + field + " apiKeyEnv");
  const apiKey = typeof apiKeyEnv === "string" ? process.env[apiKeyEnv] : undefined;
  if (apiKeyEnv !== undefined && !apiKey?.trim())
    throw new Error("Configured " + field + " credential environment variable is empty");
  return { modelProtocol, baseUrl, apiKey };
}

function parseFallbackProvider(value: unknown, resolveModel: (model: string) => string | undefined): NativeConfig["fallbackProvider"] {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid fallbackProvider configuration");
  const { baseUrl, apiKeyEnv, cooldownMs, tokenPrice, model, modelProtocol } = value as Record<string, unknown>;
  if (typeof baseUrl !== "string" || !baseUrl.trim() ||
      Object.keys(value).some(key => !["baseUrl", "apiKeyEnv", "cooldownMs", "tokenPrice", "model", "modelProtocol"].includes(key)))
    throw new Error("fallbackProvider requires a baseUrl");
  if (apiKeyEnv !== undefined && (typeof apiKeyEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)))
    throw new Error("Invalid fallbackProvider apiKeyEnv");
  const apiKey = typeof apiKeyEnv === "string" ? process.env[apiKeyEnv] : undefined;
  if (apiKeyEnv !== undefined && !apiKey?.trim())
    throw new Error("Configured fallbackProvider credential environment variable is empty");
  validateFallbackCooldown(cooldownMs);
  if (tokenPrice !== undefined && !validTokenPrice(tokenPrice)) throw new Error("Invalid fallbackProvider tokenPrice");
  if (model !== undefined && !validFallbackModel(model)) throw new Error("Invalid fallbackProvider model");
  if (modelProtocol !== undefined && !isModelProtocol(modelProtocol)) throw new Error("Invalid fallbackProvider modelProtocol");
  return { baseUrl, apiKey, cooldownMs, tokenPrice, modelProtocol, model: model === undefined ? undefined : resolveModel(model) };
}

export async function createNativeServer(config: NativeConfig) {
  const protectedPaths = [config.storage, config.storage + ".lock", config.configFile || process.env.HARNESS_CONFIG ||
    fileURLToPath(new URL("../.local/harness.config.yml", import.meta.url))];
  const tighter = (first?: number, second?: number) =>
    first === undefined ? second : second === undefined ? first : Math.min(first, second);
  const mcpServers = config.mcpServers ?? [];
  for (const route of Object.values(config.primaryRoutes ?? {})) {
    validatePrimaryDelegationRoles(route.delegationRoles, config.delegationRoles);
    validatePrimaryDenyTools(route.denyTools);
    validatePrimaryMcpServers(route.mcpServers, mcpServers);
  }
  for (const role of Object.values(config.delegationRoles ?? {})) validateDelegatedTools(role.allowTools);
  const routing = createNativeModelRouting(config);
  const { roles, pricedRoles, delegationPriced } = routing;
  await mkdir(config.storage, { recursive: true });
  let compromised = false;
  const release = await lock(config.storage, {
    stale: 30000,
    update: 10000,
    onCompromised: () => {
      compromised = true;
      void owned?.close();
    },
  });
  let owned: { close(): Promise<void> } | undefined;
  let releasing: Promise<void> | undefined;
  const releaseOnce = () => (releasing ??= release());
  try {
    const sandboxImage = config.terminalSandboxImage;
    const usesDockerMcp = mcpServers.some(server => server.enabled !== false && server.transport === "docker");
    const dockerOwner = sandboxImage || usesDockerMcp ? await realpath(config.storage) : undefined;
    const sandboxOwner = sandboxImage ? dockerOwner : undefined;
    const assertLease = () => {
      if (compromised) throw new Error("Harness storage lock is unavailable");
    };
    let mcpRecovery: Promise<void> | undefined;
    const ownedDocker = usesDockerMcp && dockerOwner ? {
      owner: dockerOwner, assertLease,
      ensureReady: async () => {
        assertLease();
        await (mcpRecovery ??= recoverDockerMcp(dockerOwner, assertLease).catch(error => {
          mcpRecovery = undefined;
          throw error;
        }));
        assertLease();
      },
    } : undefined;
    let sandboxRecovery: Promise<void> | undefined;
    const ensureSandboxRecovery = (owner: string) =>
      sandboxRecovery ??= recoverTerminalSandboxes(owner).catch(error => {
        sandboxRecovery = undefined;
        throw error;
      });
    if (sandboxOwner) await ensureSandboxRecovery(sandboxOwner).catch(() => {});
    await ownedDocker?.ensureReady().catch(() => {});
    assertLease();
    const executeTerminal: typeof runTerminal = async (command, options) => {
      if (sandboxOwner) {
        options.signal?.throwIfAborted();
        if (compromised) throw new Error("Harness storage lock is unavailable");
        await ensureSandboxRecovery(sandboxOwner);
        if (compromised) throw new Error("Harness storage lock is unavailable");
      }
      return runTerminal(command, { ...options, sandboxImage, sandboxOwner, sandboxLimits: config.terminalSandboxLimits, protectedPaths });
    };
    const service = await createHarnessServer(
      {
        cwd: config.cwd,
        env: {},
        ...routing.serviceModelOptions,
        maxConcurrentRuns: config.maxConcurrentRuns,
        maxQueuedRuns: config.maxQueuedRuns,
        runTimeoutMs: config.runTimeoutMs,
        runStorageLimits: config.runStorageLimits,
        supportsSteering: true,
        supportsPermissionUpdates: true,
        supportsCompaction: true,
        supportsOutputSchema: true,
        supportsGoalTokenBudget: true,
        supportsDelegation: true,
        serviceToken: process.env.HARNESS_SERVICE_TOKEN,
        protectedPaths: [config.configFile || process.env.HARNESS_CONFIG ||
          fileURLToPath(new URL("../.local/harness.config.yml", import.meta.url))],
        executionPolicy: { mode: config.mode ?? "execute", osSandbox: false, terminalBackend: sandboxImage ? "docker" : "host",
          channels: { terminal: sandboxImage ? "docker" : "host", files: "host-workspace", webFetch: "host-public-network",
            mcp: mcpServers.filter(server => server.enabled !== false).map(server => ({ name: server.name,
              transport: server.transport ?? "stdio", execution: server.transport === "docker" ? "docker" :
                server.transport === "http" || server.transport === "sse" ? "remote" : "host" })) },
          toolPolicy: config.toolPolicy ?? {}, profile: config.profile },
      },
      config.storage,
      (options, checkpoint) => {
        const outputs = new OutputStore(config.storage, options.cwd);
        const { textOnly, roleConfig, primaryRoute, tokenPrice, compactionRoute, generate, compact } = routing.forRun(options);
        let runtime: NativeRuntime | undefined;
        const jobs = new TerminalJobs(resolve(config.storage, "jobs", options.runId ?? randomUUID()), options.cwd, config.jobLimits, executeTerminal);
        let currentHistory = options.history ?? [];
        let historicalJobs: { id: string; status: string; statusDetail?: string }[] = [];
        const mcp = new McpConnections();
        const controller = new AbortController();
        const queuedSteering: { text: string; id?: string }[] = [];
        return {
          withdrawSteering(id) {
            if (runtime) return runtime.withdrawSteering(id);
            const index = queuedSteering.findIndex(instruction => instruction.id === id);
            if (index < 0) return false;
            queuedSteering.splice(index, 1);
            return true;
          },
          async steer(text, id) {
            if (controller.signal.aborted) throw new Error("Runtime stopped");
            if (runtime) await runtime.steer(text, id);
            else {
              if (queuedSteering.length >= 16)
                throw new Error("Steering queue full");
              queuedSteering.push({ text, id });
            }
          },
          async run(prompt, emit, signal) {
            if (compromised) throw new Error("Runtime storage ownership lost");
            const combined = AbortSignal.any([signal, controller.signal]);
            const catalog = await SkillCatalog.discover(
              config.skillRoots ?? [],
            );
            const role = options.delegationRole;
            const roleInstructions = roleConfig?.instructions;
            const loadSystem = async () => {
              const base = await instructions(options.cwd, config.instructionFiles, options.model, sandboxImage !== undefined);
              const workingState = recoveryContext(currentHistory, [...historicalJobs, ...jobs.list()]);
              return (roleInstructions ? base + "\n\nConfigured read-only agent role " + role + ":\n" + roleInstructions : base) + workingState;
            };
            if (options.historyRunId) {
              const previous = await TerminalJobs.inspect(resolve(config.storage, "jobs", options.historyRunId));
              if ("jobs" in previous) historicalJobs = previous.jobs.map(job => job.status === "running"
                ? { id: job.id, status: "unknown", statusDetail: "Historical owner has no confirmed completion. Inspect actual state before retrying." }
                : { id: job.id, status: job.status, statusDetail: job.statusDetail });
            }
            const system = await loadSystem();
            const costLimited = config.maxCostUsd !== undefined || options.goalBudget?.maxCostUsd !== undefined;
            const eligibleRoles = costLimited ? pricedRoles : roles;
            const availableRoles = primaryRoute
              ? eligibleRoles.filter(([name]) => primaryRoute.delegationRoles?.includes(name))
              : eligibleRoles;
            const defaultDelegationAllowed = !primaryRoute && (!costLimited || delegationPriced);
            combined.throwIfAborted();
            try {
              await jobs.initialize();
              if (!textOnly && !options.compactOnly && options.executionPolicy?.mode !== "plan") {
                const selected = primaryRoute?.mcpServers;
                const servers = selected === undefined ? mcpServers :
                  mcpServers.filter(server => server.required || selected.includes(server.name));
                await mcp.connect(servers, options.cwd, combined, result => {
                  emit({ type: "activity", label: "MCP discovery · " + result.name,
                    detail: JSON.stringify(result), status: result.status === "failed" ? "error" : "done" });
                }, { ownedDocker });
              }
              runtime = new NativeRuntime({
                preserveOutput: (text, signal) =>
                  outputs.preserve(text, signal),
                generate,
                textOnly,
                compactOnly: options.compactOnly,
                allowQuestions: !options.delegatedFrom,
                delegate: defaultDelegationAllowed || availableRoles.length ? options.delegate : undefined,
                delegationRoles: Object.fromEntries(availableRoles.map(([name, role]) => [name, role.description])),
                delegationRequiresRole: !defaultDelegationAllowed,
                checkpoint: async messages => { currentHistory = messages; await checkpoint?.(messages); },
                system,
                mode: options.executionPolicy?.mode ?? config.mode,
                captureModelInput: config.captureModelInput,
                refreshSystem: loadSystem,
                history: options.history,
                maxContextChars: config.maxContextChars,
                compactKeepTurns: config.compactKeepTurns,
                maxSteps: options.delegatedFrom ? Math.min(8, config.maxSteps) : config.maxSteps,
                maxTotalTokens: tighter(config.maxTotalTokens, options.goalBudget?.maxTokens),
                tokenPrice,
                compactionRoute,
                maxCostUsd: tighter(config.maxCostUsd, options.goalBudget?.maxCostUsd),
                outputSchema: options.delegatedFrom ? undefined : options.outputSchema ?? config.outputSchema,
                toolPolicy: options.executionPolicy?.toolPolicy,
                toolTimeoutMs: config.toolTimeoutMs,
                compact,
                tools: textOnly ? [] : [
                  outputs.tool(),
                  outputs.searchTool(),
                  ...webTools(),
                  ...jobTools(jobs, sandboxImage !== undefined),
                  ...planTools(options.history),
                  ...workspaceTools(options.cwd, options.currentPermission ?? options.permission ?? "ask", protectedPaths,
                    options.runId ? new FileCheckpoints(config.storage, options.runId, options.cwd) : undefined, executeTerminal, sandboxImage !== undefined),
                  ...catalog.tools(),
                  ...resourceTools(config.resourceRoots ?? []),
                  ...mcp.tools(),
                ].filter(tool => !options.delegatedFrom || (roleConfig?.allowTools ?? delegatedTools).includes(tool.name)),
              });
              const running = runtime.run(prompt, emit, combined);
              for (const instruction of queuedSteering.splice(0))
                await runtime.steer(instruction.text, instruction.id);
              await running;
            } finally {
              try { await jobs.close(); } finally { await mcp.close(); }
            }
          },
          async stop() {
            controller.abort(new Error("Runtime stopped"));
            await runtime?.stop();
            await jobs.close();
            await mcp.close();
          },
          async respond(id, response) {
            if (!runtime) throw new Error("Runtime not ready");
            await runtime.respond(id, response);
          },
        };
      },
    );
    let closing: Promise<void> | undefined;
    const close = () =>
      (closing ??= (async () => {
        service.server.close();
        await service.runs.close();
        service.server.closeAllConnections();
        await releaseOnce();
      })());
    owned = { close };
    return { ...service, close };
  } catch (error) {
    await releaseOnce();
    throw error;
  }
}
export async function serveNative(selection: ConfigSelection = {}): Promise<number> {
  let cleanup: (() => Promise<void>) | undefined;
  try {
    const config = await nativeConfig(selection);
    const { server, close } = await createNativeServer(config);
    cleanup = close;
    server.listen(config.port, "127.0.0.1");
    await once(server, "listening");
    const address = server.address() as { port: number };
    console.log(
      `Native Harness: http://127.0.0.1:${address.port}/\nProject: ${config.cwd}\nModel: ${config.model}`,
    );
    console.error(config.terminalSandboxImage
      ? "Approved terminal commands use a Docker sandbox; native file tools and MCP remain outside the container."
      : "No OS sandbox (无沙箱). Approved terminal commands run with the host user's permissions.");
    let closing = false;
    const stop = () => {
      if (closing) return;
      closing = true;
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
      void close().catch(() => {
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    return 0;
  } catch (error) {
    await cleanup?.().catch(() => {});
    console.error(`Native Harness startup failed: ${(error as Error).message}`);
    return 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  process.exitCode = await serveNative();
