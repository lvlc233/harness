import { mkdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { once } from "node:events";
import { createHarnessServer } from "./api";
import {
  delegatedTools,
  nativeConfig,
  validateDelegatedTools,
  validatePrimaryDelegationRoles,
  validatePrimaryDenyTools,
  validatePrimaryMcpServers,
} from "./config";
import { NativeRuntime } from "../kernel/loop";
import { createNativeModelRouting } from "../kernel/routing";
import type { ConfigSelection, NativeConfig } from "../kernel/config";
import { workspaceTools } from "../kernel/tools";
import { SkillCatalog } from "../kernel/skills";
import { instructions, resourceTools } from "../kernel/context";
import { OutputStore } from "../kernel/outputs";
import { FileCheckpoints } from "../kernel/checkpoints";
import { recoveryContext } from "../kernel/recovery-context";
import { planTools } from "../kernel/plan";
import { webTools } from "../kernel/web";
import { jobTools } from "../kernel/jobs";
import { TerminalJobs } from "../world/terminal/jobs";
import { recoverTerminalSandboxes, runTerminal } from "../world/terminal/terminal.mjs";
import { randomUUID } from "node:crypto";
import { lock } from "proper-lockfile";
import { McpConnections, recoverDockerMcp } from "../kernel/mcp";

export async function createNativeServer(config: NativeConfig) {
  const protectedPaths = [config.storage, config.storage + ".lock", config.configFile || process.env.HARNESS_CONFIG ||
    fileURLToPath(new URL("../../.local/harness.config.yml", import.meta.url))];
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
          fileURLToPath(new URL("../../.local/harness.config.yml", import.meta.url))],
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
