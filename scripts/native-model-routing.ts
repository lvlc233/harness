import type { NativeConfig } from "./serve-native";
import type { RuntimeOptions } from "./runtime-contract";
import { PartialModelError, type KernelOptions } from "./kernel/runtime";
import { createCompactor } from "./kernel/compaction";
import { providerIdentity, compatibleProvider, ModelConnectionError, requestOutputTokens, TransientModelHttpError, type ProviderConfig } from "./kernel/provider";
import type { ProviderLimits } from "./kernel/provider-limits";
import { anthropicProvider } from "./kernel/provider-anthropic";
import { responsesMinimumOutputTokens, responsesProvider } from "./kernel/provider-responses";
import { ModelQueue, ModelRateWindow } from "./kernel/model-queue";
import { validTokenPrice } from "../src/domain/run-cost";

const providers = { "chat-completions": compatibleProvider, "anthropic-messages": anthropicProvider, responses: responsesProvider };

export type ModelProtocol = keyof typeof providers;

export function isModelProtocol(value: unknown): value is ModelProtocol {
  return typeof value === "string" && Object.hasOwn(providers, value);
}

export function validateFallbackCooldown(value: unknown): asserts value is number | undefined {
  if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 300000))
    throw new Error("fallbackProvider cooldownMs must be an integer from 1 to 300000");
}

export function validFallbackModel(model: unknown): model is string {
  return typeof model === "string" && model.length > 0 && model.length <= 256 && !/[\s\x00-\x1f\x7f]/.test(model);
}

export function createNativeModelRouting(config: NativeConfig) {
  if (config.compactionMaxTokens !== undefined && (!Number.isSafeInteger(config.compactionMaxTokens) ||
    config.compactionMaxTokens < 1 || config.compactionMaxTokens > 131072))
    throw new Error("Invalid compactionMaxTokens");
  if (config.compactionMaxContextChars !== undefined && (!Number.isSafeInteger(config.compactionMaxContextChars) ||
    config.compactionMaxContextChars < 1000 || config.compactionMaxContextChars > 32000000))
    throw new Error("Invalid compactionMaxContextChars");
  if (config.nativeOutputSchema && config.modelProtocol === "anthropic-messages")
    throw new Error("nativeOutputSchema requires chat-completions or responses");
  const modelQueue = new ModelQueue(config.maxConcurrentModelRequests ?? 3);
  const rateWindow = config.modelRequestsPerMinute === undefined ? undefined : new ModelRateWindow(config.modelRequestsPerMinute);
  const reportedLimits = new Map<string, ProviderLimits & { model: string; route?: "delegation" | "fallback" | "named-primary"; role?: string; primaryRoute?: string }>();
  const priceFor = (model: string) => config.modelPrices && Object.hasOwn(config.modelPrices, model) ? config.modelPrices[model] : undefined;
  const delegationPriced = priceFor(config.delegationModel ?? config.model) !== undefined;
  const provider = providers[config.modelProtocol ?? "chat-completions"];
  provider(config); // Validate service configuration before claiming storage ownership.
  const fallback = config.fallbackProvider;
  const primaryCooldowns = new Map<string, { until: number; reason: number | "connection" }>();
  const validateFallback = (main: ProviderConfig, adapter: typeof provider, alternate: typeof fallback) => {
    if (!alternate) return;
    if (alternate.tokenPrice !== undefined && !validTokenPrice(alternate.tokenPrice))
      throw new Error("Invalid fallbackProvider tokenPrice");
    validateFallbackCooldown(alternate.cooldownMs);
    if (alternate.model !== undefined && !validFallbackModel(alternate.model))
      throw new Error("Invalid fallbackProvider model");
    if (alternate.model && config.textOnlyModels?.includes(alternate.model) && !config.textOnlyModels.includes(main.model))
      throw new Error("A text-only fallback model requires a text-only primary model");
    if (alternate.modelProtocol !== undefined && !isModelProtocol(alternate.modelProtocol))
      throw new Error("Invalid fallbackProvider modelProtocol");
    (alternate.modelProtocol ? providers[alternate.modelProtocol] : adapter)({
      ...main, baseUrl: alternate.baseUrl, apiKey: alternate.apiKey, model: alternate.model ?? main.model,
      maxRetries: 0, reasoningEffort: alternate.modelProtocol === "anthropic-messages" ? undefined : main.reasoningEffort,
    });
  };
  validateFallback(config, provider, fallback);
  const secondary = config.delegationProvider;
  if (secondary) {
    if (!config.delegationModel || !isModelProtocol(secondary.modelProtocol))
      throw new Error("delegationProvider requires a delegation model and a supported protocol");
    providers[secondary.modelProtocol]({ ...config, ...secondary, model: config.delegationModel, reasoningEffort: undefined });
  }
  const primaryRoutes = Object.entries(config.primaryRoutes ?? {});
  const routeQueues = new Map<string, ModelQueue>();
  for (const [name, route] of primaryRoutes) {
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(name) || !isModelProtocol(route.modelProtocol) ||
        (route.maxTokens !== undefined && (!Number.isSafeInteger(route.maxTokens) || route.maxTokens < 1 || route.maxTokens > 131072)) ||
        (route.timeoutMs !== undefined && (!Number.isSafeInteger(route.timeoutMs) || route.timeoutMs < 1000 || route.timeoutMs > 1800000)) ||
        (route.tokenPrice !== undefined && !validTokenPrice(route.tokenPrice)))
      throw new Error("Invalid primary provider route");
    const routeConfig = { ...config, ...route, reasoningEffort: undefined };
    providers[route.modelProtocol](routeConfig);
    validateFallback(routeConfig, providers[route.modelProtocol], route.fallbackProvider);
    if (route.maxConcurrentModelRequests !== undefined)
      routeQueues.set(name, new ModelQueue(route.maxConcurrentModelRequests));
  }
  const roles = Object.entries(config.delegationRoles ?? {});
  const rolePrice = (role: NonNullable<NativeConfig["delegationRoles"]>[string]) => role.tokenPrice ?? priceFor(role.model);
  const pricedRoles = roles.filter(([, role]) => rolePrice(role) !== undefined);
  for (const [, role] of roles) {
    if (role.tokenPrice !== undefined && !validTokenPrice(role.tokenPrice)) throw new Error("Invalid delegation role tokenPrice");
    const route = role.provider;
    if (!route) continue;
    if (!isModelProtocol(route.modelProtocol)) throw new Error("Unsupported delegation role provider protocol");
    providers[route.modelProtocol]({ ...config, baseUrl: route.baseUrl, apiKey: route.apiKey, model: role.model, reasoningEffort: undefined });
  }

  const serviceModelOptions: Pick<RuntimeOptions,
    "provider" | "model" | "delegationModel" | "delegationRoles" | "delegationRoleProviders" |
    "delegationProvider" | "primaryRoutes" | "hasFallbackProvider" | "selectModel" | "modelAdmissionStatus" |
    "supportsReasoningEffort" | "supportsGoalCostBudget"> = {
    provider: config.modelProtocol ?? "chat-completions",
    model: config.model,
    delegationModel: config.delegationModel,
    delegationRoles: Object.fromEntries(roles.map(([name, { description, instructions, model }]) =>
      [name, { description, instructions, model }])),
    delegationRoleProviders: Object.fromEntries(roles.flatMap(([name, role]) =>
      role.provider ? [[name, role.provider.modelProtocol]] : [])),
    delegationProvider: secondary?.modelProtocol,
    primaryRoutes: Object.fromEntries(primaryRoutes.map(([name, route]) => [name, {
      model: route.model, provider: route.modelProtocol,
      priced: config.maxCostUsd === undefined || !!(route.tokenPrice ?? priceFor(route.model)),
      supportsCostBudget: !!(route.tokenPrice ?? priceFor(route.model)),
      delegationRoles: route.delegationRoles,
      hasFallbackProvider: route.fallbackProvider !== undefined,
      denyTools: route.denyTools,
    }])),
    hasFallbackProvider: fallback !== undefined,
    selectModel: (value, resolveAlias) => {
      if (typeof value !== "string" || !value.length || value.length > 256 || /[\s\x00-\x1f\x7f]/.test(value))
        throw new Error("Invalid model selection");
      const model = resolveAlias && config.modelAliases && Object.hasOwn(config.modelAliases, value)
        ? config.modelAliases[value] : value;
      if (config.maxCostUsd !== undefined && !priceFor(model))
        throw new Error("Cost budget requires a price for the selected model");
      return model;
    },
    modelAdmissionStatus: () => ({
      concurrency: modelQueue.status(),
      ...(routeQueues.size && {
        primaryRouteConcurrency: Object.fromEntries([...routeQueues].map(([name, queue]) => [name, queue.status()])),
      }),
      rateWindow: rateWindow?.status() ?? null,
      providerLimits: Array.from(reportedLimits.values()),
    }),
    supportsReasoningEffort: config.modelProtocol !== "anthropic-messages",
    supportsGoalCostBudget: priceFor(config.model) !== undefined,
  };

  function forRun(options: RuntimeOptions) {
    const textOnly = config.textOnlyModels?.includes(options.model) ?? false;
    const roleName = options.delegationRole;
    const roleConfig = roleName && Object.hasOwn(config.delegationRoles ?? {}, roleName)
      ? config.delegationRoles?.[roleName] : undefined;
    const roleRoute = roleConfig?.provider;
    const primaryRouteName = options.primaryRoute;
    const primaryRoute = primaryRouteName && Object.hasOwn(config.primaryRoutes ?? {}, primaryRouteName)
      ? config.primaryRoutes?.[primaryRouteName] : undefined;
    if (primaryRouteName && !primaryRoute) throw new Error("Unknown primary provider route");
    const routeQueue = primaryRouteName ? routeQueues.get(primaryRouteName) : undefined;
    const admit = <T>(signal: AbortSignal, call: () => Promise<T>) =>
      routeQueue ? routeQueue.run(signal, () => modelQueue.run(signal, call)) : modelQueue.run(signal, call);
    const route = primaryRoute ?? (options.delegatedFrom ? roleRoute ?? secondary : undefined);
    const primaryMaxTokens = primaryRoute?.maxTokens ?? config.maxTokens;
    const sender = (model: string, selectedRoute?: typeof secondary, fallbackRoute?: typeof fallback, maxTokens = primaryMaxTokens) => {
      const alternate = selectedRoute ?? fallbackRoute;
      const routeName = selectedRoute ? (primaryRoute ? "named-primary" : "delegation") : fallbackRoute ? "fallback" : undefined;
      const limitRole = selectedRoute && roleRoute ? roleName : undefined;
      const limitKey = JSON.stringify([routeName ?? "primary", primaryRouteName ?? limitRole, model]);
      const protocol = selectedRoute?.modelProtocol ?? (fallbackRoute ? fallbackRoute.modelProtocol ?? primaryRoute?.modelProtocol : undefined);
      const generate = (protocol ? providers[protocol] : provider)({
        ...config,
        maxTokens,
        timeoutMs: primaryRoute?.timeoutMs ?? config.timeoutMs,
        ...(alternate && { baseUrl: alternate.baseUrl, apiKey: alternate.apiKey }),
        ...(fallbackRoute && { maxRetries: 0 }),
        beforeRequest: rateWindow ? signal => rateWindow.admit(signal) : config.beforeRequest,
        observeLimits: limits => {
          reportedLimits.delete(limitKey);
          reportedLimits.set(limitKey, { model, ...limits, ...(routeName && { route: routeName }),
            ...(limitRole && { role: limitRole }), ...(primaryRouteName && { primaryRoute: primaryRouteName }) });
          if (reportedLimits.size > 100) reportedLimits.delete(reportedLimits.keys().next().value!);
        },
        model,
        reasoningEffort: fallbackRoute && protocol === "anthropic-messages" ? undefined : primaryRoute ? options.reasoningEffort :
          selectedRoute ? undefined : options.reasoningEffort ?? config.reasoningEffort,
        sessionId: options.sessionId,
      });
      return async (...args: Parameters<typeof generate>) => {
        if (primaryRoute?.maxTokens !== undefined && (protocol ?? config.modelProtocol) === "responses")
          requestOutputTokens(maxTokens, maxTokens, responsesMinimumOutputTokens);
        try { return await generate(...args); }
        catch (error) {
          if (error instanceof PartialModelError) {
            error.partial.generation = { provider: providerIdentity(alternate?.baseUrl ?? config.baseUrl), protocol: protocol ?? config.modelProtocol ?? "chat-completions", model };
            error.partial.stopReason = "length";
          }
          throw error;
        }
      };
    };
    const send = sender(options.model, route);
    const runFallback = options.delegatedFrom ? undefined : primaryRoute ? primaryRoute.fallbackProvider : fallback;
    const fallbackModel = runFallback?.model ?? options.model;
    const fallbackPrice = runFallback?.tokenPrice ??
      (fallbackModel === options.model ? primaryRoute?.tokenPrice ?? priceFor(options.model) : priceFor(fallbackModel));
    const costLimitedFallback = config.maxCostUsd !== undefined || options.goalBudget?.maxCostUsd !== undefined;
    const fallbackProtocol = runFallback?.modelProtocol ?? primaryRoute?.modelProtocol ?? config.modelProtocol ?? "chat-completions";
    const reportedFallbackModel = runFallback?.model ?? (runFallback?.modelProtocol ? fallbackModel : undefined);
    const reasoningEffort = options.reasoningEffort ?? (primaryRoute ? undefined : config.reasoningEffort);
    const fallbackSender = runFallback && (!costLimitedFallback || fallbackPrice) &&
      (fallbackProtocol !== "anthropic-messages" || reasoningEffort === undefined) &&
      (textOnly || !config.textOnlyModels?.includes(fallbackModel))
      ? sender(fallbackModel, undefined, runFallback) : undefined;
    const cooldownKey = JSON.stringify([primaryRouteName ?? null, options.model]);
    const cooldownMs = runFallback?.cooldownMs;
    const sendStandby = fallbackSender && runFallback ? async (...args: Parameters<typeof send>) => {
      const billingRoute = { route: "fallback" as const, tokenPrice: fallbackPrice, model: reportedFallbackModel, protocol: runFallback.modelProtocol };
      try { return { ...await fallbackSender(...args), billingRoute }; }
      catch (error) {
        if (error instanceof PartialModelError) error.billingRoute = billingRoute;
        throw error;
      }
    } : undefined;
    const routedModel = !primaryRoute && (options.delegatedFrom || config.compactionModel !== options.model) ? config.compactionModel : undefined;
    const compactionMaxTokens = config.compactionMaxTokens ?? primaryMaxTokens;
    const sendCompaction = routedModel ? sender(routedModel, undefined, undefined, compactionMaxTokens) :
      sender(options.model, route, undefined, compactionMaxTokens);
    const compactionProtocol = (routedModel ? undefined : route?.modelProtocol) ?? config.modelProtocol;
    const generate: KernelOptions["generate"] = (messages, tools, signal, onText, onRetry, outputSchema, remainingTokens) =>
      admit(signal, async () => {
        const schema = !route && config.nativeOutputSchema ? outputSchema : undefined;
        const sendFallback = schema && fallbackProtocol === "anthropic-messages" ? undefined : sendStandby;
        const cooldown = sendFallback && primaryCooldowns.get(cooldownKey);
        if (cooldown && sendFallback) {
          if (cooldown.until > performance.now()) {
            signal.throwIfAborted();
            onRetry?.({ attempt: 1, waitMs: 0, reason: cooldown.reason, fallback: "cooldown", fallbackModel: reportedFallbackModel, fallbackProtocol: runFallback?.modelProtocol });
            return sendFallback(messages, tools, signal, onText, onRetry, schema, remainingTokens);
          }
          primaryCooldowns.delete(cooldownKey);
        }
        try {
          return await send(messages, tools, signal, onText, onRetry, schema, remainingTokens);
        } catch (error) {
          if (!sendFallback || !(error instanceof TransientModelHttpError || error instanceof ModelConnectionError)) throw error;
          signal.throwIfAborted();
          const reason = error instanceof TransientModelHttpError ? error.status : "connection";
          if (cooldownMs !== undefined) {
            primaryCooldowns.delete(cooldownKey);
            primaryCooldowns.set(cooldownKey, { until: performance.now() + cooldownMs, reason });
            if (primaryCooldowns.size > 100) primaryCooldowns.delete(primaryCooldowns.keys().next().value!);
          }
          onRetry?.({ attempt: (config.maxRetries ?? 2) + 2, waitMs: 0, reason, fallback: true, fallbackModel: reportedFallbackModel, fallbackProtocol: runFallback?.modelProtocol });
          return sendFallback(messages, tools, signal, onText, onRetry, schema, remainingTokens);
        }
      });
    const tokenPrice = primaryRoute?.tokenPrice ?? (roleConfig ? rolePrice(roleConfig) : priceFor(options.model));
    const compactionRoute = routedModel ? { model: routedModel, tokenPrice: priceFor(routedModel) } : undefined;
    const compact = createCompactor({
      contextLimit: config.compactionMaxContextChars ?? config.maxContextChars ?? 512000,
      maxTokens: compactionMaxTokens,
      minimumOutputTokens: compactionProtocol === "responses" ? responsesMinimumOutputTokens : 1,
      send: (input, signal, onRetry, outputBudget) => admit(signal, () =>
        sendCompaction(input, [], signal, undefined, onRetry, undefined, outputBudget)),
    });
    return { textOnly, roleConfig, primaryRoute, tokenPrice, compactionRoute, generate, compact };
  }

  return { serviceModelOptions, forRun, roles, pricedRoles, delegationPriced };
}
