import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createLocalServer } from "./local-server";
import type { RuntimeFactory, RuntimeOptions } from "./runtime-contract";
import { HarnessRuns } from "./harness-runs";
import { HarnessProjects } from "./harness-projects";
import { HarnessWorkbenches } from "./harness-workbenches";
import { activeRun } from "../src/domain/harness";
import { summarizeUsage } from "../src/domain/run-usage";
import { summarizeCost } from "../src/domain/run-cost";
import { OutputStore } from "./kernel/outputs";
import { withFileLock } from "./kernel/file-locks";
import { TerminalJobs } from "../runtime/terminal-jobs";
import { projectPlan } from "../src/domain/task-plan";
import { shareRecord } from "./run-export";
import { FileCheckpoints } from "./kernel/file-checkpoints";
import { goalBudget, goalFileProgress, HarnessGoals, verifyGoalFile, type HarnessGoal } from "./harness-goals";
import type { HarnessRun } from "../src/domain/harness";
import { streamEventRows, streamRunEvents } from "./event-stream";

const reply = (res: ServerResponse, code: number, value: unknown) => {
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(value));
};
async function body(req: IncomingMessage, allowEmpty = false) {
  if (allowEmpty && !req.headers["content-type"] && !req.headers["transfer-encoding"] &&
      (!req.headers["content-length"] || req.headers["content-length"] === "0")) return {};
  if (!req.headers["content-type"]?.startsWith("application/json"))
    throw new Error("需要JSON请求。");
  let size = 0;
  const parts = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw new Error("输入内容过大。");
    parts.push(chunk);
  }
  if (allowEmpty && size === 0) return {};
  return JSON.parse(Buffer.concat(parts).toString("utf8"));
}
function clientRequestId(value: unknown): string | undefined {
  if (value === undefined) return;
  if (typeof value !== "string" || !value.trim() || value.length > 200)
    throw new Error("clientRequestId must be a nonblank string of at most 200 characters");
  return value;
}
export async function createHarnessServer(
  options: RuntimeOptions,
  storage: string,
  factory?: RuntimeFactory,
) {
  const projects = new HarnessProjects(
    resolve(storage, "projects.json"),
    options.cwd,
  );
  await projects.initialize();
  const workbenches = new HarnessWorkbenches(resolve(storage, "workbenches.json"));
  const runs = new HarnessRuns(resolve(storage, "runs"), options, factory, storage);
  const goals = new HarnessGoals(resolve(storage, "goals"));
  await runs.initialize();
  const projectMutation = <T>(action: () => Promise<T>) =>
    withFileLock(JSON.stringify([resolve(storage), "project-mutation"]), action);
  const goalTreeRuns = async (goal: HarnessGoal) => {
    const ids = new Set([goal.id, ...(await goals.descendants(goal)).map(child => child.id)]);
    const workspaceRuns = runs.list(goal.workspaceId);
    const rounds = workspaceRuns.filter(run => run.goal && ids.has(run.goal.id));
    const roundIds = new Set(rounds.map(run => run.id));
    return [...rounds, ...workspaceRuns.filter(run => run.delegatedFrom && roundIds.has(run.delegatedFrom))];
  };
  const readGoalBudget = async (goal: HarnessGoal) =>
    goalBudget(goal, (await goalTreeRuns(goal)).map(run => runs.get(run.id)));
  const budgetProblem = (budget: ReturnType<typeof goalBudget>) =>
    budget.remainingTokens === 0 || budget.remainingCostUsd === 0 ? "Goal budget exhausted" :
      budget.remainingTokens === null || budget.remainingCostUsd === null ? "Goal budget cannot be verified from saved usage" : undefined;
  const configuredGoalRoute = (name: unknown) => {
    const routes = options.primaryRoutes;
    const route = typeof name === "string" && routes && Object.hasOwn(routes, name) ? routes[name] : undefined;
    if (!route || !route.priced) throw new Error("Named primary route is unavailable for this goal");
    return route;
  };
  const currentGoalRoute = (goal: HarnessGoal) => {
    const binding = goal.primaryRoute;
    if (!binding) return undefined;
    const route = configuredGoalRoute(binding.name);
    if (route.model !== binding.model || route.provider !== binding.provider)
      throw new Error("Named primary route model or protocol changed since goal creation");
    return route;
  };
  const enforceTerminalSandbox = (required: boolean) => {
    if (required && options.executionPolicy?.terminalBackend !== "docker")
      throw new Error("This operation requires the Docker terminal sandbox");
  };
  const launchGoalRound = async (goal: HarnessGoal, round: number, instruction: string, previous?: HarnessRun, automatic = false) => {
    const parents = await goals.ancestors(goal);
    enforceTerminalSandbox([goal, ...parents].some(scope => scope.requireTerminalSandbox));
    if (parents.some(parent => parent.status !== "active")) throw new Error("A parent goal is inactive");
    const parentIds = new Set(parents.map(parent => parent.id));
    if ((await goalTreeRuns(goal)).some(run => activeRun(run.status)) ||
        runs.list(goal.workspaceId).some(run => run.goal && parentIds.has(run.goal.id) && activeRun(run.status)))
      throw new Error("A parent or child goal round is already running");
    const providerRoute = currentGoalRoute(goal);
    const supportsCostBudget = providerRoute ? providerRoute.supportsCostBudget : options.supportsGoalCostBudget;
    const limits: { maxTokens?: number; maxCostUsd?: number } = {};
    for (const scope of [goal, ...parents]) {
      if ((scope.maxTokens !== undefined && !options.supportsGoalTokenBudget) ||
          (scope.maxCostUsd !== undefined && !supportsCostBudget))
        throw new Error("Runtime cannot enforce the configured goal budget");
      if (scope.maxTokens === undefined && scope.maxCostUsd === undefined) continue;
      const budget = await readGoalBudget(scope);
      const problem = budgetProblem(budget);
      if (problem) throw new Error(problem);
      if (budget.remainingTokens != null) limits.maxTokens = Math.min(limits.maxTokens ?? Infinity, budget.remainingTokens);
      if (budget.remainingCostUsd != null) limits.maxCostUsd = Math.min(limits.maxCostUsd ?? Infinity, budget.remainingCostUsd);
    }
    const completion = goal.completion
      ? `\nCompletion check: file ${JSON.stringify(goal.completion.path)} with SHA-256 ${goal.completion.sha256}.`
      : "";
    const run = await runs.create({
      workspaceId: goal.workspaceId, boxId: goal.id, cwd: goal.cwd, permission: "ask",
      primaryRoute: goal.primaryRoute?.name,
      prompt: `Goal: ${goal.objective}${completion}\nRound ${round}: ${instruction}`,
      goal: { id: goal.id, round, revision: goal.revision, ...(automatic ? { automatic: true as const } : {}),
        ...limits },
      ...(previous ? { transcript: previous.transcript, resumedFrom: previous.id } : {}),
    });
    if (automatic) {
      let dispatched = false;
      const finish = () => {
        if (dispatched) return;
        dispatched = true;
        unsubscribe();
        void projectMutation(async () => {
          const fresh = await goals.get(goal.id);
          if (fresh.status !== "active" || fresh.revision !== goal.revision || !runs.status().accepting) return;
          const ended = runs.get(run.id);
          const pause = (evidence: string) => goals.update(goal.id, goal.revision, "paused", evidence);
          try {
            if ((await projects.root(goal.workspaceId)) !== goal.cwd) return await pause("Project directory changed");
            if ((await goals.ancestors(fresh)).some(parent => parent.status !== "active")) return;
            if (ended.status !== "completed") {
              const problem = budgetProblem(await readGoalBudget(fresh));
              return await pause(problem ?? "Automatic round did not complete: " + ended.status);
            }
            if (await verifyGoalFile(fresh)) {
              if ((await goals.descendants(fresh)).some(child => child.status !== "complete")) return;
              return await goals.update(goal.id, goal.revision, "complete", `Verified SHA-256 for ${fresh.completion!.path}`);
            }
            if (round >= goal.maxRounds) return await pause("Goal round limit reached before completion");
            const problem = budgetProblem(await readGoalBudget(fresh));
            if (problem) return await pause(problem);
            const priorIds = runs.list(goal.workspaceId).filter(candidate =>
              candidate.goal?.id === goal.id && candidate.goal.round < round).map(candidate => candidate.id);
            if (!await goalFileProgress(storage, ended.cwd, ended.id, priorIds))
              return await pause("No confirmed file change to a new version in the previous round");
            return await launchGoalRound(fresh, round + 1,
              "Continue toward the objective from the saved context. Check the actual state before writing.", ended, true);
          } catch {
            return await pause("Automatic continuation could not verify evidence or submit the next round");
          }
        }).catch(() => {});
      };
      const unsubscribe = runs.subscribe(run.id, row => { if (row.event.type === "done") finish(); });
      if (!activeRun(runs.get(run.id).status)) finish();
    }
    return run;
  };
  const startedAt = new Date().toISOString();
  const shares = new Map<string, { expiresAt: number; record: ReturnType<typeof shareRecord> }>();
  const server = createLocalServer({
    ...options,
    discovery: {
      provider: "harness",
      mode: "agent",
      basePath: "/api/harness",
      capabilities: { approvals: true, files: true, runs: true },
      authentication: options.serviceToken ? "single-owner-token" : "local-trust",
      executionPolicy: options.executionPolicy,
    },
    extension: async (req, res, url) => {
      if (!url.pathname.startsWith("/api/harness/")) return false;
      try {
        const route = url.pathname.slice("/api/harness/".length),
          method = req.method;
        const workspaceId = url.searchParams.get("workspaceId") ?? "";
        if (route === "goals" && method === "GET") {
          reply(res, 200, await goals.list(workspaceId || undefined));
          return true;
        }
        if (route === "goals" && method === "POST") {
          const input = await body(req);
          if (typeof input.workspaceId !== "string") throw new Error("Goal workspace required");
          if (input.requireTerminalSandbox !== undefined && typeof input.requireTerminalSandbox !== "boolean")
            throw new Error("requireTerminalSandbox must be a boolean");
          enforceTerminalSandbox(input.requireTerminalSandbox === true);
          const selectedRoute = input.primaryRoute === undefined ? undefined : configuredGoalRoute(input.primaryRoute);
          const supportsCostBudget = selectedRoute ? selectedRoute.supportsCostBudget : options.supportsGoalCostBudget;
          if ((input.maxTokens !== undefined && !options.supportsGoalTokenBudget) ||
              (input.maxCostUsd !== undefined && !supportsCostBudget))
            throw new Error("Runtime cannot enforce the configured goal budget");
          const goal = await projectMutation(async () => {
            const cwd = await projects.root(input.workspaceId);
            let requireTerminalSandbox = input.requireTerminalSandbox === true;
            if (input.parentId !== undefined) {
              if (typeof input.parentId !== "string") throw new Error("Invalid parent goal ID");
              const parent = await goals.get(input.parentId);
              const ancestors = await goals.ancestors(parent);
              if (parent.workspaceId !== input.workspaceId || parent.cwd !== cwd || ancestors.length >= 4 ||
                  [parent, ...ancestors].some(item => item.status !== "active"))
                throw new Error("Parent goal must be active in the same project within the depth limit");
              if ((await goals.descendants(ancestors.at(-1) ?? parent)).length >= 100) throw new Error("Goal tree has too many descendants");
              requireTerminalSandbox ||= [parent, ...ancestors].some(item => item.requireTerminalSandbox);
            }
            enforceTerminalSandbox(requireTerminalSandbox);
            return goals.create(input.workspaceId, cwd, input.objective, input.maxRounds, input.completion,
              input.maxTokens, input.maxCostUsd, input.parentId, selectedRoute && {
                name: input.primaryRoute, model: selectedRoute.model, provider: selectedRoute.provider,
              }, requireTerminalSandbox);
          });
          reply(res, 201, goal);
          return true;
        }
        const goalRoute = /^goals\/([a-f\d-]{36})(?:\/(next|status|budget))?$/.exec(route);
        if (goalRoute && method === "GET" && !goalRoute[2]) {
          const goal = await goals.get(goalRoute[1]);
          const rounds = runs.list(goal.workspaceId).filter(run => run.goal?.id === goal.id);
          const children = (await goals.descendants(goal)).filter(child => child.parentId === goal.id);
          reply(res, 200, { ...goal, rounds, children, budget: await readGoalBudget(goal) });
          return true;
        }
        if (goalRoute?.[2] && method === "POST") {
          const input = await body(req);
          const result = await projectMutation(async () => {
            const goal = await goals.get(goalRoute[1]);
            if (goal.revision !== input.revision) throw new Error("Goal revision has changed");
            const rounds = runs.list(goal.workspaceId).filter(run => run.goal?.id === goal.id)
              .sort((a, b) => b.goal!.round - a.goal!.round);
            const previous = rounds[0];
            const activeTree = (await goalTreeRuns(goal)).filter(run => activeRun(run.status));
            if (goalRoute[2] === "budget") {
              if (activeTree.length) throw new Error("Stop current goal rounds before extending the budget");
              const providerRoute = currentGoalRoute(goal);
              const supportsCostBudget = providerRoute ? providerRoute.supportsCostBudget : options.supportsGoalCostBudget;
              if ((input.maxTokens !== undefined && !options.supportsGoalTokenBudget) ||
                  (input.maxCostUsd !== undefined && !supportsCostBudget))
                throw new Error("Runtime cannot enforce the configured goal budget");
              const updated = await goals.extendBudget(goal.id, input.revision, input.maxTokens, input.maxCostUsd);
              return { ...updated, budget: await readGoalBudget(updated) };
            }
            if (goalRoute[2] === "status") {
              if (activeTree.length && input.status !== "paused")
                throw new Error("Stop the current goal round before changing status");
              if (input.status === "active" && (goal.maxTokens !== undefined || goal.maxCostUsd !== undefined)) {
                const problem = budgetProblem(await readGoalBudget(goal));
                if (problem) throw new Error(problem);
              }
              if (input.status === "complete" && goal.completion &&
                  ((await projects.root(goal.workspaceId)) !== goal.cwd || !await verifyGoalFile(goal)))
                throw new Error("Goal completion file has not been verified");
              if (input.status === "complete" && (await goals.descendants(goal)).some(child => child.status !== "complete"))
                throw new Error("Complete all child goals first");
              const updated = await goals.update(goal.id, input.revision, input.status, input.evidence);
              if (updated.status === "paused") await Promise.all(activeTree.map(run => runs.cancel(run.id)));
              return updated;
            }
            if (goal.status !== "active" || (previous && activeRun(previous.status)))
              throw new Error("Goal is inactive or already running");
            const round = (previous?.goal?.round ?? 0) + 1;
            if (input.round !== round) throw new Error("Goal round has changed");
            if (round > goal.maxRounds) throw new Error("Goal round budget exhausted");
            if ((await projects.root(goal.workspaceId)) !== goal.cwd) throw new Error("Goal project directory changed");
            if (typeof input.instruction !== "string" || !input.instruction.trim() || input.instruction.length > 32000)
              throw new Error("Goal round requires an explicit instruction");
            if (input.automatic !== undefined && (input.automatic !== true || !goal.completion))
              throw new Error("Automatic continuation requires a completion file and SHA-256");
            const run = await launchGoalRound(goal, round, input.instruction.trim(),
              previous ? runs.get(previous.id) : undefined, input.automatic === true);
            return { id: run.id, round };
          });
          reply(res, goalRoute[2] === "next" ? 201 : 200, result);
          return true;
        }
        const share = /^shares\/([a-f0-9]{48})$/.exec(route);
        if (share && (method === "GET" || method === "DELETE")) {
          const entry = shares.get(share[1]);
          if (!entry || entry.expiresAt <= Date.now()) {
            shares.delete(share[1]);
            reply(res, 404, { error: "Share unavailable" });
          } else if (method === "DELETE") {
            shares.delete(share[1]);
            reply(res, 200, { revoked: true });
          } else {
            reply(res, 200, entry.record);
          }
          return true;
        }
        if (route === "models" && method === "GET") {
          reply(res, 200, {
            schemaVersion: 1,
            default: {
              model: options.model,
              provider: options.provider,
              supportsCostBudget: options.supportsGoalCostBudget === true,
              hasFallbackProvider: options.hasFallbackProvider === true,
            },
            primaryRoutes: Object.entries(options.primaryRoutes ?? {}).map(([name, configured]) => ({
              name,
              model: configured.model,
              provider: configured.provider,
              availableUnderServiceBudget: configured.priced,
              supportsCostBudget: configured.supportsCostBudget === true,
              hasFallbackProvider: configured.hasFallbackProvider === true,
              delegationRoles: configured.delegationRoles ?? [],
            })),
          });
          return true;
        }
        if (route === "status" && method === "GET") {
          reply(res, 200, {
            schemaVersion: 1,
            provider: options.provider,
            model: options.model,
            mode: options.executionPolicy?.mode ?? "execute",
            terminalBackend: options.executionPolicy?.terminalBackend ?? "host",
            authentication: options.serviceToken ? "single-owner-token" : "local-trust",
            executionPolicy: options.executionPolicy,
            startedAt,
            ...runs.status(),
            storageIssues: runs.getStorageIssues(),
            runStorageLimits: options.runStorageLimits,
            modelAdmission: options.modelAdmissionStatus?.(),
            capabilities: {
              approvals: true,
              files: true,
              runs: true,
              steering: options.supportsSteering === true,
              permissionUpdates: options.supportsPermissionUpdates === true,
              osSandbox: false,
            },
          });
          return true;
        }
        if (route === "stats" && method === "GET") {
          reply(res, 200, { schemaVersion: 1, ...runs.stats(workspaceId || undefined) });
          return true;
        }
        if (route === "sessions" && method === "GET") {
          reply(res, 200, runs.listSessions(
            workspaceId || undefined,
            url.searchParams.get("includeArchived") === "1",
          ));
          return true;
        }
        if (route === "sessions" && method === "POST") {
          const input = await body(req);
          if (typeof input.workspaceId !== "string" || !input.workspaceId.trim())
            throw new Error("缺少有效的工作区标识。");
          reply(res, 201, await runs.createSession({
            workspaceId: input.workspaceId,
            title: input.title,
          }));
          return true;
        }
        const messagesMatch = /^sessions\/([a-f\d-]{36})\/messages(?:\/([^/]+))?$/.exec(route);
        if (messagesMatch && method === "GET") {
          reply(res, 200, messagesMatch[2] ? runs.sessionMessage(messagesMatch[1], decodeURIComponent(messagesMatch[2])) :
            runs.sessionMessages(messagesMatch[1], Number(url.searchParams.get("limit") ?? 50), url.searchParams.get("after") ?? undefined));
          return true;
        }
        const observation = /^sessions\/([a-f\d-]{36})\/events$/.exec(route);
        if (observation && method === "GET") {
          const after = url.searchParams.get("after") ?? undefined;
          const limit = Number(url.searchParams.get("limit") ?? 200);
          const initial = runs.sessionEventBatch(observation[1], after, limit);
          if (url.searchParams.get("follow") !== "1") reply(res, 200, initial);
          else {
            res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
            streamEventRows(res, after, cursor => ({ events: runs.sessionEventBatch(observation[1], cursor, limit).data, terminal: false }),
              wake => runs.subscribeSession(observation[1], wake), row => row.cursor);
          }
          return true;
        }
        const sessionMatch = /^sessions\/([a-f\d-]{36})(?:\/(restore))?$/.exec(route);
        if (sessionMatch) {
          const id = sessionMatch[1];
          if (sessionMatch[2] === "restore" && method === "POST") {
            reply(res, 200, await runs.restoreSession(id));
            return true;
          }
          if (!sessionMatch[2] && method === "GET") {
            reply(res, 200, runs.getSession(id));
            return true;
          }
          if (!sessionMatch[2] && method === "PATCH") {
            const input = await body(req);
            reply(res, 200, await runs.updateSession(id, { title: input.title, pinned: input.pinned }));
            return true;
          }
          if (!sessionMatch[2] && method === "DELETE") {
            reply(res, 200, url.searchParams.get("purge") === "1"
              ? await runs.purgeSession(id)
              : await runs.archiveSession(id));
            return true;
          }
        }
        if (route === "runs" && method === "GET") {
          const sessionId = url.searchParams.get("sessionId");
          if (sessionId !== null && !/^[a-f\d-]{36}$/.test(sessionId))
            throw new Error("会话标识无效。");
          reply(res, 200, runs.list(workspaceId || undefined, sessionId || undefined));
          return true;
        }
        if (route === "runs/search" && method === "GET") {
          reply(res, 200, runs.search(url.searchParams.get("q") ?? "", workspaceId || undefined));
          return true;
        }
        if (route === "runs/tree" && method === "GET") {
          reply(res, 200, { schemaVersion: 1, nodes: runs.tree(workspaceId || undefined) });
          return true;
        }
        if (route === "runs/latest" && method === "GET") {
          reply(res, 200, runs.latest(workspaceId));
          return true;
        }
        if (route === "runs/import" && method === "POST") {
          const input = await body(req);
          const source = input?.run;
          if (!source || typeof source.workspaceId !== "string" ||
              (await projects.root(source.workspaceId)) !== source.cwd)
            throw new Error("导入记录的项目目录与当前绑定不一致。");
          const run = await runs.importRecord(input);
          reply(res, 201, { id: run.id });
          return true;
        }
        if (route === "runs" && method === "POST") {
          const input = await body(req);
          if (
            !["workspaceId", "boxId", "prompt"].every(
              (key) => typeof input[key] === "string" && input[key].trim(),
            ) ||
            !["ask", "workspace", "full"].includes(input.permission)
          )
            throw new Error("运行缺少有效会话、提问或权限。");
          if (input.requireTerminalSandbox !== undefined && typeof input.requireTerminalSandbox !== "boolean")
            throw new Error("requireTerminalSandbox must be a boolean");
          if (input.requireTerminalSandbox === true && options.executionPolicy?.terminalBackend !== "docker")
            throw new Error("This run requires the Docker terminal sandbox. Enable it before starting.");
          if (input.sessionId !== undefined &&
              (typeof input.sessionId !== "string" || !/^[a-f\d-]{36}$/.test(input.sessionId)))
            throw new Error("会话标识无效。");
          if (input.clientRequestId !== undefined && (typeof input.clientRequestId !== "string" ||
              !input.clientRequestId.trim() || input.clientRequestId.length > 200))
            throw new Error("clientRequestId must be a nonblank string of at most 200 characters");
          if (input.expectedHeadRunId !== undefined && (input.sessionId === undefined ||
              (input.expectedHeadRunId !== null && (typeof input.expectedHeadRunId !== "string" ||
                !/^[a-f\d-]{36}$/.test(input.expectedHeadRunId)))))
            throw new Error("expectedHeadRunId requires a sessionId and must be a run UUID or null");
          const run = await projectMutation(async () => {
            const cwd = await projects.root(input.workspaceId);
            if (input.expectedProjectPath !== undefined && input.expectedProjectPath !== cwd)
              throw new Error("工作区目录已变更。请重新打开面板并选择工作区。");
            return runs.create({
              workspaceId: input.workspaceId,
              boxId: input.boxId,
              prompt: input.prompt,
              permission: input.permission,
              sessionId: input.sessionId,
              clientRequestId: input.clientRequestId,
              expectedHeadRunId: input.expectedHeadRunId,
              mode: input.mode,
              outputSchema: input.outputSchema,
              reasoningEffort: input.reasoningEffort,
              primaryRoute: input.primaryRoute,
              model: input.model === undefined ? undefined : runs.resolveRequestedModel(input.model),
              cwd,
            });
          });
          reply(res, 201, { id: run.id });
          return true;
        }
        const jobMatch = /^runs\/([a-f\d-]{36})\/jobs(?:\/([a-f\d-]{36}))?$/.exec(route);
        const children = /^runs\/([a-f\d-]{36})\/children$/.exec(route);
        if (children && method === "GET") {
          reply(res, 200, runs.children(children[1]));
          return true;
        }
        const checkpointMatch = /^runs\/([a-f\d-]{36})\/checkpoints$/.exec(route);
        if (checkpointMatch && method === "GET") {
          const run = runs.get(checkpointMatch[1]);
          reply(res, 200, { schemaVersion: 1, ...await new FileCheckpoints(storage, run.id, run.cwd).list() });
          return true;
        }
        const receipt = /^runs\/([a-f\d-]{36})\/restores(?:\/([a-f\d-]{36}))?$/.exec(route);
        if (receipt && method === "GET") {
          const run = runs.get(receipt[1]);
          const checkpoints = new FileCheckpoints(storage, run.id, run.cwd);
          reply(res, 200, receipt[2] ? await checkpoints.receipt(receipt[2]) : await checkpoints.receiptIds());
          return true;
        }
        const restore = /^runs\/([a-f\d-]{36})\/checkpoints(?:\/([a-f\d-]{36}))?\/restore$/.exec(route);
        if (restore && method === "POST") {
          const run = runs.get(restore[1]);
          const input = await body(req);
          if (!["undo", "redo"].includes(input.direction) ||
              (input.confirm !== undefined && typeof input.confirm !== "string") ||
              (input.from !== undefined && (restore[2] || typeof input.from !== "string" || !/^[a-f\d-]{36}$/.test(input.from))))
            throw new Error("Invalid restore request");
          const result = await projectMutation(async () => {
            if (activeRun(run.status) || (await projects.root(run.workspaceId)) !== run.cwd)
              throw new Error("Restore requires a terminal run in its original project directory");
            if (input.confirm !== undefined &&
                (options.executionPolicy?.mode === "plan" || runs.list().some(item => item.cwd === run.cwd && activeRun(item.status))))
              throw new Error("Restore requires execution mode and an idle project");
            const checkpoints = new FileCheckpoints(storage, run.id, run.cwd);
            const priorRuns = input.from === undefined ? [] : runs.restoreLineage(run.id, input.from).slice(0, -1);
            return restore[2]
              ? checkpoints.restore(restore[2], input.direction, input.confirm, options.protectedPaths)
              : checkpoints.restoreRun(input.direction, input.confirm, options.protectedPaths, priorRuns);
          });
          reply(res, 200, { ...result, scope: { files: true, conversation: false, processes: false } });
          return true;
        }
        if (jobMatch && method === "GET") {
          const run = runs.get(jobMatch[1]);
          reply(res, 200, { schemaVersion: 1, runActive: activeRun(run.status), record: await TerminalJobs.inspect(resolve(storage, "jobs", run.id), jobMatch[2]) });
          return true;
        }
        const outputMatch = /^runs\/([a-f\d-]{36})\/outputs\/([a-f\d]{64})$/.exec(route);
        if (outputMatch && method === "GET") {
          const run = runs.get(outputMatch[1]);
          const controller = new AbortController();
          const cancel = () => controller.abort();
          res.once("close", cancel);
          try {
          const page = await new OutputStore(storage, run.cwd).tool().execute({
            id: outputMatch[2], offset: Number(url.searchParams.get("offset") ?? 0),
            limit: Number(url.searchParams.get("limit") ?? 3000),
          }, controller.signal);
          if (!res.destroyed) reply(res, 200, JSON.parse(page));
          } finally { res.removeListener("close", cancel); }
          return true;
        }
        const match =
          /^runs\/([a-f\d-]{36})(?:\/(events|cancel|respond|retry|resume|steer|fork|usage|title|plan|compact|share))?$/.exec(
            route,
          );
        if (match) {
          const id = match[1];
          if (match[2] === "share" && method === "POST") {
            const run = runs.get(id);
            if (activeRun(run.status)) throw new Error("Share requires a terminal run");
            const now = Date.now();
            for (const [token, entry] of shares) if (entry.expiresAt <= now) shares.delete(token);
            if (shares.size >= 100) throw new Error("Too many active share links");
            const token = randomBytes(24).toString("hex");
            const expiresAt = now + 60 * 60 * 1000;
            shares.set(token, { expiresAt, record: shareRecord(run) });
            reply(res, 201, { token, path: "/api/harness/shares/" + token, expiresAt });
            return true;
          }
          if (match[2] === "plan" && method === "GET") {
            reply(res, 200, { schemaVersion: 1, plan: projectPlan(runs.get(id).transcript) });
            return true;
          }
          if (match[2] === "title" && method === "POST") {
            const input = await body(req);
            const run = await runs.rename(id, input.title);
            reply(res, 200, { id, title: run.title });
            return true;
          }
          if (match[2] === "usage" && method === "GET") {
            const run = runs.get(id);
            reply(res, 200, { schemaVersion: 1, id, ...summarizeUsage(run), cost: summarizeCost(run) });
            return true;
          }
          if (match[2] === "fork" && method === "POST") {
            const previous = runs.get(id), input = await body(req);
            const requestId = clientRequestId(input.clientRequestId);
            const next = await projectMutation(async () => {
            if ((await projects.root(previous.workspaceId)) !== previous.cwd)
              throw new Error("项目目录已改变，请先恢复原目录再分叉。");
            return runs.fork(id, input.messageId ?? input.messageIndex, input.prompt, input.title, requestId);
            });
            reply(res, 201, { id: next.id });
            return true;
          }
          if (match[2] === "steer" && method === "POST") {
            const input = await body(req);
            reply(res, 200, await runs.steer(id, input.prompt));
            return true;
          }
          if (match[2] === "steer" && method === "GET") {
            reply(res, 200, runs.get(id).steering ?? []);
            return true;
          }
          if (match[2] === "steer" && method === "DELETE") {
            const input = await body(req);
            if (typeof input.instructionId !== "string") throw new Error("Instruction ID required");
            reply(res, 200, await projectMutation(() => runs.withdrawSteering(id, input.instructionId)));
            return true;
          }
          if (match[2] === "resume" && (method === "GET" || method === "POST")) {
            const previous = runs.get(id);
            const workspaceBlocker = async () => {
              const root = await projects.root(previous.workspaceId).catch(() => null);
              return root === previous.cwd ? null : "项目目录不可用或已改变，请先恢复原目录再续接。";
            };
            if (method === "GET") {
              reply(res, 200, runs.previewResume(id, await workspaceBlocker()));
              return true;
            }
            const input = await body(req);
            const next = await projectMutation(async () => {
              const blocker = await workspaceBlocker();
              if (blocker) throw new Error(blocker);
              return runs.resume(id, input.prompt, input.mode, input.model, clientRequestId(input.clientRequestId));
            });
            reply(res, 201, { id: next.id });
            return true;
          }
          if (match[2] === "compact" && method === "POST") {
            const previous = runs.get(id);
            const input = await body(req, true);
            const requestId = clientRequestId(input.clientRequestId);
            const next = await projectMutation(async () => {
              if ((await projects.root(previous.workspaceId)) !== previous.cwd)
                throw new Error("项目目录已改变，请先恢复原目录再压缩。");
              return runs.compact(id, requestId);
            });
            reply(res, 201, { id: next.id });
            return true;
          }
          if (!match[2] && method === "GET") {
            reply(res, 200, runs.get(id));
            return true;
          }
          if (!match[2] && method === "PATCH") {
            const input = await body(req);
            reply(res, 200, await runs.updatePermission(id, input.permission));
            return true;
          }
          if (match[2] === "cancel" && method === "POST") {
            await runs.cancel(id);
            reply(res, 200, {});
            return true;
          }
          if (match[2] === "retry" && method === "POST") {
            const previous = runs.get(id);
            const input = await body(req, true);
            const requestId = clientRequestId(input.clientRequestId);
            if (activeRun(previous.status)) throw new Error("请先结束原运行。");
            const next = await projectMutation(async () => {
            if ((await projects.root(previous.workspaceId)) !== previous.cwd)
              throw new Error("项目目录已改变，请先恢复原目录再重试。");
            return runs.retry(id, requestId);
            });
            reply(res, 201, { id: next.id });
            return true;
          }
          if (match[2] === "respond" && method === "POST") {
            const input = await body(req);
            if (typeof input.requestId !== "string")
              throw new Error("缺少请求标识。");
            await runs.respond(id, input.requestId, input.response);
            reply(res, 200, {});
            return true;
          }
          if (match[2] === "events" && method === "GET") {
            const after = Number(url.searchParams.get("after") ?? 0);
            if (!Number.isSafeInteger(after) || after < 0)
              throw new Error("事件序号无效。");
            runs.eventBatch(id, after);
            res.writeHead(200, {
              "content-type": "application/x-ndjson; charset=utf-8",
              "cache-control": "no-store",
            });
            streamRunEvents(res, after, cursor => runs.eventBatch(id, cursor),
              wake => runs.subscribe(id, wake));
            return true;
          }
        }
        if (route === "workbenches" && method === "GET") {
          reply(res, 200, await workbenches.list());
          return true;
        }
        if (route === "workbenches" && method === "POST") {
          reply(res, 201, await workbenches.create(await body(req), id => projects.hasBinding(id)));
          return true;
        }
        if (route === "projects" && method === "GET") {
          reply(res, 200, projects.bindings());
          return true;
        }
        if (route === "projects" && method === "POST") {
          const input = await body(req);
          const id = typeof input.id === "string" ? input.id.trim() : "";
          if (!id || id.length > 256) throw new Error("缺少有效的工作区标识。");
          if (typeof input.path !== "string") throw new Error("缺少项目目录。");
          const path = await projectMutation(() => {
            if (projects.hasBinding(id)) throw new Error("该工作区 ID 已绑定，请选择现有工作区或输入其他 ID。");
            if (runs.list(id).some((run) => activeRun(run.status)))
              throw new Error("请先停止当前工作区的运行，再绑定目录。");
            return projects.bind(id, input.path);
          });
          reply(res, 201, { id, path });
          return true;
        }
        if (["project", "tree", "file", "search", "changes"].includes(route)) {
          if (!workspaceId || workspaceId.length > 256)
            throw new Error("缺少工作区标识。");
          if (route === "project" && method === "GET") {
            reply(res, 200, { path: await projects.root(workspaceId) });
            return true;
          }
          if (route === "project" && method === "PUT") {
            const input = await body(req);
            if (typeof input.path !== "string")
              throw new Error("缺少项目目录。");
            const path = await projectMutation(async () => {
              if (runs.list(workspaceId).some((r) => activeRun(r.status)))
                throw new Error("请先停止当前工作区的运行，再切换目录。");
              return projects.bind(workspaceId, input.path);
            });
            reply(res, 200, { path });
            return true;
          }
          if (method === "GET") {
            const path = url.searchParams.get("path") ?? "";
            const value =
              route === "tree"
                ? await projects.tree(workspaceId, path)
                : route === "file"
                  ? await projects.fileText(workspaceId, path)
                  : route === "search"
                    ? await projects.search(
                        workspaceId,
                        url.searchParams.get("q") ?? "",
                      )
                    : await projects.changes(
                        workspaceId,
                        url.searchParams.has("path") ? path : undefined,
                      );
            reply(res, 200, value);
            return true;
          }
        }
        reply(res, 404, { error: "接口不存在。" });
      } catch (error) {
        if (!res.headersSent)
          reply(res, 400, {
            error: error instanceof Error ? error.message : "Harness请求失败。",
          });
        else res.end();
      }
      return true;
    },
  });
  return { server, runs };
}
