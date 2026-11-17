import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { atomicFileWrite } from "./atomic-file";
import { withFileLock } from "./kernel/file-locks";
import { FileCheckpoints } from "./kernel/file-checkpoints";
import type { HarnessRun } from "../src/domain/harness";
import { validTokenUsage } from "../src/domain/run-usage";
import { summarizeCost } from "../src/domain/run-cost";

const idPattern = /^[a-f\d-]{36}$/;
type GoalRoute = { name: string; model: string; provider: string };
const validRoute = (route: GoalRoute) => !!route && /^[a-z][a-z0-9_-]{0,63}$/.test(route.name) &&
  typeof route.name === "string" && typeof route.model === "string" && !!route.model &&
  typeof route.provider === "string" && !!route.provider;
type GoalStatus = "active" | "paused" | "complete" | "blocked";
export type HarnessGoal = {
  schemaVersion: 1;
  id: string;
  parentId?: string;
  primaryRoute?: GoalRoute;
  requireTerminalSandbox?: true;
  workspaceId: string;
  cwd: string;
  objective: string;
  maxRounds: number;
  maxTokens?: number;
  maxCostUsd?: number;
  completion?: { path: string; sha256: string };
  revision: number;
  status: GoalStatus;
  evidence?: string;
  createdAt: number;
  updatedAt: number;
};

export class HarnessGoals {
  constructor(private readonly directory: string) {}

  async create(workspaceId: string, cwd: string, objective: unknown, maxRounds: unknown, completion?: unknown,
    maxTokens?: unknown, maxCostUsd?: unknown, parentId?: string, primaryRoute?: GoalRoute, requireTerminalSandbox = false) {
    if (!workspaceId.trim() || workspaceId.length > 256 || typeof objective !== "string" ||
        !objective.trim() || objective.length > 32000)
      throw new Error("Goal requires a workspace and a 1–32000 character objective");
    const rounds = maxRounds === undefined ? 10 : maxRounds;
    if (typeof rounds !== "number" || !Number.isSafeInteger(rounds) || rounds < 1 || rounds > 100)
      throw new Error("Goal round limit must be between 1 and 100");
    if (completion !== undefined && !validCompletion(completion)) throw new Error("Invalid goal completion file or SHA-256");
    if (maxTokens !== undefined && !validMaxTokens(maxTokens)) throw new Error("Invalid goal token budget");
    if (maxCostUsd !== undefined && !validMaxCost(maxCostUsd)) throw new Error("Invalid goal cost budget");
    if (parentId !== undefined && !idPattern.test(parentId)) throw new Error("Invalid parent goal ID");
    if (primaryRoute !== undefined && !validRoute(primaryRoute)) throw new Error("Invalid goal primary route");
    const now = Date.now();
    const goal: HarnessGoal = {
      schemaVersion: 1, id: randomUUID(), workspaceId, cwd, objective: objective.trim(),
      maxRounds: rounds, revision: 1, status: "active", createdAt: now, updatedAt: now,
      ...(validCompletion(completion) ? { completion } : {}),
      ...(validMaxTokens(maxTokens) ? { maxTokens } : {}),
      ...(validMaxCost(maxCostUsd) ? { maxCostUsd } : {}),
      ...(parentId ? { parentId } : {}),
      ...(primaryRoute ? { primaryRoute } : {}),
      ...(requireTerminalSandbox ? { requireTerminalSandbox: true as const } : {}),
    };
    await mkdir(this.directory, { recursive: true });
    await atomicFileWrite(this.file(goal.id), JSON.stringify(goal), { createOnly: true });
    return goal;
  }

  async get(id: string): Promise<HarnessGoal> {
    return withFileLock(this.file(id), () => this.read(id));
  }

  private async read(id: string): Promise<HarnessGoal> {
    const record = JSON.parse(await readFile(this.file(id), "utf8"));
    if (record?.schemaVersion !== 1 || record.id !== id || typeof record.objective !== "string" ||
        (record.parentId !== undefined && (typeof record.parentId !== "string" || !idPattern.test(record.parentId) || record.parentId === id)) ||
        typeof record.workspaceId !== "string" || typeof record.cwd !== "string" ||
        !Number.isSafeInteger(record.maxRounds) || record.maxRounds < 1 || record.maxRounds > 100 ||
        !Number.isSafeInteger(record.revision) || record.revision < 1 ||
        (record.primaryRoute !== undefined && !validRoute(record.primaryRoute)) ||
        (record.requireTerminalSandbox !== undefined && record.requireTerminalSandbox !== true) ||
        (record.completion !== undefined && !validCompletion(record.completion)) ||
        (record.maxTokens !== undefined && !validMaxTokens(record.maxTokens)) ||
        (record.maxCostUsd !== undefined && !validMaxCost(record.maxCostUsd)) ||
        !["active", "paused", "complete", "blocked"].includes(record.status))
      throw new Error("Invalid goal record");
    return record;
  }

  async list(workspaceId?: string) {
    const names = await readdir(this.directory).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    const ids = names.filter(name => name.endsWith(".json") && idPattern.test(name.slice(0, -5)));
    const goals: HarnessGoal[] = [];
    for (const name of ids) {
      const goal = await this.get(name.slice(0, -5));
      if (!workspaceId || goal.workspaceId === workspaceId) goals.push(goal);
    }
    return goals.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async ancestors(goal: HarnessGoal) {
    const parents: HarnessGoal[] = [];
    const seen = new Set([goal.id]);
    let id = goal.parentId;
    while (id) {
      if (seen.has(id) || parents.length >= 4) throw new Error("Invalid goal hierarchy");
      seen.add(id);
      const parent = await this.get(id);
      if (parent.workspaceId !== goal.workspaceId || parent.cwd !== goal.cwd) throw new Error("Goal parent project differs");
      parents.push(parent);
      id = parent.parentId;
    }
    return parents;
  }

  async descendants(goal: HarnessGoal) {
    const candidates = await this.list(goal.workspaceId);
    const descendants: HarnessGoal[] = [];
    const parents = new Set([goal.id]);
    for (let depth = 0; depth < 4; depth++) {
      const next = candidates.filter(candidate => candidate.parentId && parents.has(candidate.parentId));
      if (!next.length) break;
      descendants.push(...next);
      parents.clear();
      for (const child of next) parents.add(child.id);
    }
    return descendants;
  }

  async update(id: string, revision: unknown, status: unknown, evidence: unknown) {
    return withFileLock(this.file(id), async () => {
      const goal = await this.read(id);
      if (goal.revision !== revision) throw new Error("Goal revision has changed");
      const allowed: Record<GoalStatus, GoalStatus[]> = {
        active: ["paused", "complete", "blocked"], paused: ["active", "complete"],
        blocked: ["active", "complete"], complete: [],
      };
      if (!allowed[goal.status].includes(status as GoalStatus))
        throw new Error("Invalid goal status transition");
      if ((status === "complete" || status === "blocked") &&
          (typeof evidence !== "string" || !evidence.trim() || evidence.length > 32000))
        throw new Error("Completion or blocking requires evidence");
      const next: HarnessGoal = {
        ...goal, revision: goal.revision + 1, status: status as GoalStatus, updatedAt: Date.now(),
        evidence: typeof evidence === "string" && evidence.trim() && evidence.length <= 32000 ? evidence.trim() : undefined,
      };
      await atomicFileWrite(this.file(id), JSON.stringify(next));
      return next;
    });
  }

  async extendBudget(id: string, revision: unknown, maxTokens: unknown, maxCostUsd: unknown) {
    return withFileLock(this.file(id), async () => {
      const goal = await this.read(id);
      if (goal.revision !== revision) throw new Error("Goal revision has changed");
      if (goal.status !== "paused") throw new Error("Pause the goal before extending its budget");
      if (maxTokens === undefined && maxCostUsd === undefined) throw new Error("Specify a new budget limit");
      if (maxTokens !== undefined && (!validMaxTokens(maxTokens) || goal.maxTokens === undefined || maxTokens <= goal.maxTokens))
        throw new Error("New token limit must exceed the existing token budget");
      if (maxCostUsd !== undefined && (!validMaxCost(maxCostUsd) || goal.maxCostUsd === undefined || maxCostUsd <= goal.maxCostUsd))
        throw new Error("New cost limit must exceed the existing cost budget");
      const next: HarnessGoal = {
        ...goal, revision: goal.revision + 1, updatedAt: Date.now(),
        ...(validMaxTokens(maxTokens) ? { maxTokens } : {}),
        ...(validMaxCost(maxCostUsd) ? { maxCostUsd } : {}),
      };
      await atomicFileWrite(this.file(id), JSON.stringify(next));
      return next;
    });
  }

  private file(id: string) {
    if (!idPattern.test(id)) throw new Error("Invalid goal ID");
    return resolve(this.directory, id + ".json");
  }
}

const validMaxTokens = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 1_000_000_000;
const validMaxCost = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 1_000_000;

export function goalBudget(goal: Pick<HarnessGoal, "maxTokens" | "maxCostUsd">, rounds: HarnessRun[]) {
  let tokens = 0, usd = 0, tokensKnown = true, costKnown = true;
  for (const run of rounds) {
    let reported = 0;
    const budgetStop = run.status === "failed" && run.events.some(({ event }) =>
      event.type === "error" && [
        "Run token budget reached; no further tools or model calls will execute",
        "Run token budget reached during compaction",
        "Run cost budget reached",
      ].includes(event.message));
    if (run.status !== "completed" && !budgetStop) { tokensKnown = false; costKnown = false; }
    for (const { event } of run.events) {
      if (event.type !== "activity" || event.status !== "done") continue;
      if (["Estimated model token usage", "Estimated compaction token usage"].includes(event.label))
        tokensKnown = false;
      if (!["Model token usage", "Compaction token usage"].includes(event.label)) continue;
      try {
        const usage: unknown = JSON.parse(event.detail);
        if (validTokenUsage(usage)) { tokens += usage.totalTokens; reported++; }
        else tokensKnown = false;
      } catch { tokensKnown = false; }
    }
    const cost = summarizeCost(run);
    if (cost) usd += cost.usd;
    if (!reported || (cost?.pricedCalls ?? 0) !== reported || cost?.unpricedCalls) costKnown = false;
    if (!reported) tokensKnown = false;
  }
  return {
    tokens, usd, tokensKnown, costKnown: costKnown && tokensKnown,
    remainingTokens: goal.maxTokens === undefined ? undefined : tokens >= goal.maxTokens ? 0 : tokensKnown ? goal.maxTokens - tokens : null,
    remainingCostUsd: goal.maxCostUsd === undefined ? undefined : usd >= goal.maxCostUsd ? 0 : costKnown && tokensKnown ? goal.maxCostUsd - usd : null,
  };
}

function validCompletion(value: unknown): value is NonNullable<HarnessGoal["completion"]> {
  if (!value || typeof value !== "object" || !("path" in value) || !("sha256" in value)) return false;
  return typeof value.path === "string" && value.path.length > 0 && value.path.length <= 1024 && !isAbsolute(value.path) &&
    typeof value.sha256 === "string" && /^[a-f0-9]{64}$/.test(value.sha256);
}

export async function verifyGoalFile(goal: HarnessGoal) {
  return goal.completion ? verifyProjectImage(goal.cwd, goal.completion.path, goal.completion.sha256) : false;
}

async function verifyProjectImage(cwd: string, path: string, sha256: string) {
  const root = await realpath(cwd);
  try {
    const target = await realpath(resolve(root, path));
    const rel = relative(root, target);
    if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) return false;
    const file = await open(target, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NONBLOCK));
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 1024 * 1024) return false;
      const data = Buffer.alloc(stat.size + 1);
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      return offset === stat.size && createHash("sha256").update(data.subarray(0, offset)).digest("hex") === sha256;
    } finally { await file.close(); }
  } catch (error: any) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

/** Require a durable net change whose final image is both new to the goal and still on disk. */
export async function goalFileProgress(storage: string, cwd: string, runId: string, priorIds: string[]) {
  const key = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  const { entries, truncated } = await new FileCheckpoints(storage, runId, cwd).list();
  if (truncated || entries.some(entry => entry.status !== "applied")) return false;
  const effects = new Map<string, { path: string; before: string | null; after: string }>();
  for (const entry of entries) {
    const previous = effects.get(key(entry.path));
    if (previous && previous.after !== entry.before) return false;
    effects.set(key(entry.path), { path: entry.path, before: previous ? previous.before : entry.before, after: entry.after });
  }
  const novel = new Map([...effects].filter(([, effect]) => effect.before !== effect.after));
  if (!novel.size) return false;
  let inspected = entries.length;
  for (const id of priorIds) {
    const older = await new FileCheckpoints(storage, id, cwd).list();
    inspected += older.entries.length;
    if (older.truncated || inspected > 500) return false;
    for (const entry of older.entries) {
      const path = key(entry.path);
      const candidate = novel.get(path);
      if (candidate && (entry.before === candidate.after || entry.after === candidate.after))
        novel.delete(path);
    }
    if (!novel.size) return false;
  }
  for (const effect of novel.values())
    if (await verifyProjectImage(cwd, effect.path, effect.after)) return true;
  return false;
}
