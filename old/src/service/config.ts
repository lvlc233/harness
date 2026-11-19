import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import type { ConfigSelection, NativeConfig } from "../kernel/config";
import { isModelProtocol, validFallbackModel, validateFallbackCooldown } from "../kernel/routing";
import { isReasoningEffort } from "../contract/harness";
import { validTokenPrice } from "../contract/pricing";
import type { DelegationRoles } from "../contract/runtime";
import { compileToolSchema } from "../kernel/tool-schema";
import { validateMcpServers, type McpServerConfig } from "../kernel/mcp";
import { validateRunStorageLimits } from "../run/storage";
import { TerminalJobs, type JobLimits } from "../world/terminal/jobs";
import { terminalSandboxLimits } from "../world/terminal/terminal.mjs";

export type { ConfigSelection, NativeConfig };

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
export async function nativeConfig(selection: ConfigSelection = {}): Promise<NativeConfig> {
  const profile = selection.profile ?? process.env.HARNESS_PROFILE;
  if (profile !== undefined && (!profile.trim() || profile.length > 256)) throw new Error("Invalid profile name");
  const project = fileURLToPath(new URL("../../", import.meta.url));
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

export const delegatedTools = ["read", "list", "search", "glob", "stat", "read_output", "search_output"];

export function validateDelegatedTools(value: unknown): asserts value is string[] | undefined {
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
export function validatePrimaryDelegationRoles(value: unknown, roles?: DelegationRoles): asserts value is string[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 16 || new Set(value).size !== value.length ||
      value.some(role => typeof role !== "string" || !roles || !Object.hasOwn(roles, role)))
    throw new Error("Primary provider route delegationRoles must list distinct configured delegation roles");
}

export function validatePrimaryDenyTools(value: unknown): asserts value is string[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 256 || new Set(value).size !== value.length ||
      value.some(name => typeof name !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(name)))
    throw new Error("Primary provider route denyTools must list distinct exact tool names");
}

export function validatePrimaryMcpServers(value: unknown, servers: McpServerConfig[]): asserts value is string[] | undefined {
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
