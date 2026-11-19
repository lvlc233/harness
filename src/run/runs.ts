import { identifyMessages } from "../contract/message-projection";
import { mkdir, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  AgentRuntime,
  RuntimeOptions,
  RuntimeFactory,
  DelegationBudget,
} from "../contract/runtime";
import {
  activeRun,
  isReasoningEffort,
  type HarnessRun,
  type HarnessSession,
  type RunEvent,
  type RunStatus,
} from "../contract/harness";
import type { HostEvent, RequestCard } from "../contract/protocol";
import { PublicRuntimeError } from "../contract/runtime";
import { validRunRecord } from "./record";
import { runMetadata } from "./metadata";
import { auditTranscript } from "./audit";
import { runStats } from "./stats";
import { goalBudget } from "./goals";
import { withFileLock } from "../shared/file-locks";
import { validateOutputSchema } from "../kernel/tool-schema";
import { readStoredRun } from "./storage";
import { RunStore } from "./store";
import { SessionIndex, cleanSessionTitle, sessionTitleFromPrompt, SESSION_TITLE_LIMIT } from "./sessions";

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

type ActivityEvent = Extract<HostEvent, { type: "activity" }>;

/** Operations that started (span, call, or plain label) without a recorded outcome. */
function unsettledActivities(events: RunEvent[]) {
  const keyed = new Map<string, { index: number; event: ActivityEvent }>();
  const unkeyed = new Map<string, { index: number; event: ActivityEvent }>();
  for (const [index, row] of events.entries()) {
    if (row.event.type !== "activity") continue;
    const event = row.event;
    const key = event.spanId ? "span:" + event.spanId : event.callId ? "call:" + event.callId : undefined;
    const open = key === undefined ? unkeyed : keyed;
    const slot = key ?? event.label;
    if (event.status === "running") open.set(slot, { index, event });
    else open.delete(slot);
  }
  return [...keyed.values(), ...unkeyed.values()].sort((a, b) => a.index - b.index);
}

type RunCreateInput = Pick<
  HarnessRun,
  "workspaceId" | "boxId" | "prompt" | "cwd" | "permission"
> &
  Pick<HarnessRun, "transcript" | "resumedFrom" | "forkMessageIndex" | "mode" | "compactOnly" | "goal" | "delegatedFrom" | "delegationRole" | "delegationBudget" | "outputSchema" | "reasoningEffort"> &
  { clientRequestId?: string; clientRequestOperation?: HarnessRun["clientRequestOperation"]; expectedHeadRunId?: string | null; model?: string; primaryRoute?: string; sessionId?: string; newSession?: { title?: string; parentSessionId?: string; forkMessageId?: string } };

type Runtime = AgentRuntime;
export class HarnessRuns {
  private readonly store: RunStore;
  private readonly index: SessionIndex;
  private live = new Map<
    string,
    { runtime: Runtime; controller: AbortController }
  >();
  private tasks = new Map<string, Promise<void>>();
  private admitting = new Set<string>();
  private listeners = new Map<string, Set<(row: RunEvent) => void>>();
  private closing = false;
  private pendingPermissionRelaxations = new Set<string>();
  private cancelling = new Set<string>();
  private cancellations = new Map<string, Promise<void>>();
  constructor(
    private directory: string,
    private options: RuntimeOptions,
    private factory: RuntimeFactory = () => {
      throw new Error("No execution runtime configured");
    },
    /** Storage root that owns sessions.json; defaults to the records directory for embedded callers. */
    storageDirectory = directory,
  ) {
    this.store = new RunStore(directory, options, reason => {
      for (const live of this.live.values()) live.controller.abort(reason);
    });
    this.index = new SessionIndex(
      resolve(storageDirectory, "sessions.json"),
      this.store,
      () => this.closing,
      runIds => { for (const id of runIds) this.listeners.delete(id); },
    );
    for (const value of [
      options.maxConcurrentRuns ?? 3,
      options.maxQueuedRuns ?? 100,
    ])
      if (!Number.isSafeInteger(value) || value < 1)
        throw new Error("Invalid run scheduler limits");
    if (options.runTimeoutMs !== undefined &&
        (!Number.isSafeInteger(options.runTimeoutMs) || options.runTimeoutMs < 1 || options.runTimeoutMs > 2_147_483_647))
      throw new Error("Invalid run timeout");
  }
  async initialize() {
    await mkdir(this.directory, { recursive: true });
    await this.store.quota.initialize();
    await this.index.recover();
    const loaded: HarnessRun[] = [];
    const changed = new Set<HarnessRun>();
    for (const name of await readdir(this.directory)) {
      if (!/^[a-f\d-]{36}\.json$/.test(name)) continue;
      const stored = await readStoredRun(this.directory, name, this.options.runStorageLimits?.maxRecordBytes, true);
      if ("issue" in stored) { this.store.storageIssues.push(stored.issue); continue; }
      const value = stored.run;
      if (stored.refs && stored.messageIds) this.store.cold.set(value.id, { refs: stored.refs, messageIds: stored.messageIds });
      this.store.durableSequences.set(value.id, value.events.length);
      if (value.schemaVersion !== 1) changed.add(value);
      value.schemaVersion = 1;
      if (activeRun(value.status)) {
        changed.add(value);
        await this.transition(value, "interrupted", "服务重启，未完成的运行已中断", false);
        const unfinished = new Map<string, Extract<HostEvent, { type: "message" }>>();
        for (const row of value.events) {
          if (row.event.type !== "message") continue;
          if (row.event.status === "started") unfinished.set(row.event.attemptId, row.event);
          else unfinished.delete(row.event.attemptId);
        }
        for (const event of unfinished.values()) value.events.push({ seq: value.events.length + 1, time: Date.now(),
          event: { ...event, status: "cancelled" } });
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
        for (const { event } of unsettledActivities(value.events))
          value.events.push({
            seq: value.events.length + 1,
            time: Date.now(),
            event: {
              type: "activity",
              label: event.label,
              detail: "服务重启，操作结果未确认。",
              status: "unknown",
              ...(event.callId ? { callId: event.callId } : {}),
              ...(event.toolName ? { toolName: event.toolName } : {}),
              ...(event.spanId ? { spanId: event.spanId } : {}),
              ...(event.parentSpanId ? { parentSpanId: event.parentSpanId } : {}),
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
      this.store.runs.set(value.id, value);
      loaded.push(value);
    }
    await this.index.load();
    for (const run of loaded) if (!run.sessionId) changed.add(run);
    this.index.migrate(loaded);
    for (const run of loaded) if (this.store.cold.has(run.id)) this.store.attachColdTranscript(run);
    const identified = new Set<string>();
    const identify = (run: HarnessRun) => {
      if (identified.has(run.id)) return;
      identified.add(run.id);
      const parent = run.resumedFrom ? this.store.runs.get(run.resumedFrom) : undefined;
      if (parent) identify(parent);
      if (!this.store.cold.has(run.id) && run.transcript && identifyMessages(run.transcript, run.id, run.createdAt, parent?.transcript ?? [])) changed.add(run);
    };
    for (const run of loaded) identify(run);
    for (const session of this.index.sessions.values()) {
      let order = 0;
      for (const run of this.index.runsOf(session.id)) {
        if (run.sessionOrder === undefined) { run.sessionOrder = ++order; changed.add(run); }
        else order = Math.max(order, run.sessionOrder);
      }
      if (!session.headRunId && this.index.runsOf(session.id).length) {
        const chain = this.index.runsOf(session.id);
        const parents = new Set(chain.map(run => run.resumedFrom).filter(Boolean));
        session.headRunId = (chain.filter(run => !parents.has(run.id)).at(-1) ?? chain.at(-1))!.id;
        this.index.dirty = true;
      }
    }
    this.index.loadedIds = new Set(this.index.sessions.keys());
    for (const run of changed) {
      if (this.store.cold.has(run.id)) {
        try { void run.transcript; }
        catch { this.store.runs.delete(run.id); continue; }
      }
      await this.store.persist(run);
    }
    if (this.index.dirty) await this.index.persist();
    this.drain();
  }
  list(workspaceId?: string, sessionId?: string) {
    return [...this.store.runs.values()]
      .filter((r) => !workspaceId || r.workspaceId === workspaceId)
      .filter((r) => !sessionId || r.sessionId === sessionId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(value => this.store.metadata(value))
      .map(({ prompt, events, ...run }) => ({
        ...run,
        prompt: prompt.slice(0, 200),
        eventCount: events.length,
        pending: this.requests(run.id),
      }));
  }
  stats(workspaceId?: string) {
    return runStats([...this.store.runs.values()].filter(run => !workspaceId || run.workspaceId === workspaceId));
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
    for (const run of this.store.runs.values()) counts[run.status]++;
    return {
      accepting: !this.closing && !this.store.storageFailed,
      closing: this.closing,
      storageHealthy: !this.store.storageFailed,
      counts,
      activeProcesses: this.live.size,
    };
  }
  tree(workspaceId?: string) {
    return [...this.store.runs.values()].filter(run => !workspaceId || run.workspaceId === workspaceId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(run => ({ id: run.id, title: run.title, status: run.status, workspaceId: run.workspaceId,
        parentId: run.resumedFrom ?? null, parentAvailable: !!run.resumedFrom && this.store.runs.has(run.resumedFrom),
        forkMessageIndex: run.forkMessageIndex ?? null }));
  }
  search(query: string, workspaceId?: string) {
    if (typeof query !== "string" || !query.trim() || query.length > 1000)
      throw new Error("Search requires 1–1000 characters");
    const needle = query.toLocaleLowerCase();
    const matches: { id: string; messageIndex: number | null; excerpt: string }[] = [];
    for (const run of [...this.store.runs.values()].sort((a, b) => b.createdAt - a.createdAt)) {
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
    const run = [...this.store.runs.values()]
      .filter(run => run.workspaceId === workspaceId && !activeRun(run.status) && run.transcript?.length)
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)[0];
    if (!run) throw new Error("No resumable run in this workspace");
    return { id: run.id };
  }
  listSessions(workspaceId?: string, includeArchived = false) {
    return [...this.index.sessions.values()]
      .filter(session => !workspaceId || session.workspaceId === workspaceId)
      .filter(session => includeArchived || !session.archived)
      .map(session => this.index.summary(session))
      .sort((a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        b.updatedAt - a.updatedAt ||
        b.createdAt - a.createdAt);
  }
  createSession(input: { workspaceId: string; title?: string }) {
    return this.index.create(input);
  }
  getSession(id: string) {
    return this.index.detail(id);
  }
  updateSession(id: string, patch: { title?: unknown; pinned?: unknown }) {
    return this.index.update(id, patch);
  }
  archiveSession(id: string) {
    return this.index.archive(id);
  }
  restoreSession(id: string) {
    return this.index.restore(id);
  }
  purgeSession(id: string) {
    return this.index.purge(id);
  }
  subscribeSession(id: string, wake: () => void) {
    return this.index.subscribe(id, wake);
  }
  getStorageIssues() { return structuredClone(this.store.storageIssues); }
  get(id: string) {
    const run = this.store.runs.get(id);
    if (!run) throw new Error("运行不存在。");
    return structuredClone(run);
  }
  eventBatch(id: string, after: number, limit = 64) {
    const run = this.store.runs.get(id);
    if (!run) throw new Error("运行不存在。");
    const durable = this.store.durableSequences.get(id) ?? 0;
    if (this.store.storageFailed && !activeRun(run.status) && after >= durable && durable < run.events.length)
      throw new Error("运行记录保存失败，事件流已中断；请查询运行状态核对未落盘结果。");
    return {
      events: structuredClone(run.events.slice(after, Math.min(durable, after + limit))),
      terminal: !activeRun(run.status) && run.events.at(-1)?.event.type === "done" &&
        durable === run.events.length,
    };
  }
  async importRecord(input: unknown) {
    return withFileLock(this.index.file, () => this.admitImport(input));
  }
  private async admitImport(input: unknown) {
    if (this.closing || this.store.storageFailed) throw new Error("Storage unavailable");
    if (!input || typeof input !== "object" ||
        (input as { schemaVersion?: unknown }).schemaVersion !== 1)
      throw new Error("Unsupported archive schema version");
    const source = (input as { run?: unknown }).run;
    if (!validRunRecord(source) || activeRun(source.status))
      throw new Error("Archive must contain a valid terminal run");
    const run = structuredClone(source);
    delete run.clientRequestId;
    delete run.clientRequestSessionId;
    delete run.clientRequestOperation;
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
    const session: HarnessSession = {
      id: run.id,
      workspaceId: run.workspaceId,
      title: run.title?.trim() || sessionTitleFromPrompt(run.prompt),
      createdAt: run.createdAt,
      updatedAt: Math.max(run.createdAt, run.updatedAt),
      archived: false,
      pinned: false,
    };
    run.sessionId = session.id;
    run.sessionOrder = 1;
    session.headRunId = run.id;
    if (run.transcript) identifyMessages(run.transcript, run.id, run.createdAt);
    this.index.sessions.set(session.id, session);
    try { await this.index.commit([run], []); }
    catch (error) { this.index.sessions.delete(session.id); throw error; }
    this.store.runs.set(run.id, run);
    this.index.wake(session.id);
    return this.get(run.id);
  }
  async rename(id: string, title: string) {
    if (this.closing || this.store.storageFailed) throw new Error("Storage unavailable");
    if (typeof title !== "string" || !title.trim() || title.length > 200)
      throw new Error("Title requires 1–200 characters");
    const run = this.store.runs.get(id);
    if (!run) throw new Error("Run not found");
    run.title = title.trim();
    await this.store.persist(run);
    return this.get(id);
  }
  requests(id: string) {
    const requests = new Map<string, RequestCard>();
    for (const row of this.store.runs.get(id)?.events ?? [])
      if (row.event.type === "request")
        requests.set(row.event.request.id, row.event.request);
    return [...requests.values()].filter(
      (request) => request.status === "pending",
    );
  }
  async create(input: RunCreateInput, signal?: AbortSignal) {
    signal?.throwIfAborted();
    // Session assignment and creation must not race with rename, archive or restore.
    return withFileLock(this.index.file, async () => {
      const previous = this.findClientRequest(input);
      if (previous) return previous;
      if (input.expectedHeadRunId !== undefined) {
        if (!input.sessionId || (input.expectedHeadRunId !== null &&
            (typeof input.expectedHeadRunId !== "string" || !/^[a-f\d-]{36}$/.test(input.expectedHeadRunId))))
          throw new Error("expectedHeadRunId requires a session and a run UUID or null");
        const session = this.index.sessions.get(input.sessionId);
        if (!session || session.workspaceId !== input.workspaceId) throw new Error("会话不存在或属于其他工作区。");
        if ((session.headRunId ?? null) !== input.expectedHeadRunId)
          throw new Error("Session head has changed; refresh the conversation before appending");
      }
      return this.admitRun(input, signal);
    });
  }
  private findClientRequest(input: Pick<RunCreateInput, "workspaceId" | "boxId" | "sessionId" | "clientRequestId" | "clientRequestOperation">) {
    if (input.clientRequestId === undefined) return;
    if (typeof input.clientRequestId !== "string" || !input.clientRequestId.trim() || input.clientRequestId.length > 200)
      throw new Error("Invalid clientRequestId");
    const previous = [...this.store.runs.values()].find(run => run.workspaceId === input.workspaceId && run.clientRequestId === input.clientRequestId);
    if (!previous) return;
    this.index.assertWritable(previous);
    if (input.clientRequestOperation || previous.clientRequestOperation) {
      if (input.clientRequestOperation?.type !== previous.clientRequestOperation?.type ||
          input.clientRequestOperation?.sourceRunId !== previous.clientRequestOperation?.sourceRunId)
        throw new Error("clientRequestId belongs to another operation or source run");
    } else if (previous.clientRequestSessionId !== input.sessionId || previous.boxId !== input.boxId)
      throw new Error("clientRequestId belongs to another session or box");
    return this.get(previous.id);
  }
  private async operationRequest(id: string, type: NonNullable<HarnessRun["clientRequestOperation"]>["type"], clientRequestId?: string) {
    if (clientRequestId === undefined) return;
    return withFileLock(this.index.file, async () => {
      const source = this.store.runs.get(id);
      if (!source) throw new Error("运行不存在。");
      this.index.assertWritable(source);
      return this.findClientRequest({ workspaceId: source.workspaceId, boxId: source.boxId,
        clientRequestId, clientRequestOperation: { type, sourceRunId: id } });
    });
  }
  private async admitRun(input: RunCreateInput, signal?: AbortSignal): Promise<HarnessRun> {
    this.index.assertHealthy(input.sessionId);
    if (input.sessionId && !input.resumedFrom && !input.delegatedFrom && !input.newSession) {
      const session = this.index.sessions.get(input.sessionId);
      if (!session || session.workspaceId !== input.workspaceId) throw new Error("会话不存在或属于其他工作区。");
      const previous = session.headRunId ? this.store.runs.get(session.headRunId) : undefined;
      if (session.headRunId && (!previous || previous.sessionId !== session.id)) throw new Error("Session head run is missing or belongs to another session; repair storage before appending");
      if (previous) {
        this.index.assertWritable(previous);
        const blocked = activeRun(previous.status) ? "请先结束原运行。" : this.continuationBlocker(previous);
        if (blocked) throw new Error(blocked);
        if (previous.cwd !== input.cwd) throw new Error("Session continuation requires its original project directory");
        const model = input.model ?? (previous.primaryRoute ? undefined : this.continuationModel(previous));
        return this.admitRun({ ...input, resumedFrom: previous.id, transcript: this.continuationTranscript(previous, model),
          mode: input.mode ?? previous.mode,
          model,
          outputSchema: input.outputSchema ?? previous.outputSchema,
          reasoningEffort: input.reasoningEffort ?? previous.reasoningEffort,
        }, signal);
      }
    }
    const { newSession, expectedHeadRunId: _expectedHeadRunId, ...fields } = input;
    const source = input.resumedFrom ? this.store.runs.get(input.resumedFrom) : undefined;
    if (input.compactOnly && source?.sessionId && this.index.sessions.get(source.sessionId)?.headRunId !== source.id)
      throw new Error("Compaction requires the current session head");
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
    if (this.closing || this.store.storageFailed)
      throw new Error("服务正在关闭或运行记录无法保存，暂不启动新任务。");
    if (
      [...this.store.runs.values()].filter((run) => run.status === "queued").length >=
      (this.options.maxQueuedRuns ?? 100)
    )
      throw new Error("运行队列已满，请等待或取消排队任务。");
    if (
      [...this.store.runs.values()].some(
        (r) =>
          r.workspaceId === input.workspaceId &&
          r.boxId === input.boxId &&
          activeRun(r.status),
      )
    )
      throw new Error("此会话已有未结束的运行，请在运行面板恢复查看。");
    const now = Date.now();
    const id = randomUUID();
    let sessionId = input.sessionId;
    let session = sessionId === undefined ? undefined : this.index.sessions.get(sessionId);
    if (session) session = structuredClone(session);
    const newSessionTitle = newSession?.title === undefined ? undefined : cleanSessionTitle(newSession.title);
    if (sessionId !== undefined) {
      if (!session) throw new Error("会话不存在。");
      if (session.workspaceId !== input.workspaceId) throw new Error("会话属于其他工作区。");
      if (session.archived) throw new Error("会话已删除，请先恢复会话再继续。");
      // A session created before its first message takes the prompt as its title.
      if (!newSession && session.title === "新会话" && !this.index.runsOf(session.id).length)
        session.title = sessionTitleFromPrompt(input.prompt);
    } else if (!newSession && source?.sessionId) {
      sessionId = source.sessionId;
      session = this.index.sessions.get(sessionId);
      if (!session) throw new Error("会话不存在。");
      if (session.archived) throw new Error("会话已删除，请先恢复会话再继续。");
      session = structuredClone(session);
    } else {
      sessionId = id;
      session = {
        id: sessionId,
        workspaceId: input.workspaceId,
        title: newSessionTitle ?? sessionTitleFromPrompt(input.prompt),
        parentSessionId: newSession?.parentSessionId,
        forkMessageId: newSession?.forkMessageId,
        createdAt: now,
        updatedAt: now,
        archived: false,
        pinned: false,
      };
    }
    if ([...this.store.runs.values()].some(run => run.sessionId === sessionId && activeRun(run.status)))
      throw new Error("此会话已有未结束的运行。");
    const createdSession = !this.index.sessions.has(sessionId);
    const previousSession = this.index.sessions.get(sessionId);
    const run: HarnessRun = {
      ...fields,
      ...(input.clientRequestId !== undefined && { clientRequestSessionId: input.sessionId }),
      sessionId,
      sessionOrder: Math.max(0, ...this.index.runsOf(sessionId).map(run => run.sessionOrder ?? 0)) + 1,
      ...(routeName !== undefined && { primaryRoute: routeName }),
      mode,
      schemaVersion: 1,
      metadata,
      id,
      model: route?.model ?? selectedModel ?? (input.delegatedFrom ? this.options.delegationModel : undefined) ?? this.options.model,
      status: "queued",
      createdAt: now,
      updatedAt: now,
      events: [{ seq: 1, time: now, event: { type: "state", from: null, to: "queued" } }],
      capabilities: { steering: !input.compactOnly && !input.delegatedFrom && (this.options.supportsSteering ?? false) },
    };
    this.admitting.add(run.id);
    let committed = false;
    try {
      this.index.sessions.set(session.id, session);
      this.store.runs.set(run.id, run);
      session.updatedAt = now;
      session.headRunId = run.id;
      await this.index.commit([run], []);
      committed = true;
      if (signal?.aborted) {
        await this.cancel(run.id);
        signal.throwIfAborted();
      }
    } catch (error) {
      if (!committed) {
        this.store.runs.delete(run.id);
        if (previousSession) this.index.sessions.set(previousSession.id, previousSession);
        else if (createdSession && this.index.sessions.get(session.id) === session) this.index.sessions.delete(session.id);
      }
      throw error;
    } finally {
      this.admitting.delete(run.id);
      if (committed) this.index.wake(sessionId);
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
      if ([...this.store.runs.values()].filter(run => run.delegatedFrom === parent.id).length >= 4)
        throw new Error("Run delegation limit reached");
      return this.create({
        workspaceId: parent.workspaceId, boxId: randomUUID(), cwd: parent.cwd, permission: "ask",
        mode: "plan", prompt, delegatedFrom: parent.id, delegationBudget: budget,
        delegationRole: role,
      }, signal);
    });
    const recordChild = async (result: HarnessRun, status: "running" | "done" | "error") => {
      if (!activeRun(parent.status) || this.store.storageFailed) return;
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
      await this.store.flush();
      if (this.store.storageFailed) throw new Error("Child result was not saved");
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
    const sessionId = run.sessionId;
    if (sessionId && this.store.storageIssues.some(issue => issue.sessionId === sessionId ||
      (!issue.sessionId && this.index.loadedIds.has(sessionId))))
      return "会话存在损坏或无法归属的历史，请修复记录后重启。";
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
    const archived = !!source.sessionId && this.index.sessions.get(source.sessionId)?.archived === true;
    const blockedReason = workspaceBlocker ??
      (archived ? "会话已删除，请先恢复会话再继续。" : this.resumeBlocker(source));
    const transcript = source.transcript;
    return {
      sourceRunId: source.id,
      scope: { conversation: "continue", files: false, processes: false },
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
  private continuationTranscript(previous: HarnessRun, model?: string): NonNullable<HarnessRun["transcript"]> {
    return [
        ...(previous.transcript ?? []),
        ...(model && model !== previous.model ? [{
          role: "user" as const, origin: "host" as const,
          content: "Harness model changed from " + JSON.stringify(previous.model) + " to " + JSON.stringify(model),
        }] : []),
        ...(previous.steering ?? [])
          .filter((instruction) => instruction.status === "queued" &&
            !previous.transcript?.some(message => message.instructionId === instruction.id))
          .map((instruction) => ({
            role: "user" as const,
            content: instruction.text,
            instructionId: instruction.id,
          })),
      ];
  }
  async resume(id: string, prompt: string, mode?: "plan" | "execute", selection?: unknown, clientRequestId?: string) {
    const repeated = await this.operationRequest(id, "resume", clientRequestId);
    if (repeated) return repeated;
    const previous = this.get(id);
    this.index.assertWritable(previous);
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
      clientRequestId, clientRequestOperation: clientRequestId === undefined ? undefined : { type: "resume", sourceRunId: id },
      workspaceId: previous.workspaceId,
      boxId: previous.boxId,
      cwd: previous.cwd,
      permission: previous.permission,
      prompt,
      model,
      outputSchema: previous.outputSchema,
      reasoningEffort: previous.reasoningEffort,
      mode: mode ?? (previous.mode === "plan" ? "plan" : undefined),
      transcript: this.continuationTranscript(previous, model),
      resumedFrom: previous.id,
      ...(previous.sessionId && this.index.sessions.get(previous.sessionId)?.headRunId !== previous.id
        ? { boxId: randomUUID(), newSession: { title: ("续接：" + this.index.sessions.get(previous.sessionId)!.title).slice(0, 200), parentSessionId: previous.sessionId } } : {}),

    });
  }
  async retry(id: string, clientRequestId?: string) {
    const repeated = await this.operationRequest(id, "retry", clientRequestId);
    if (repeated) return repeated;
    const previous = this.get(id);
    this.index.assertWritable(previous);
    if (activeRun(previous.status)) throw new Error("请先结束原运行。");
    const blocked = this.continuationBlocker(previous);
    if (blocked) throw new Error(blocked);
    const parent = previous.resumedFrom ? this.store.runs.get(previous.resumedFrom) : undefined;
    const inputIndex = previous.transcript?.findIndex(message => message.role === "user" && message.origin !== "host" &&
      message.sourceRunId === previous.id && message.content === previous.prompt) ?? -1;
    if (inputIndex < 0 && previous.resumedFrom && !parent) throw new Error("Retry input history is unavailable");
    const transcript = inputIndex >= 0 ? structuredClone(previous.transcript!.slice(0, inputIndex)) :
      parent?.transcript ? structuredClone(parent.transcript) : [];
    if (inputIndex < 0 && previous.forkMessageIndex !== undefined) transcript.splice(previous.forkMessageIndex + 1);
    return this.create({ workspaceId: previous.workspaceId, boxId: randomUUID(), cwd: previous.cwd,
      clientRequestId, clientRequestOperation: clientRequestId === undefined ? undefined : { type: "retry", sourceRunId: id },
      permission: previous.permission, prompt: previous.prompt, model: this.continuationModel(previous),
      primaryRoute: this.continuationRoute(previous), mode: previous.mode, outputSchema: previous.outputSchema,
      reasoningEffort: previous.reasoningEffort, transcript, resumedFrom: previous.resumedFrom,
      newSession: { title: ("重试：" + previous.prompt).slice(0, SESSION_TITLE_LIMIT), parentSessionId: previous.sessionId } });
  }
  sessionMessages(id: string, limit = 50, after?: string) {
    const session = this.index.sessions.get(id);
    if (!session) throw new Error("会话不存在。");
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("Message limit must be 1–200");
    const run = session.headRunId ? this.store.runs.get(session.headRunId) : undefined;
    const cold = run ? this.store.cold.get(run.id) : undefined;
    const messages = cold ? undefined : run?.transcript ?? [];
    const ids = cold?.messageIds ?? messages!.map(message => message.messageId);
    const index = after === undefined ? -1 : ids.indexOf(after);
    if (after !== undefined && index < 0) throw new Error("Message cursor is not on the current session path");
    const data = cold ? this.store.messages.readMessages(cold.refs.slice(index + 1, index + 1 + limit), this.options.runStorageLimits?.maxRecordBytes) : structuredClone(messages!.slice(index + 1, index + 1 + limit));
    if (run && !validRunRecord({ ...this.store.metadata(run), transcript: data })) throw new Error("Invalid stored message page");
    return { data, next: index + 1 + data.length < ids.length ? data.at(-1)?.messageId ?? null : null, headRunId: session.headRunId ?? null };
  }
  sessionMessage(id: string, messageId: string) {
    const session = this.index.sessions.get(id);
    if (!session) throw new Error("会话不存在。");
    const run = session.headRunId ? this.store.runs.get(session.headRunId) : undefined;
    const cold = run ? this.store.cold.get(run.id) : undefined;
    const index = cold?.messageIds.indexOf(messageId) ?? -1;
    const message = cold ? (index < 0 ? undefined : this.store.messages.readMessages([cold.refs[index]], this.options.runStorageLimits?.maxRecordBytes)[0]) : run?.transcript?.find(message => message.messageId === messageId);
    if (!message) throw new Error("Message not found on current session path");
    if (run && !validRunRecord({ ...this.store.metadata(run), transcript: [message] })) throw new Error("Invalid stored message");
    return structuredClone(message);
  }
  async compact(id: string, clientRequestId?: string) {
    const repeated = await this.operationRequest(id, "compact", clientRequestId);
    if (repeated) return repeated;
    if (!this.options.supportsCompaction) throw new Error("Runtime does not support compaction");
    const previous = this.get(id);
    if (activeRun(previous.status) || !previous.transcript?.length)
      throw new Error("Compaction requires a terminal run with saved context");
    if (previous.steering?.some(instruction => instruction.status === "queued"))
      throw new Error("Resume queued instructions before compacting");
    return this.create({
      clientRequestId, clientRequestOperation: clientRequestId === undefined ? undefined : { type: "compact", sourceRunId: id },
      workspaceId: previous.workspaceId, boxId: previous.boxId, cwd: previous.cwd,
      permission: previous.permission, mode: previous.mode === "plan" ? "plan" : undefined,
      prompt: "Compact saved context", compactOnly: true, transcript: previous.transcript, resumedFrom: previous.id,
      outputSchema: previous.outputSchema,
      reasoningEffort: previous.reasoningEffort,
      model: this.continuationModel(previous),
    });
  }
  async fork(id: string, position: number | string, prompt: string, title?: string, clientRequestId?: string) {
    const repeated = await this.operationRequest(id, "fork", clientRequestId);
    if (repeated) return repeated;
    const messageIndex = typeof position === "string" ? this.get(id).transcript?.findIndex(message => message.messageId === position) ?? -1 : position;
    const previous = this.get(id);
    this.index.assertWritable(previous);
    if (!Number.isSafeInteger(messageIndex) || messageIndex < 0 ||
        !previous.transcript || messageIndex >= previous.transcript.length)
      throw new Error("Invalid transcript fork index");
    if (typeof prompt !== "string" || !prompt.trim()) throw new Error("Fork requires a new instruction");
    const sourceTitle = (previous.sessionId && this.index.sessions.get(previous.sessionId)?.title?.trim()) ||
      previous.title?.trim() || sessionTitleFromPrompt(previous.prompt);
    const forkTitle = title === undefined
      ? ("分叉：" + sourceTitle).slice(0, SESSION_TITLE_LIMIT)
      : cleanSessionTitle(title);
    return this.create({ workspaceId: previous.workspaceId, boxId: randomUUID(), cwd: previous.cwd,
      clientRequestId, clientRequestOperation: clientRequestId === undefined ? undefined : { type: "fork", sourceRunId: id },
      permission: previous.permission, mode: previous.mode === "plan" ? "plan" : undefined, prompt, transcript: previous.transcript.slice(0, messageIndex + 1), resumedFrom: previous.id, forkMessageIndex: messageIndex,
      outputSchema: previous.outputSchema, reasoningEffort: previous.reasoningEffort, model: this.continuationModel(previous),
      newSession: { title: forkTitle, parentSessionId: previous.sessionId, forkMessageId: previous.transcript[messageIndex].messageId } });
  }
  async updatePermission(id: string, permission: unknown) {
    if (permission !== "ask" && permission !== "workspace" && permission !== "full")
      throw new Error("运行权限必须为 ask、workspace 或 full。");
    return withFileLock("permission:" + id, async () => {
      const run = this.store.runs.get(id);
      const live = this.live.get(id);
      if (run) this.index.assertWritable(run);
      if (this.closing || this.store.storageFailed || !this.options.supportsPermissionUpdates ||
          !run || !activeRun(run.status) || this.cancelling.has(id) || run.delegatedFrom ||
          run.compactOnly || run.goal || (run.status !== "queued" && (!live || live.controller.signal.aborted)))
        throw new Error("此运行当前不支持修改权限。");
      const previousPermission = run.permission;
      if (permission === previousPermission) return { id, permission };
      // Tightening applies immediately. A relaxation must be durable before tools use it.
      if (previousPermission === "ask") this.pendingPermissionRelaxations.add(id);
      run.permission = permission;
      try {
        await this.record(run, { type: "activity", label: "运行权限已修改",
          detail: previousPermission + " → " + permission, status: "done" });
      } catch (error) {
        run.permission = previousPermission;
        throw error;
      } finally {
        this.pendingPermissionRelaxations.delete(id);
      }
      return { id, permission };
    });
  }
  async steer(id: string, text: string) {
    return withFileLock("steering:" + id, () => this.enqueueSteering(id, text));
  }
  private async enqueueSteering(id: string, text: string) {
    const run = this.store.runs.get(id),
      live = this.live.get(id);
    if (run) this.index.assertWritable(run);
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
          await this.store.persist(run);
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
      const run = this.store.runs.get(id);
      const instruction = run?.steering?.find(entry => entry.id === instructionId);
      if (!run || !instruction || instruction.status !== "queued")
        throw new Error("Instruction is no longer queued");
      const runtime = this.live.get(id)?.runtime;
      if (activeRun(run.status) && !runtime?.withdrawSteering?.(instructionId))
        throw new Error("Instruction is already being delivered or runtime cannot withdraw it");
      instruction.status = "withdrawn";
      if (activeRun(run.status))
        await this.record(run, { type: "activity", label: "补充指令已撤回 · " + instructionId, detail: "指令不会继续交付。", status: "done" });
      else await this.store.persist(run);
      return { ...instruction };
    });
  }
  /** The only place a run's status changes after creation; each change enters the event log. */
  private transition(run: HarnessRun, to: RunStatus, reason?: string, durable = true) {
    if (run.status === to) return Promise.resolve();
    const from = run.status;
    run.status = to;
    const event: HostEvent = reason === undefined ? { type: "state", from, to } : { type: "state", from, to, reason };
    if (!durable) {
      this.append(run, event);
      return Promise.resolve();
    }
    return this.record(run, event);
  }
  private append(run: HarnessRun, event: HostEvent) {
    const row = { seq: run.events.length + 1, time: Date.now(), event };
    run.events.push(row);
    run.updatedAt = row.time;
    return row;
  }
  private record(run: HarnessRun, event: HostEvent) {
    const row = this.append(run, event);
    return this.store.persist(run).then(() => {
      if (run.sessionId) this.index.wake(run.sessionId);
      for (const listener of this.listeners.get(run.id) ?? []) listener(row);
    });
  }
  private drain() {
    if (this.closing || this.store.storageFailed) return;
    for (const run of [...this.store.runs.values()].sort(
      (a, b) => a.createdAt - b.createdAt,
    )) {
      if (run.status !== "queued" || this.cancelling.has(run.id) || this.admitting.has(run.id)) continue;
      const childSlots = [...this.live.keys()].filter(id => this.store.runs.get(id)?.delegatedFrom).length;
      if (run.delegatedFrom ? childSlots >= 2 : this.live.size - childSlots >= (this.options.maxConcurrentRuns ?? 3)) continue;
      void this.transition(run, "running").catch(() => {});
      let runtime: Runtime;
      try {
        runtime = this.factory(
          {
            ...this.options,
            executionPolicy: { ...this.options.executionPolicy, osSandbox: false, toolPolicy: this.effectiveToolPolicy(run.primaryRoute),
              mode: this.options.executionPolicy?.mode === "plan" || run.mode === "plan" ? "plan" : "execute" },
            cwd: run.cwd,
            permission: run.permission,
            currentPermission: () => this.pendingPermissionRelaxations.has(run.id) ? "ask" : run.permission,
            sessionId: run.sessionId ?? run.id,
            runId: run.id,
            history: run.transcript,
            historyRunId: run.resumedFrom,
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
            identifyMessages(messages, run.id, run.createdAt, run.transcript ?? []);
            run.transcript = structuredClone(messages);
            const delivered = new Set(
              messages.map((message) => message.instructionId).filter(Boolean),
            );
            for (const instruction of run.steering ?? [])
              if (delivered.has(instruction.id))
                instruction.status = "delivered";
            await this.store.persist(run);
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
    const timeoutMs = this.options.runTimeoutMs ?? (run.delegatedFrom || run.goal ? 1800000 : undefined);
    const timer = timeoutMs === undefined ? undefined : setTimeout(
      () => controller.abort(new Error("运行已达到配置的时限，已停止。")),
      timeoutMs,
    );
    let failure = false;
    let terminal: HarnessRun["status"] = "completed";
    try {
      await this.store.persist(run);
      await runtime.run(
        run.prompt,
        (event) => {
          if (event.type === "done") return;
          if (event.type === "error") failure = true;
          void this.record(run, event).catch(() =>
            controller.abort(new Error("运行记录保存失败，已停止执行。")),
          );
          if (event.type === "request" && event.request.status === "pending" && activeRun(run.status))
            void this.transition(run, "waiting").catch(() =>
              controller.abort(new Error("运行记录保存失败，已停止执行。")),
            );
        },
        controller.signal,
      );
      controller.signal.throwIfAborted();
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
      if (timer !== undefined) clearTimeout(timer);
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
      try {
        // Both rows share one write: a visible terminal status always has its done tail.
        const transitioned = this.transition(run, this.store.storageFailed ? "failed" : terminal);
        await Promise.all([transitioned, this.record(run, { type: "done" })]);
      } catch {
        // Storage is failing: keep the in-memory tail terminal and reported, not saved.
        if (run.events.at(-1)?.event.type === "done") run.events.pop();
        this.transition(run, "failed", undefined, false);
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
      run = this.store.runs.get(id),
      request = this.requests(id).find((r) => r.id === requestId);
    if (run) this.index.assertWritable(run);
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
      await this.transition(run, this.requests(id).length ? "waiting" : "running");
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
    const run = this.store.runs.get(id);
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
        await this.transition(run, "stopped", "用户已取消排队");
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
    await this.store.flush();
    await this.index.flush();
  }
  sessionEventBatch(id: string, after?: string, limit = 200) {
    if (!this.index.sessions.has(id)) throw new Error("会话不存在。");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error("Invalid event limit");
    const runs = this.index.runsOf(id).filter(run => !this.admitting.has(run.id))
      .sort((a, b) => (a.sessionOrder ?? 1) - (b.sessionOrder ?? 1));
    let position = 0, sequence = -1;
    if (after) {
      let cursor: { runId: string; seq: number };
      try { cursor = JSON.parse(Buffer.from(after, "base64url").toString()); }
      catch { throw new Error("Invalid session cursor"); }
      position = runs.findIndex(run => run.id === cursor?.runId);
      if (position < 0 || !Number.isSafeInteger(cursor.seq) || cursor.seq < 0 || cursor.seq > (this.store.durableSequences.get(cursor.runId) ?? 0)) throw new Error("Invalid session cursor");
      sequence = cursor.seq;
    }
    const data: { cursor: string; runId: string; seq: number; time: number; event: HostEvent }[] = [];
    const append = (run: HarnessRun, seq: number, time: number, event: HostEvent) => {
      data.push({ cursor: Buffer.from(JSON.stringify({ runId: run.id, seq })).toString("base64url"), runId: run.id, seq, time, event });
    };
    for (; position < runs.length && data.length < limit; position++) {
      const run = runs[position];
      if (sequence < 0) append(run, 0, run.createdAt, { type: "run", id: run.id });
      const durable = this.store.durableSequences.get(run.id) ?? 0;
      if (this.store.storageFailed && durable < run.events.length && sequence >= durable) throw new Error("Session event persistence failed");
      for (const row of run.events) {
        if (data.length >= limit) break;
        if (row.seq > sequence && row.seq <= durable) append(run, row.seq, row.time, row.event);
      }
      if (data.length >= limit || activeRun(run.status) || durable < run.events.length) break;
      sequence = -1;
    }
    return { data, next: data.at(-1)?.cursor ?? after ?? null, headRunId: this.index.sessions.get(id)!.headRunId ?? null };
  }
}
