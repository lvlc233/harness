import { mkdir, readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  AgentRuntime,
  RuntimeOptions,
  RuntimeFactory,
  DelegationBudget,
} from "./runtime-contract";
import {
  activeRun,
  isReasoningEffort,
  type HarnessRun,
  type RunEvent,
} from "../src/domain/harness";
import type { HostEvent, RequestCard } from "../src/domain/protocol";
import { PublicRuntimeError } from "./runtime-contract";
import { validRunRecord } from "./run-record";
import { atomicFileWrite } from "./atomic-file";
import { runMetadata } from "./run-metadata";
import { auditTranscript } from "../src/domain/run-audit";
import { runStats } from "../src/domain/run-stats";
import { goalBudget } from "./harness-goals";
import { withFileLock } from "./kernel/file-locks";
import { validateOutputSchema } from "./kernel/tool-schema";

function recoveryTarget(toolName: string, input: string): string | undefined {
  if (toolName !== "write" && toolName !== "edit") return;
  try {
    const path: unknown = JSON.parse(input)?.path;
    if (typeof path !== "string" || path.length > 240) return;
    const parts = path.split(/[\\/]/);
    if (parts.every(part => /^[\p{L}\p{N}_. -]+$/u.test(part) && part !== "." && part !== ".." && part.trim() === part))
      return parts.join("/");
  } catch {
    // Incomplete tool arguments may have been recorded before interruption.
  }
}

type Runtime = AgentRuntime;
export class HarnessRuns {
  private runs = new Map<string, HarnessRun>();
  private live = new Map<
    string,
    { runtime: Runtime; controller: AbortController }
  >();
  private tasks = new Map<string, Promise<void>>();
  private admitting = new Set<string>();
  private listeners = new Map<string, Set<(row: RunEvent) => void>>();
  private saving: Promise<void> = Promise.resolve();
  private closing = false;
  private storageFailed = false;
  private cancelling = new Set<string>();
  private cancellations = new Map<string, Promise<void>>();
  constructor(
    private directory: string,
    private options: RuntimeOptions,
    private factory: RuntimeFactory = () => {
      throw new Error("No execution runtime configured");
    },
  ) {
    for (const value of [
      options.maxConcurrentRuns ?? 3,
      options.maxQueuedRuns ?? 100,
      options.runTimeoutMs ?? 1800000,
    ])
      if (!Number.isSafeInteger(value) || value < 1)
        throw new Error("Invalid run scheduler limits");
  }
  async initialize() {
    await mkdir(this.directory, { recursive: true });
    for (const name of await readdir(this.directory)) {
      if (!/^[a-f\d-]{36}\.json$/.test(name)) continue;
      const value: unknown = JSON.parse(
        await readFile(resolve(this.directory, name), "utf8"),
      );
      if (!validRunRecord(value) || value.id + ".json" !== name)
        throw new Error("运行记录损坏，请保留记录并检查备份。");
      value.schemaVersion = 1;
      if (["queued", "running", "waiting"].includes(value.status)) {
        value.status = "interrupted";
        const pending = new Map<string, RequestCard>();
        for (const row of value.events)
          if (row.event.type === "request")
            pending.set(row.event.request.id, row.event.request);
        for (const request of pending.values())
          if (request.status === "pending")
            value.events.push({
              seq: value.events.length + 1,
              time: Date.now(),
              event: {
                type: "request",
                request: { ...request, status: "expired" },
              },
            });
        value.events.push({
          seq: value.events.length + 1,
          time: Date.now(),
          event: {
            type: "error",
            message: "服务已重启，本轮执行中断；请查看已完成操作，再明确重试。",
          },
        });
        value.events.push({
          seq: value.events.length + 1,
          time: Date.now(),
          event: { type: "done" },
        });
      }
      this.runs.set(value.id, value);
      await this.persist(value);
    }
    this.drain();
  }
  list(workspaceId?: string) {
    return [...this.runs.values()]
      .filter((r) => !workspaceId || r.workspaceId === workspaceId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(({ prompt, transcript: _transcript, events, ...run }) => ({
        ...run,
        prompt: prompt.slice(0, 200),
        eventCount: events.length,
        pending: this.requests(run.id),
      }));
  }
  stats(workspaceId?: string) {
    return runStats([...this.runs.values()].filter(run => !workspaceId || run.workspaceId === workspaceId));
  }
  restoreLineage(endId: string, startId: string) {
    const end = this.get(endId);
    const ids: string[] = [];
    const seen = new Set<string>();
    let id: string | undefined = endId;
    while (id && ids.length < 100 && !seen.has(id)) {
      const run = this.get(id);
      if (run.workspaceId !== end.workspaceId || run.boxId !== end.boxId || run.cwd !== end.cwd ||
          run.importedFrom || activeRun(run.status))
        throw new Error("Restore range must stay within one terminal session lineage");
      seen.add(id);
      ids.push(id);
      if (id === startId) return ids.reverse();
      id = run.resumedFrom;
    }
    throw new Error("Start run is not within 100 ancestors of the selected run");
  }
  status() {
    const counts = {
      queued: 0,
      running: 0,
      waiting: 0,
      completed: 0,
      failed: 0,
      stopped: 0,
      interrupted: 0,
    };
    for (const run of this.runs.values()) counts[run.status]++;
    return {
      accepting: !this.closing && !this.storageFailed,
      closing: this.closing,
      storageHealthy: !this.storageFailed,
      counts,
      activeProcesses: this.live.size,
    };
  }
  tree(workspaceId?: string) {
    return [...this.runs.values()].filter(run => !workspaceId || run.workspaceId === workspaceId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(run => ({ id: run.id, title: run.title, status: run.status, workspaceId: run.workspaceId,
        parentId: run.resumedFrom ?? null, parentAvailable: !!run.resumedFrom && this.runs.has(run.resumedFrom),
        forkMessageIndex: run.forkMessageIndex ?? null }));
  }
  search(query: string, workspaceId?: string) {
    if (typeof query !== "string" || !query.trim() || query.length > 1000)
      throw new Error("Search requires 1–1000 characters");
    const needle = query.toLocaleLowerCase();
    const matches: { id: string; messageIndex: number | null; excerpt: string }[] = [];
    for (const run of [...this.runs.values()].sort((a, b) => b.createdAt - a.createdAt)) {
      if (workspaceId && run.workspaceId !== workspaceId) continue;
      const entries = [{ text: run.title ?? "", index: null as number | null }, { text: run.prompt, index: null as number | null },
        ...(run.transcript ?? []).map((message, index) => ({ text: [message.content ?? "", message.tool_call_id ?? "",
          ...(message.tool_calls ?? []).flatMap(call => [call.function.name, call.function.arguments])].join("\n"), index }))];
      for (const entry of entries) {
        const offset = entry.text.toLocaleLowerCase().indexOf(needle);
        if (offset < 0) continue;
        matches.push({ id: run.id, messageIndex: entry.index,
          excerpt: entry.text.slice(Math.max(0, offset - 80), offset + needle.length + 120) });
        break;
      }
      if (matches.length === 100) break;
    }
    return matches;
  }
  latest(workspaceId: string) {
    if (!workspaceId.trim()) throw new Error("Workspace required");
    const run = [...this.runs.values()]
      .filter(run => run.workspaceId === workspaceId && !activeRun(run.status) && run.transcript?.length)
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)[0];
    if (!run) throw new Error("No resumable run in this workspace");
    return { id: run.id };
  }
  get(id: string) {
    const run = this.runs.get(id);
    if (!run) throw new Error("运行不存在。");
    return structuredClone(run);
  }
  async importRecord(input: unknown) {
    if (this.closing || this.storageFailed) throw new Error("Storage unavailable");
    if (!input || typeof input !== "object" ||
        (input as { schemaVersion?: unknown }).schemaVersion !== 1)
      throw new Error("Unsupported archive schema version");
    const source = (input as { run?: unknown }).run;
    if (!validRunRecord(source) || activeRun(source.status))
      throw new Error("Archive must contain a valid terminal run");
    const run = structuredClone(source);
    run.schemaVersion = 1;
    run.resumedFrom = source.id;
    run.importedFrom = source.id;
    delete run.goal;
    delete run.delegatedFrom;
    delete run.delegationRole;
    delete run.delegationBudget;
    delete run.forkMessageIndex;
    run.id = randomUUID();
    const requests = new Map<string, RequestCard>();
    for (const row of run.events)
      if (row.event.type === "request") requests.set(row.event.request.id, row.event.request);
    for (const request of requests.values())
      if (request.status === "pending") run.events.push({
        seq: run.events.length + 1, time: Date.now(),
        event: { type: "request", request: { ...request, status: "expired" } },
      });
    if (run.events.at(-1)?.event.type !== "done")
      run.events.push({ seq: run.events.length + 1, time: Date.now(), event: { type: "done" } });
    await this.persist(run);
    this.runs.set(run.id, run);
    return this.get(run.id);
  }
  async rename(id: string, title: string) {
    if (this.closing || this.storageFailed) throw new Error("Storage unavailable");
    if (typeof title !== "string" || !title.trim() || title.length > 200)
      throw new Error("Title requires 1–200 characters");
    const run = this.runs.get(id);
    if (!run) throw new Error("Run not found");
    run.title = title.trim();
    await this.persist(run);
    return this.get(id);
  }
  requests(id: string) {
    const requests = new Map<string, RequestCard>();
    for (const row of this.runs.get(id)?.events ?? [])
      if (row.event.type === "request")
        requests.set(row.event.request.id, row.event.request);
    return [...requests.values()].filter(
      (request) => request.status === "pending",
    );
  }
  async create(
    input: Pick<
      HarnessRun,
      "workspaceId" | "boxId" | "prompt" | "cwd" | "permission"
    > &
      Pick<HarnessRun, "transcript" | "resumedFrom" | "forkMessageIndex" | "mode" | "compactOnly" | "goal" | "delegatedFrom" | "delegationRole" | "delegationBudget" | "outputSchema" | "reasoningEffort"> &
      { model?: string; primaryRoute?: string },
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const source = input.resumedFrom ? this.runs.get(input.resumedFrom) : undefined;
    const routeName = (source ? this.continuationRoute(source) : undefined) ?? input.primaryRoute;
    const routes = this.options.primaryRoutes;
    const route = typeof routeName === "string" && routes && Object.hasOwn(routes, routeName) ? routes[routeName] : undefined;
    if (routeName !== undefined) {
      if (!route) throw new Error("Unknown primary provider route");
      if (input.model !== undefined || input.delegatedFrom)
        throw new Error("Named primary routes use their configured model and cannot be used for delegated runs");
      if (!route.priced) throw new Error("Cost budget requires a price for the primary route");
    }
    let selectedModel: string | undefined;
    if (input.delegationRole !== undefined) {
      const roles = this.options.delegationRoles;
      if (!input.delegatedFrom || !roles || !Object.hasOwn(roles, input.delegationRole))
        throw new Error("Unknown read-only agent role");
      selectedModel = roles[input.delegationRole].model;
    } else if (input.model !== undefined) {
      if (!this.options.selectModel) throw new Error("Runtime does not support model selection");
      selectedModel = this.options.selectModel(input.model, false);
    }
    if (input.outputSchema !== undefined) {
      if (!this.options.supportsOutputSchema) throw new Error("Runtime does not support per-run output schemas");
      validateOutputSchema(input.outputSchema);
    }
    if (input.reasoningEffort !== undefined) {
      if (!isReasoningEffort(input.reasoningEffort)) throw new Error("Invalid reasoning effort");
      if (!(route ? route.provider !== "anthropic-messages" : this.options.supportsReasoningEffort))
        throw new Error("Runtime does not support per-run reasoning effort on the selected route");
    }
    if (input.mode !== undefined && !["plan", "execute"].includes(input.mode)) throw new Error("Invalid run mode");
    if (input.mode === "execute" && this.options.executionPolicy?.mode === "plan") throw new Error("Service plan mode forbids execution mode");
    const mode = input.mode ?? this.options.executionPolicy?.mode ?? "execute";
    const roleProviders = this.options.delegationRoleProviders;
    const roleProvider = input.delegationRole && roleProviders && Object.hasOwn(roleProviders, input.delegationRole)
      ? roleProviders[input.delegationRole] : undefined;
    const provider = route?.provider ?? ((input.delegatedFrom && (roleProvider ?? this.options.delegationProvider)) || this.options.provider);
    const metadata = await runMetadata(input.cwd, provider);
    signal?.throwIfAborted();
    metadata.executionPolicy = { ...structuredClone(this.options.executionPolicy ?? { osSandbox: false as const, toolPolicy: {} }), mode, toolPolicy: this.effectiveToolPolicy(routeName) };
    if (this.closing || this.storageFailed)
      throw new Error("服务正在关闭或运行记录无法保存，暂不启动新任务。");
    if (
      [...this.runs.values()].filter((run) => run.status === "queued").length >=
      (this.options.maxQueuedRuns ?? 100)
    )
      throw new Error("运行队列已满，请等待或取消排队任务。");
    if (
      [...this.runs.values()].some(
        (r) =>
          r.workspaceId === input.workspaceId &&
          r.boxId === input.boxId &&
          activeRun(r.status),
      )
    )
      throw new Error("此会话已有未结束的运行，请在运行面板恢复查看。");
    const now = Date.now();
    const run: HarnessRun = {
      ...input,
      ...(routeName !== undefined && { primaryRoute: routeName }),
      mode,
      schemaVersion: 1,
      metadata,
      id: randomUUID(),
      model: route?.model ?? selectedModel ?? (input.delegatedFrom ? this.options.delegationModel : undefined) ?? this.options.model,
      status: "queued",
      createdAt: now,
      updatedAt: now,
      events: [],
      capabilities: { steering: !input.compactOnly && !input.delegatedFrom && (this.options.supportsSteering ?? false) },
    };
    this.admitting.add(run.id);
    this.runs.set(run.id, run);
    try {
      await this.persist(run);
      if (signal?.aborted) {
        await this.cancel(run.id);
        signal.throwIfAborted();
      }
    } finally {
      this.admitting.delete(run.id);
    }
    this.drain();
    return this.get(run.id);
  }
  children(id: string) {
    const parent = this.get(id);
    return this.list(parent.workspaceId).filter(run => run.delegatedFrom === id);
  }

  private async delegate(parent: HarnessRun, prompt: string, signal: AbortSignal, budget: DelegationBudget, role?: string) {
    const live = this.live.get(parent.id);
    if (parent.delegatedFrom || !live || !activeRun(parent.status))
      throw new Error("Delegation is unavailable for this run");
    if (parent.primaryRoute && (!role || !this.options.primaryRoutes?.[parent.primaryRoute]?.delegationRoles?.includes(role)))
      throw new Error("Delegation role is not enabled for this primary route");
    signal = AbortSignal.any([signal, live.controller.signal]);
    signal.throwIfAborted();
    const child = await withFileLock("delegation:" + parent.id, () => {
      signal.throwIfAborted();
      if ([...this.runs.values()].filter(run => run.delegatedFrom === parent.id).length >= 4)
        throw new Error("Run delegation limit reached");
      return this.create({
        workspaceId: parent.workspaceId, boxId: randomUUID(), cwd: parent.cwd, permission: "ask",
        mode: "plan", prompt, delegatedFrom: parent.id, delegationBudget: budget,
        delegationRole: role,
      }, signal);
    });
    const recordChild = async (result: HarnessRun, status: "running" | "done" | "error") => {
      if (!activeRun(parent.status) || this.storageFailed) return;
      await this.record(parent, {
        type: "activity", label: "Delegated run", status, spanId: child.id,
        detail: JSON.stringify({ runId: child.id, role: result.delegationRole ?? null, model: result.model, status: result.status }),
      });
    };
    try {
      await recordChild(child, "running");
      if (activeRun(this.get(child.id).status)) await new Promise<void>((resolve, reject) => {
        const abort = () => { clean(); reject(signal.reason); };
        const unsubscribe = this.subscribe(child.id, ({ event }) => {
          if (event.type === "done") { clean(); resolve(); }
        });
        const clean = () => { unsubscribe(); signal.removeEventListener("abort", abort); };
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      });
      await this.saving;
      if (this.storageFailed) throw new Error("Child result was not saved");
      signal.throwIfAborted();
      const result = this.get(child.id);
      const answer = [...(result.transcript ?? [])].reverse().find(message => message.role === "assistant");
      const usage = goalBudget({}, [result]);
      return { id: child.id, status: result.status, text: result.status === "completed" ? answer?.content ?? "" : "",
        tokens: usage.tokensKnown ? usage.tokens : null, usd: usage.costKnown ? usage.usd : null };
    } finally {
      if (signal.aborted) {
        if (activeRun(this.get(child.id).status)) await this.cancel(child.id);
        await this.tasks.get(child.id);
      }
      const result = this.get(child.id);
      if (!activeRun(result.status)) await recordChild(result, result.status === "completed" ? "done" : "error");
    }
  }
  resolveRequestedModel(selection: unknown) {
    if (!this.options.selectModel) throw new Error("Runtime does not support model selection");
    return this.options.selectModel(selection, true);
  }

  private effectiveToolPolicy(primaryRoute?: string) {
    const routes = this.options.primaryRoutes;
    const denied = primaryRoute && routes && Object.hasOwn(routes, primaryRoute) ? routes[primaryRoute].denyTools : undefined;
    return {
      ...this.options.executionPolicy?.toolPolicy,
      ...Object.fromEntries((denied ?? []).map(name => [name, "deny" as const])),
    };
  }

  continuationModel(run: HarnessRun) {
    return !run.primaryRoute && this.options.selectModel && run.metadata?.provider === this.options.provider ? run.model : undefined;
  }
  private continuationBlocker(run: HarnessRun) {
    if (run.metadata?.executionPolicy?.terminalBackend === "docker" && this.options.executionPolicy?.terminalBackend !== "docker")
      return "This run requires the Docker terminal sandbox. Enable it before continuing.";
    if (!run.primaryRoute) return null;
    if (run.importedFrom) return "Imported named primary route runs cannot be continued";
    const routes = this.options.primaryRoutes;
    const route = routes && Object.hasOwn(routes, run.primaryRoute) ? routes[run.primaryRoute] : undefined;
    if (!route || route.model !== run.model || route.provider !== run.metadata?.provider)
      return "Named primary route is unavailable or its model or protocol changed";
    if (!route.priced) return "Cost budget requires a price for the primary route";
    return null;
  }
  continuationRoute(run: HarnessRun) {
    const blockedReason = this.continuationBlocker(run);
    if (blockedReason) throw new Error(blockedReason);
    return run.primaryRoute;
  }
  private resumeBlocker(run: HarnessRun) {
    if (activeRun(run.status)) return "请先结束原运行。";
    if (!run.transcript?.length) return "原运行没有可续接的原始上下文。";
    return this.continuationBlocker(run);
  }
  previewResume(id: string, workspaceBlocker: string | null) {
    const source = this.get(id);
    const blockedReason = workspaceBlocker ?? this.resumeBlocker(source);
    const transcript = source.transcript;
    return {
      sourceRunId: source.id,
      sourceStatus: source.status,
      eligible: blockedReason === null,
      blockedReason,
      workspaceId: source.workspaceId,
      permission: source.permission,
      mode: source.mode === "plan" ? "plan" : this.options.executionPolicy?.mode ?? "execute",
      canSwitchToExecution: source.mode === "plan" && this.options.executionPolicy?.mode !== "plan",
      inheritedModel: source.primaryRoute ? (blockedReason ? null : source.model) : this.continuationModel(source) ?? null,
      queuedSteeringCount: source.steering?.filter(instruction => instruction.status === "queued").length ?? 0,
      unknownOutcomes: transcript?.length ? auditTranscript(transcript).unknownOutcomes.map(call => {
        const calls = transcript[call.messageIndex]?.tool_calls?.filter(candidate => candidate.id === call.callId);
        const targetPath = calls?.length === 1 ? recoveryTarget(call.toolName, calls[0].function.arguments) : undefined;
        return { ...call, targetPath };
      }) : null,
    };
  }
  async resume(id: string, prompt: string, mode?: "plan" | "execute", selection?: unknown) {
    const previous = this.get(id);
    const blockedReason = this.resumeBlocker(previous);
    if (blockedReason) throw new Error(blockedReason);
    if (typeof prompt !== "string" || !prompt.trim())
      throw new Error("续接需要明确的新指令。");
    let model = this.continuationModel(previous);
    if (selection !== undefined) {
      if (previous.primaryRoute) throw new Error("Named primary route runs cannot override the model on resume");
      model = this.resolveRequestedModel(selection);
    }
    return this.create({
      workspaceId: previous.workspaceId,
      boxId: previous.boxId,
      cwd: previous.cwd,
      permission: previous.permission,
      prompt,
      model,
      outputSchema: previous.outputSchema,
      reasoningEffort: previous.reasoningEffort,
      mode: mode ?? (previous.mode === "plan" ? "plan" : undefined),
      transcript: [
        ...previous.transcript!,
        ...(model && model !== previous.model ? [{
          role: "user" as const, origin: "host" as const,
          content: "Harness model changed from " + JSON.stringify(previous.model) + " to " + JSON.stringify(model),
        }] : []),
        ...(previous.steering ?? [])
          .filter((instruction) => instruction.status === "queued")
          .map((instruction) => ({
            role: "user" as const,
            content: instruction.text,
            instructionId: instruction.id,
          })),
      ],
      resumedFrom: previous.id,
    });
  }
  async compact(id: string) {
    if (!this.options.supportsCompaction) throw new Error("Runtime does not support compaction");
    const previous = this.get(id);
    if (activeRun(previous.status) || !previous.transcript?.length)
      throw new Error("Compaction requires a terminal run with saved context");
    if (previous.steering?.some(instruction => instruction.status === "queued"))
      throw new Error("Resume queued instructions before compacting");
    return this.create({
      workspaceId: previous.workspaceId, boxId: previous.boxId, cwd: previous.cwd,
      permission: previous.permission, mode: previous.mode === "plan" ? "plan" : undefined,
      prompt: "Compact saved context", compactOnly: true, transcript: previous.transcript, resumedFrom: previous.id,
      outputSchema: previous.outputSchema,
      reasoningEffort: previous.reasoningEffort,
      model: this.continuationModel(previous),
    });
  }
  async fork(id: string, messageIndex: number, prompt: string) {
    const previous = this.get(id);
    if (!Number.isSafeInteger(messageIndex) || messageIndex < 0 ||
        !previous.transcript || messageIndex >= previous.transcript.length)
      throw new Error("Invalid transcript fork index");
    if (typeof prompt !== "string" || !prompt.trim()) throw new Error("Fork requires a new instruction");
    return this.create({ workspaceId: previous.workspaceId, boxId: randomUUID(), cwd: previous.cwd,
      permission: previous.permission, mode: previous.mode === "plan" ? "plan" : undefined, prompt, transcript: previous.transcript.slice(0, messageIndex + 1), resumedFrom: previous.id, forkMessageIndex: messageIndex,
      outputSchema: previous.outputSchema, reasoningEffort: previous.reasoningEffort, model: this.continuationModel(previous) });
  }
  async steer(id: string, text: string) {
    return withFileLock("steering:" + id, () => this.enqueueSteering(id, text));
  }
  private async enqueueSteering(id: string, text: string) {
    const run = this.runs.get(id),
      live = this.live.get(id);
    if (!run || run.compactOnly || run.delegatedFrom || !live?.runtime.steer || !activeRun(run.status))
      throw new Error("此运行当前不支持补充指令。");
    if (typeof text !== "string" || !text.trim() || text.length > 32000)
      throw new Error("补充指令需为1至32000字符。");
    const instruction = {
      id: randomUUID(),
      text,
      queuedAt: Date.now(),
      status: "queued" as NonNullable<HarnessRun["steering"]>[number]["status"],
    };
    (run.steering ??= []).push(instruction);
    const label = "补充指令 · " + instruction.id;
    await this.record(run, {
      type: "activity",
      label,
      detail: text,
      status: "running",
    });
    try {
      if (!activeRun(run.status) || this.live.get(id) !== live || live.controller.signal.aborted)
        throw new Error("运行已结束，补充指令未交付。");
      await live.runtime.steer(text, instruction.id);
    } catch (error) {
      if (instruction.status === "queued") {
        instruction.status = "rejected";
        if (activeRun(run.status) && this.live.get(id) === live) {
          await this.record(run, {
            type: "activity",
            label,
            detail: "补充指令未交付，请检查运行状态。",
            status: "error",
          });
        } else {
          // Finalization owns the event tail, but the adapter rejection still changes the saved instruction.
          await this.persist(run);
        }
      }
      throw error;
    }
    if (activeRun(run.status) && this.live.get(id) === live) {
      await this.record(run, {
        type: "activity",
        label,
        detail: "已排队，将在下一次模型推理前应用：\n" + text,
        status: "done",
      });
    }
    return { ...instruction };
  }
  async withdrawSteering(id: string, instructionId: string) {
    return withFileLock("steering:" + id, async () => {
      const run = this.runs.get(id);
      const instruction = run?.steering?.find(entry => entry.id === instructionId);
      if (!run || !instruction || instruction.status !== "queued")
        throw new Error("Instruction is no longer queued");
      const runtime = this.live.get(id)?.runtime;
      if (activeRun(run.status) && !runtime?.withdrawSteering?.(instructionId))
        throw new Error("Instruction is already being delivered or runtime cannot withdraw it");
      instruction.status = "withdrawn";
      if (activeRun(run.status))
        await this.record(run, { type: "activity", label: "补充指令已撤回 · " + instructionId, detail: "指令不会继续交付。", status: "done" });
      else await this.persist(run);
      return { ...instruction };
    });
  }
  private async persist(run: HarnessRun) {
    const text = JSON.stringify(run);
    const task = this.saving.then(async () => {
      await atomicFileWrite(resolve(this.directory, run.id + ".json"), text);
    });
    this.saving = task.catch(() => {});
    try {
      await task;
    } catch (error) {
      this.storageFailed = true;
      for (const live of this.live.values())
        live.controller.abort(new Error("运行记录保存失败，执行已停止。"));
      throw error;
    }
  }
  private record(run: HarnessRun, event: HostEvent) {
    const row = { seq: run.events.length + 1, time: Date.now(), event };
    run.events.push(row);
    run.updatedAt = row.time;
    if (event.type === "request" && event.request.status === "pending")
      run.status = "waiting";
    return this.persist(run).then(() => {
      for (const listener of this.listeners.get(run.id) ?? []) listener(row);
    });
  }
  private drain() {
    if (this.closing || this.storageFailed) return;
    for (const run of [...this.runs.values()].sort(
      (a, b) => a.createdAt - b.createdAt,
    )) {
      if (run.status !== "queued" || this.cancelling.has(run.id) || this.admitting.has(run.id)) continue;
      const childSlots = [...this.live.keys()].filter(id => this.runs.get(id)?.delegatedFrom).length;
      if (run.delegatedFrom ? childSlots >= 2 : this.live.size - childSlots >= (this.options.maxConcurrentRuns ?? 3)) continue;
      run.status = "running";
      let runtime: Runtime;
      try {
        runtime = this.factory(
          {
            ...this.options,
            executionPolicy: { ...this.options.executionPolicy, osSandbox: false, toolPolicy: this.effectiveToolPolicy(run.primaryRoute),
              mode: this.options.executionPolicy?.mode === "plan" || run.mode === "plan" ? "plan" : "execute" },
            cwd: run.cwd,
            permission: run.permission,
            sessionId: JSON.stringify([run.workspaceId, run.boxId]),
            runId: run.id,
            history: run.transcript,
            model: run.model,
            compactOnly: run.compactOnly,
            outputSchema: run.outputSchema,
            reasoningEffort: run.reasoningEffort,
            primaryRoute: run.primaryRoute,
            delegatedFrom: run.delegatedFrom,
            delegationRole: run.delegationRole,
            delegate: this.options.supportsDelegation && !run.delegatedFrom && !run.compactOnly &&
              (!run.primaryRoute || this.options.primaryRoutes?.[run.primaryRoute]?.delegationRoles?.length)
              ? (prompt, signal, budget, role) => this.delegate(run, prompt, signal, budget, role) : undefined,
            goalBudget: run.delegationBudget ?? (run.goal ? { maxTokens: run.goal.maxTokens, maxCostUsd: run.goal.maxCostUsd } : undefined),
            env: this.options.env,
          },
          async (messages) => {
            run.transcript = structuredClone(messages);
            const delivered = new Set(
              messages.map((message) => message.instructionId).filter(Boolean),
            );
            for (const instruction of run.steering ?? [])
              if (delivered.has(instruction.id))
                instruction.status = "delivered";
            await this.persist(run);
          },
        );
      } catch (error) {
        runtime = {
          async run() {
            throw error;
          },
          async stop() {},
          async respond() {
            throw new Error("Runtime unavailable");
          },
        };
      }
      const controller = new AbortController();
      this.live.set(run.id, { runtime, controller });
      const task = this.execute(run, runtime, controller);
      this.tasks.set(run.id, task);
      void task.finally(() => this.tasks.delete(run.id)).catch(() => {});
    }
  }
  private async execute(
    run: HarnessRun,
    runtime: Runtime,
    controller: AbortController,
  ) {
    const timer = setTimeout(
      () => controller.abort(new Error("运行已达到配置的时限，已停止。")),
      this.options.runTimeoutMs ?? 1800000,
    );
    let failure = false;
    let terminal: HarnessRun["status"] = "completed";
    try {
      await this.persist(run);
      await runtime.run(
        run.prompt,
        (event) => {
          if (event.type === "done") return;
          if (event.type === "error") failure = true;
          void this.record(run, event).catch(() =>
            controller.abort(new Error("运行记录保存失败，已停止执行。")),
          );
        },
        controller.signal,
      );
      terminal = failure ? "failed" : "completed";
    } catch (error) {
      terminal = controller.signal.aborted ? "stopped" : "failed";
      await this.record(run, {
        type: "error",
        message: controller.signal.aborted
          ? String(controller.signal.reason?.message ?? "运行已停止。")
          : error instanceof PublicRuntimeError
            ? error.message
            : "Agent运行失败，已完成操作和结果保留在记录中。",
      }).catch(() => {});
    } finally {
      clearTimeout(timer);
      try {
        await runtime.stop();
      } catch {
        terminal = "failed";
        await this.record(run, {
          type: "error",
          message: "执行环境清理失败，请核对拥有的进程与已完成操作。",
        }).catch(() => {});
      }
      this.live.delete(run.id);
      for (const request of this.requests(run.id))
        await this.record(run, {
          type: "request",
          request: { ...request, status: "expired" },
        }).catch(() => {});
      run.status = this.storageFailed ? "failed" : terminal;
      try {
        await this.record(run, { type: "done" });
      } catch {
        run.status = "failed";
        if (run.events.at(-1)?.event.type === "done") run.events.pop();
        for (const event of [
          {
            type: "error",
            message: "运行记录保存失败，执行已停止；本次结果未确认落盘。",
          },
          { type: "done" },
        ] as HostEvent[]) {
          const row = { seq: run.events.length + 1, time: Date.now(), event };
          run.events.push(row);
          for (const listener of this.listeners.get(run.id) ?? [])
            listener(row);
        }
      }
      this.drain();
    }
  }
  async respond(
    id: string,
    requestId: string,
    response: {
      decision?: "allow-once" | "deny";
      answers?: Record<string, string>;
    },
  ) {
    const live = this.live.get(id),
      run = this.runs.get(id),
      request = this.requests(id).find((r) => r.id === requestId);
    if (!run || !live || !request || !activeRun(run.status))
      throw new Error("请求已过期或不属于此运行。");
    if (!response || typeof response !== "object" || Array.isArray(response))
      throw new Error("请求响应格式错误。");
    if (request.kind === "approval") {
      if (
        !["allow-once", "deny"].includes(response.decision ?? "") ||
        response.answers !== undefined
      )
        throw new Error("审批必须明确允许本次或拒绝。");
    } else {
      const answers = response.answers;
      if (
        response.decision !== undefined ||
        !answers ||
        typeof answers !== "object" ||
        Array.isArray(answers) ||
        Object.entries(answers).some(
          ([key, value]) =>
            typeof value !== "string" ||
            !request.fields.some((field) => field.id === key),
        ) ||
        request.fields.some(
          (field) => field.required && !answers[field.id]?.trim(),
        )
      )
        throw new Error("请填写有效的问题回答。");
    }
    // Persist the user's decision before releasing any tool execution.
    await this.record(run, {
      type: "request",
      request: {
        ...request,
        status: "resolved",
        ...(request.kind === "approval"
          ? { decision: response.decision }
          : { answers: response.answers }),
      },
    });
    if (live.controller.signal.aborted)
      throw new Error("运行已停止，已记录的决定未交付执行。");
    try {
      await live.runtime.respond(requestId, response);
    } catch (error) {
      live.controller.abort(
        new Error("审批决定交付失败，执行已停止；请核对记录。"),
      );
      throw error;
    }
    if (activeRun(run.status))
      run.status = this.requests(id).length ? "waiting" : "running";
    await this.persist(run);
  }
  async cancel(id: string) {
    const existing = this.cancellations.get(id);
    if (existing) return existing;
    const task = this.cancelRun(id);
    this.cancellations.set(id, task);
    try {
      await task;
    } finally {
      this.cancellations.delete(id);
    }
  }
  private async cancelRun(id: string) {
    const run = this.runs.get(id);
    if (!run) throw new Error("运行不存在。");
    if (!activeRun(run.status)) return;
    const live = this.live.get(id);
    if (live) {
      live.controller.abort(new Error("用户已停止运行。"));
      await live.runtime.stop();
    } else if (run.status === "queued") {
      this.cancelling.add(id);
      try {
        await this.record(run, { type: "error", message: "已取消排队。" });
        run.status = "stopped";
        await this.record(run, { type: "done" });
      } finally {
        this.cancelling.delete(id);
      }
    }
  }
  subscribe(id: string, listener: (row: RunEvent) => void) {
    this.get(id);
    let set = this.listeners.get(id);
    if (!set) this.listeners.set(id, (set = new Set()));
    set.add(listener);
    return () => {
      set!.delete(listener);
      if (!set!.size) this.listeners.delete(id);
    };
  }
  async close() {
    this.closing = true;
    await Promise.all([...this.live.keys()].map((id) => this.cancel(id)));
    await Promise.allSettled(this.tasks.values());
    await this.saving;
  }
}
