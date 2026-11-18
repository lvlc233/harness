import { identifyMessages } from "./session-messages";
import { mkdir, open, readFile, readdir, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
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
  type HarnessSession,
  type RunEvent,
} from "../src/domain/harness";
import type { HostEvent, RequestCard } from "../src/domain/protocol";
import { PublicRuntimeError } from "./runtime-contract";
import { validRunRecord } from "./run-record";
import { atomicFileWrite } from "./atomic-file";
import { MessageStore } from "./message-store";
import { runMetadata } from "./run-metadata";
import { auditTranscript } from "../src/domain/run-audit";
import { runStats } from "../src/domain/run-stats";
import { goalBudget } from "./harness-goals";
import { withFileLock } from "./kernel/file-locks";
import { validateOutputSchema } from "./kernel/tool-schema";
import { readStoredRun, RunStorageQuota, type RunStorageIssue } from "./run-storage";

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

const SESSION_TITLE_LIMIT = 200;
function sessionTitleFromPrompt(prompt: string) {
  return prompt.trim().slice(0, 40) || "新会话";
}
function cleanSessionTitle(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.length > SESSION_TITLE_LIMIT)
    throw new Error("会话标题需为1至200字符。");
  return value.trim();
}
function validSessionRecord(value: unknown): value is HarnessSession {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const session = value as Partial<HarnessSession>;
  return (
    typeof session.id === "string" && /^[a-f\d-]{36}$/.test(session.id) &&
    typeof session.workspaceId === "string" &&
    session.workspaceId.length > 0 && session.workspaceId.length <= 256 &&
    typeof session.title === "string" &&
    session.title.trim().length > 0 && session.title.length <= SESSION_TITLE_LIMIT &&
    typeof session.createdAt === "number" &&
    Number.isFinite(session.createdAt) && session.createdAt >= 0 &&
    typeof session.updatedAt === "number" &&
    Number.isFinite(session.updatedAt) && session.updatedAt >= 0 &&
    typeof session.archived === "boolean" &&
    (session.archivedAt === undefined ||
      (typeof session.archivedAt === "number" && Number.isFinite(session.archivedAt) &&
        session.archivedAt >= 0)) &&
    typeof session.pinned === "boolean"
  );
}

type RunCreateInput = Pick<
  HarnessRun,
  "workspaceId" | "boxId" | "prompt" | "cwd" | "permission"
> &
  Pick<HarnessRun, "transcript" | "resumedFrom" | "forkMessageIndex" | "mode" | "compactOnly" | "goal" | "delegatedFrom" | "delegationRole" | "delegationBudget" | "outputSchema" | "reasoningEffort"> &
  { clientRequestId?: string; clientRequestOperation?: HarnessRun["clientRequestOperation"]; expectedHeadRunId?: string | null; model?: string; primaryRoute?: string; sessionId?: string; newSession?: { title?: string; parentSessionId?: string; forkMessageId?: string } };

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
  private sessions = new Map<string, HarnessSession>();
  private sessionsFile: string;
  private sessionSaving: Promise<void> = Promise.resolve();
  private saving: Promise<void> = Promise.resolve();
  private pendingSaves = new Map<string, Promise<void>>();
  private durableSequences = new Map<string, number>();
  private closing = false;
  private storageFailed = false;
  private pendingPermissionRelaxations = new Set<string>();
  private storageIssues: RunStorageIssue[] = [];
  private loadedSessionIds = new Set<string>();
  private quota: RunStorageQuota;
  private messages: MessageStore;
  private coldRuns = new Map<string, { refs: string[]; messageIds: string[] }>();
  private sessionListeners = new Map<string, Set<() => void>>();
  private attachColdTranscript(run: HarnessRun) {
    Object.defineProperty(run, "transcript", {
      enumerable: true, configurable: true,
      get: () => {
        const cold = this.coldRuns.get(run.id)!;
        try {
          const transcript = this.messages.readMessages(cold.refs, this.options.runStorageLimits?.maxRecordBytes);
          const restored = { ...this.metadata(run), transcript };
          if (!validRunRecord(restored)) throw new Error("Invalid stored transcript");
          this.quota.assertRecord(JSON.stringify(restored));
          this.coldRuns.delete(run.id);
          Object.defineProperty(run, "transcript", { value: transcript, writable: true, enumerable: true, configurable: true });
          return transcript;
        } catch (error) {
          this.storageIssues.push({ file: run.id + ".json", runId: run.id, sessionId: run.sessionId, reason: "Stored transcript is unavailable or damaged" });
          throw error;
        }
      },
    });
  }
  private metadata(run: HarnessRun) {
    const descriptors = Object.getOwnPropertyDescriptors(run);
    delete descriptors.transcript;
    return Object.defineProperties({}, descriptors) as HarnessRun;
  }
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
    this.sessionsFile = resolve(storageDirectory, "sessions.json");
    this.quota = new RunStorageQuota(directory, options.runStorageLimits);
    this.messages = new MessageStore(directory, this.quota);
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
    await this.quota.initialize();
    await this.recoverSessionTransaction();
    const loaded: HarnessRun[] = [];
    const changed = new Set<HarnessRun>();
    for (const name of await readdir(this.directory)) {
      if (!/^[a-f\d-]{36}\.json$/.test(name)) continue;
      const stored = await readStoredRun(this.directory, name, this.options.runStorageLimits?.maxRecordBytes, true);
      if ("issue" in stored) { this.storageIssues.push(stored.issue); continue; }
      const value = stored.run;
      if (stored.refs && stored.messageIds) this.coldRuns.set(value.id, { refs: stored.refs, messageIds: stored.messageIds });
      this.durableSequences.set(value.id, value.events.length);
      if (value.schemaVersion !== 1) changed.add(value);
      value.schemaVersion = 1;
      if (["queued", "running", "waiting"].includes(value.status)) {
        changed.add(value);
        value.status = "interrupted";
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
      loaded.push(value);
    }
    await this.loadSessions();
    for (const run of loaded) if (!run.sessionId) changed.add(run);
    this.migrateSessions(loaded);
    for (const run of loaded) if (this.coldRuns.has(run.id)) this.attachColdTranscript(run);
    const identified = new Set<string>();
    const identify = (run: HarnessRun) => {
      if (identified.has(run.id)) return;
      identified.add(run.id);
      const parent = run.resumedFrom ? this.runs.get(run.resumedFrom) : undefined;
      if (parent) identify(parent);
      if (!this.coldRuns.has(run.id) && run.transcript && identifyMessages(run.transcript, run.id, run.createdAt, parent?.transcript ?? [])) changed.add(run);
    };
    for (const run of loaded) identify(run);
    for (const session of this.sessions.values()) {
      let order = 0;
      for (const run of this.sessionRuns(session.id)) {
        if (run.sessionOrder === undefined) { run.sessionOrder = ++order; changed.add(run); }
        else order = Math.max(order, run.sessionOrder);
      }
      if (!session.headRunId && this.sessionRuns(session.id).length) {
        const chain = this.sessionRuns(session.id);
        const parents = new Set(chain.map(run => run.resumedFrom).filter(Boolean));
        session.headRunId = (chain.filter(run => !parents.has(run.id)).at(-1) ?? chain.at(-1))!.id;
        this.sessionsDirty = true;
      }
    }
    this.loadedSessionIds = new Set(this.sessions.keys());
    for (const run of changed) {
      if (this.coldRuns.has(run.id)) {
        try { void run.transcript; }
        catch { this.runs.delete(run.id); continue; }
      }
      await this.persist(run);
    }
    if (this.sessionsDirty) await this.persistSessions();
    this.drain();
  }
  private sessionsDirty = false;
  private async recoverSessionTransaction() {
    const journal = this.sessionsFile + ".transaction";
    let value: { schemaVersion: number; runs: HarnessRun[]; deleted: string[]; sessions: HarnessSession[] };
    try { value = JSON.parse(await readFile(journal, "utf8")); }
    catch (error: any) { if (error.code === "ENOENT") return; throw error; }
    if (value.schemaVersion !== 1 || !Array.isArray(value.runs) || !value.runs.every(validRunRecord) ||
        !Array.isArray(value.deleted) || !value.deleted.every(id => typeof id === "string" && /^[a-f\d-]{36}$/.test(id)) ||
        !Array.isArray(value.sessions) || !value.sessions.every(validSessionRecord))
      throw new Error("Invalid session transaction record");
    for (const run of value.runs) {
      const snapshot = JSON.stringify(await this.messages.encode(run, false)), name = run.id + ".json";
      await atomicFileWrite(resolve(this.directory, name), snapshot);
      this.quota.published(name, snapshot);
      this.messages.published(run.id);
    }
    for (const id of value.deleted) {
      await rm(resolve(this.directory, id + ".json"), { force: true });
      this.quota.deleted(id + ".json");
    }
    await atomicFileWrite(this.sessionsFile, JSON.stringify({ schemaVersion: 1, sessions: value.sessions }));
    await rm(journal, { force: true });
    if (value.deleted.length) await this.messages.collectUnreferenced();
    if (process.platform !== "win32") {
      const folder = await open(dirname(journal), "r");
      try { await folder.sync(); } finally { await folder.close(); }
    }
  }
  /** Metadata-only redo. Recovery never invokes a model or replays a tool. */
  private async commitSessionTransaction(runs: HarnessRun[], deleted: string[]) {
    const task = this.saving.then(async () => {
      await this.sessionSaving;
      const records = [];
      for (const run of runs) {
        this.quota.assertRecord(JSON.stringify(run));
        records.push({ name: run.id + ".json", text: JSON.stringify(await this.messages.encode(run)) });
      }
      this.quota.assertBatch(records, deleted.map(id => id + ".json"));
      await atomicFileWrite(this.sessionsFile + ".transaction", JSON.stringify({
        schemaVersion: 1, runs, deleted, sessions: [...this.sessions.values()],
      }));
      await this.recoverSessionTransaction();
      for (const run of runs) this.durableSequences.set(run.id, run.events.length);
    }).catch(error => {
      this.storageFailed = true;
      for (const live of this.live.values()) live.controller.abort(new Error("Session transaction failed"));
      throw error;
    });
    this.saving = task.catch(() => {});
    await task;
  }
  private async loadSessions() {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.sessionsFile, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
          (parsed as { schemaVersion?: unknown }).schemaVersion !== 1 ||
          !Array.isArray((parsed as { sessions?: unknown }).sessions) ||
          !(parsed as { sessions: unknown[] }).sessions.every(validSessionRecord))
        throw new Error("会话索引损坏，请保留记录并检查备份。");
      for (const session of (parsed as { sessions: HarnessSession[] }).sessions)
        this.sessions.set(session.id, structuredClone(session));
    } catch (error: any) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  /** Backfill run.sessionId from the resumedFrom chain; a chain root becomes its session id. */
  private migrateSessions(loaded: HarnessRun[]) {
    const chains = new Map<string, HarnessRun[]>();
    for (const run of loaded) {
      if (!run.sessionId) {
        run.sessionId = this.chainRoot(run).id;
        this.sessionsDirty = true;
      }
      const chain = chains.get(run.sessionId) ?? [];
      chain.push(run);
      chains.set(run.sessionId, chain);
    }
    for (const [id, chain] of chains) {
      if (this.sessions.has(id)) continue;
      const ordered = [...chain].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      const root = ordered[0];
      const titled = [...ordered].reverse().find(run => run.title?.trim());
      this.sessions.set(id, {
        id,
        workspaceId: root.workspaceId,
        title: titled?.title?.trim() || sessionTitleFromPrompt(root.prompt),
        createdAt: root.createdAt,
        updatedAt: ordered.reduce((latest, run) => Math.max(latest, run.updatedAt), root.updatedAt),
        archived: false,
        pinned: false,
      });
      this.sessionsDirty = true;
    }
  }
  private chainRoot(run: HarnessRun) {
    const seen = new Set([run.id]);
    let current = run;
    while (current.resumedFrom && !seen.has(current.resumedFrom)) {
      const parent = this.runs.get(current.resumedFrom);
      if (!parent || parent.workspaceId !== run.workspaceId) break;
      seen.add(parent.id);
      current = parent;
    }
    return current;
  }
  list(workspaceId?: string, sessionId?: string) {
    return [...this.runs.values()]
      .filter((r) => !workspaceId || r.workspaceId === workspaceId)
      .filter((r) => !sessionId || r.sessionId === sessionId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(value => this.metadata(value))
      .map(({ prompt, events, ...run }) => ({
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
  listSessions(workspaceId?: string, includeArchived = false) {
    return [...this.sessions.values()]
      .filter(session => !workspaceId || session.workspaceId === workspaceId)
      .filter(session => includeArchived || !session.archived)
      .map(session => this.sessionSummary(session))
      .sort((a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        b.updatedAt - a.updatedAt ||
        b.createdAt - a.createdAt);
  }
  async createSession(input: { workspaceId: string; title?: string }) {
    return withFileLock(this.sessionsFile, async () => {
      if (this.closing || this.storageFailed)
        throw new Error("服务正在关闭或会话记录无法保存，暂不创建会话。");
      if (typeof input.workspaceId !== "string" || !input.workspaceId.trim() ||
          input.workspaceId.length > 256)
        throw new Error("缺少有效的工作区标识。");
      const title = input.title === undefined ? "新会话" : cleanSessionTitle(input.title);
      const now = Date.now();
      const session: HarnessSession = {
        id: randomUUID(),
        workspaceId: input.workspaceId.trim(),
        title,
        createdAt: now,
        updatedAt: now,
        archived: false,
        pinned: false,
      };
      this.sessions.set(session.id, session);
      try {
        await this.persistSessions();
      } catch (error) {
        this.sessions.delete(session.id);
        throw error;
      }
      return this.sessionDetail(session.id);
    });
  }
  getSession(id: string) {
    return this.sessionDetail(id);
  }
  async updateSession(id: string, patch: { title?: unknown; pinned?: unknown }) {
    return withFileLock(this.sessionsFile, async () => {
      if (this.closing || this.storageFailed)
        throw new Error("服务正在关闭或会话记录无法保存，暂不更新会话。");
      const stored = this.sessions.get(id);
      const session = stored && structuredClone(stored);
      if (!session) throw new Error("会话不存在。");
      if (session.archived) throw new Error("会话已删除，请先恢复会话再修改。");
      if (patch.title === undefined && patch.pinned === undefined)
        throw new Error("会话更新需要标题或固定状态。");
      if (patch.pinned !== undefined && typeof patch.pinned !== "boolean")
        throw new Error("固定状态必须为布尔值。");
      if (patch.title !== undefined) session.title = cleanSessionTitle(patch.title);
      if (patch.pinned !== undefined) session.pinned = patch.pinned;
      session.updatedAt = Date.now();
      await this.persistSessions(session);
      this.sessions.set(id, session);
      return this.sessionDetail(id);
    });
  }
  async archiveSession(id: string) {
    return withFileLock(this.sessionsFile, async () => {
      if (this.closing || this.storageFailed)
        throw new Error("服务正在关闭或会话记录无法保存，暂不删除会话。");
      const stored = this.sessions.get(id);
      const session = stored && structuredClone(stored);
      if (!session) throw new Error("会话不存在。");
      if (this.sessionRuns(id).some(run => activeRun(run.status)))
        throw new Error("会话中有正在执行的运行，请先停止运行再删除。");
      if (session.archived) return this.sessionSummary(session);
      session.archived = true;
      session.archivedAt = Date.now();
      session.updatedAt = session.archivedAt;
      await this.persistSessions(session);
      this.sessions.set(id, session);
      return this.sessionSummary(session);
    });
  }
  async restoreSession(id: string) {
    return withFileLock(this.sessionsFile, async () => {
      if (this.closing || this.storageFailed)
        throw new Error("服务正在关闭或会话记录无法保存，暂不恢复会话。");
      const stored = this.sessions.get(id);
      const session = stored && structuredClone(stored);
      if (!session) throw new Error("会话不存在。");
      if (!session.archived) return this.sessionDetail(id);
      delete session.archivedAt;
      session.archived = false;
      session.updatedAt = Date.now();
      await this.persistSessions(session);
      this.sessions.set(id, session);
      return this.sessionDetail(id);
    });
  }
  async purgeSession(id: string) {
    return withFileLock(this.sessionsFile, async () => {
      if (this.closing || this.storageFailed)
        throw new Error("服务正在关闭或会话记录无法保存，暂不删除会话。");
      const session = this.sessions.get(id);
      if (!session) throw new Error("会话不存在。");
      const chain = this.sessionRuns(id);
      if (chain.some(run => activeRun(run.status)))
        throw new Error("会话中有正在执行的运行，请先停止运行再删除。");
      this.sessions.delete(id);
      try { await this.commitSessionTransaction([], chain.map(run => run.id)); }
      catch (error) { this.sessions.set(id, session); throw error; }
      for (const run of chain) {
        this.runs.delete(run.id);
        this.coldRuns.delete(run.id);
        this.listeners.delete(run.id);
      }
      this.wakeSession(id);
      return { id, deleted: true as const, runIds: chain.map(run => run.id) };
    });
  }
  private sessionRuns(sessionId: string) {
    return [...this.runs.values()]
      .filter(run => run.sessionId === sessionId)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }
  private sessionSummary(session: HarnessSession) {
    const chain = this.sessionRuns(session.id);
    return {
      ...structuredClone(session),
      runCount: chain.length,
      latestRunId: session.headRunId ?? null,
      active: chain.some(run => activeRun(run.status)),
    };
  }
  private sessionDetail(id: string) {
    const session = this.sessions.get(id);
    if (!session) throw new Error("会话不存在。");
    return { ...this.sessionSummary(session), runIds: this.sessionRuns(id).map(run => run.id) };
  }
  private assertSessionWritable(run: HarnessRun) {
    this.assertSessionStorageHealthy(run.sessionId);
    if (!run.sessionId) return;
    if (this.sessions.get(run.sessionId)?.archived)
      throw new Error("会话已删除，请先恢复会话再继续。");
  }
  getStorageIssues() { return structuredClone(this.storageIssues); }
  private assertSessionStorageHealthy(sessionId?: string) {
    if (sessionId && this.storageIssues.some(issue => issue.sessionId === sessionId ||
      (!issue.sessionId && this.loadedSessionIds.has(sessionId))))
      throw new Error("会话包含无法确认的损坏历史，请查看 status.storageIssues，修复记录后重启。");
  }
  private persistSessions(replacement?: HarnessSession) {
    const text = JSON.stringify({
      schemaVersion: 1,
      sessions: [...this.sessions.values()].filter(session => session.id !== replacement?.id)
        .concat(replacement ? [replacement] : []).sort((a, b) =>
        a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
    });
    const task = this.sessionSaving.then(async () => {
      await atomicFileWrite(this.sessionsFile, text);
    });
    this.sessionSaving = task.catch(() => {});
    return task.catch(error => {
      this.storageFailed = true;
      for (const live of this.live.values())
        live.controller.abort(new Error("会话记录保存失败，执行已停止。"));
      throw error;
    });
  }
  get(id: string) {
    const run = this.runs.get(id);
    if (!run) throw new Error("运行不存在。");
    return structuredClone(run);
  }
  eventBatch(id: string, after: number, limit = 64) {
    const run = this.runs.get(id);
    if (!run) throw new Error("运行不存在。");
    const durable = this.durableSequences.get(id) ?? 0;
    if (this.storageFailed && !activeRun(run.status) && after >= durable && durable < run.events.length)
      throw new Error("运行记录保存失败，事件流已中断；请查询运行状态核对未落盘结果。");
    return {
      events: structuredClone(run.events.slice(after, Math.min(durable, after + limit))),
      terminal: !activeRun(run.status) && run.events.at(-1)?.event.type === "done" &&
        durable === run.events.length,
    };
  }
  async importRecord(input: unknown) {
    return withFileLock(this.sessionsFile, () => this.admitImport(input));
  }
  private async admitImport(input: unknown) {
    if (this.closing || this.storageFailed) throw new Error("Storage unavailable");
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
    this.sessions.set(session.id, session);
    try { await this.commitSessionTransaction([run], []); }
    catch (error) { this.sessions.delete(session.id); throw error; }
    this.runs.set(run.id, run);
    this.wakeSession(session.id);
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
  async create(input: RunCreateInput, signal?: AbortSignal) {
    signal?.throwIfAborted();
    // Session assignment and creation must not race with rename, archive or restore.
    return withFileLock(this.sessionsFile, async () => {
      const previous = this.findClientRequest(input);
      if (previous) return previous;
      if (input.expectedHeadRunId !== undefined) {
        if (!input.sessionId || (input.expectedHeadRunId !== null &&
            (typeof input.expectedHeadRunId !== "string" || !/^[a-f\d-]{36}$/.test(input.expectedHeadRunId))))
          throw new Error("expectedHeadRunId requires a session and a run UUID or null");
        const session = this.sessions.get(input.sessionId);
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
    const previous = [...this.runs.values()].find(run => run.workspaceId === input.workspaceId && run.clientRequestId === input.clientRequestId);
    if (!previous) return;
    this.assertSessionWritable(previous);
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
    return withFileLock(this.sessionsFile, async () => {
      const source = this.runs.get(id);
      if (!source) throw new Error("运行不存在。");
      this.assertSessionWritable(source);
      return this.findClientRequest({ workspaceId: source.workspaceId, boxId: source.boxId,
        clientRequestId, clientRequestOperation: { type, sourceRunId: id } });
    });
  }
  private async admitRun(input: RunCreateInput, signal?: AbortSignal): Promise<HarnessRun> {
    this.assertSessionStorageHealthy(input.sessionId);
    if (input.sessionId && !input.resumedFrom && !input.delegatedFrom && !input.newSession) {
      const session = this.sessions.get(input.sessionId);
      if (!session || session.workspaceId !== input.workspaceId) throw new Error("会话不存在或属于其他工作区。");
      const previous = session.headRunId ? this.runs.get(session.headRunId) : undefined;
      if (session.headRunId && (!previous || previous.sessionId !== session.id)) throw new Error("Session head run is missing or belongs to another session; repair storage before appending");
      if (previous) {
        this.assertSessionWritable(previous);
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
    const source = input.resumedFrom ? this.runs.get(input.resumedFrom) : undefined;
    if (input.compactOnly && source?.sessionId && this.sessions.get(source.sessionId)?.headRunId !== source.id)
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
    const id = randomUUID();
    let sessionId = input.sessionId;
    let session = sessionId === undefined ? undefined : this.sessions.get(sessionId);
    if (session) session = structuredClone(session);
    const newSessionTitle = newSession?.title === undefined ? undefined : cleanSessionTitle(newSession.title);
    if (sessionId !== undefined) {
      if (!session) throw new Error("会话不存在。");
      if (session.workspaceId !== input.workspaceId) throw new Error("会话属于其他工作区。");
      if (session.archived) throw new Error("会话已删除，请先恢复会话再继续。");
      // A session created before its first message takes the prompt as its title.
      if (!newSession && session.title === "新会话" && !this.sessionRuns(session.id).length)
        session.title = sessionTitleFromPrompt(input.prompt);
    } else if (!newSession && source?.sessionId) {
      sessionId = source.sessionId;
      session = this.sessions.get(sessionId);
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
    if ([...this.runs.values()].some(run => run.sessionId === sessionId && activeRun(run.status)))
      throw new Error("此会话已有未结束的运行。");
    const createdSession = !this.sessions.has(sessionId);
    const previousSession = this.sessions.get(sessionId);
    const run: HarnessRun = {
      ...fields,
      ...(input.clientRequestId !== undefined && { clientRequestSessionId: input.sessionId }),
      sessionId,
      sessionOrder: Math.max(0, ...this.sessionRuns(sessionId).map(run => run.sessionOrder ?? 0)) + 1,
      ...(routeName !== undefined && { primaryRoute: routeName }),
      mode,
      schemaVersion: 1,
      metadata,
      id,
      model: route?.model ?? selectedModel ?? (input.delegatedFrom ? this.options.delegationModel : undefined) ?? this.options.model,
      status: "queued",
      createdAt: now,
      updatedAt: now,
      events: [],
      capabilities: { steering: !input.compactOnly && !input.delegatedFrom && (this.options.supportsSteering ?? false) },
    };
    this.admitting.add(run.id);
    let committed = false;
    try {
      this.sessions.set(session.id, session);
      this.runs.set(run.id, run);
      session.updatedAt = now;
      session.headRunId = run.id;
      await this.commitSessionTransaction([run], []);
      committed = true;
      if (signal?.aborted) {
        await this.cancel(run.id);
        signal.throwIfAborted();
      }
    } catch (error) {
      if (!committed) {
        this.runs.delete(run.id);
        if (previousSession) this.sessions.set(previousSession.id, previousSession);
        else if (createdSession && this.sessions.get(session.id) === session) this.sessions.delete(session.id);
      }
      throw error;
    } finally {
      this.admitting.delete(run.id);
      if (committed) this.wakeSession(sessionId);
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
    const sessionId = run.sessionId;
    if (sessionId && this.storageIssues.some(issue => issue.sessionId === sessionId ||
      (!issue.sessionId && this.loadedSessionIds.has(sessionId))))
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
    const archived = !!source.sessionId && this.sessions.get(source.sessionId)?.archived === true;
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
    this.assertSessionWritable(previous);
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
      ...(previous.sessionId && this.sessions.get(previous.sessionId)?.headRunId !== previous.id
        ? { boxId: randomUUID(), newSession: { title: ("续接：" + this.sessions.get(previous.sessionId)!.title).slice(0, 200), parentSessionId: previous.sessionId } } : {}),

    });
  }
  async retry(id: string, clientRequestId?: string) {
    const repeated = await this.operationRequest(id, "retry", clientRequestId);
    if (repeated) return repeated;
    const previous = this.get(id);
    this.assertSessionWritable(previous);
    if (activeRun(previous.status)) throw new Error("请先结束原运行。");
    const blocked = this.continuationBlocker(previous);
    if (blocked) throw new Error(blocked);
    const parent = previous.resumedFrom ? this.runs.get(previous.resumedFrom) : undefined;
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
    const session = this.sessions.get(id);
    if (!session) throw new Error("会话不存在。");
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("Message limit must be 1–200");
    const run = session.headRunId ? this.runs.get(session.headRunId) : undefined;
    const cold = run ? this.coldRuns.get(run.id) : undefined;
    const messages = cold ? undefined : run?.transcript ?? [];
    const ids = cold?.messageIds ?? messages!.map(message => message.messageId);
    const index = after === undefined ? -1 : ids.indexOf(after);
    if (after !== undefined && index < 0) throw new Error("Message cursor is not on the current session path");
    const data = cold ? this.messages.readMessages(cold.refs.slice(index + 1, index + 1 + limit), this.options.runStorageLimits?.maxRecordBytes) : structuredClone(messages!.slice(index + 1, index + 1 + limit));
    if (run && !validRunRecord({ ...this.metadata(run), transcript: data })) throw new Error("Invalid stored message page");
    return { data, next: index + 1 + data.length < ids.length ? data.at(-1)?.messageId ?? null : null, headRunId: session.headRunId ?? null };
  }
  sessionMessage(id: string, messageId: string) {
    const session = this.sessions.get(id);
    if (!session) throw new Error("会话不存在。");
    const run = session.headRunId ? this.runs.get(session.headRunId) : undefined;
    const cold = run ? this.coldRuns.get(run.id) : undefined;
    const index = cold?.messageIds.indexOf(messageId) ?? -1;
    const message = cold ? (index < 0 ? undefined : this.messages.readMessages([cold.refs[index]], this.options.runStorageLimits?.maxRecordBytes)[0]) : run?.transcript?.find(message => message.messageId === messageId);
    if (!message) throw new Error("Message not found on current session path");
    if (run && !validRunRecord({ ...this.metadata(run), transcript: [message] })) throw new Error("Invalid stored message");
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
    this.assertSessionWritable(previous);
    if (!Number.isSafeInteger(messageIndex) || messageIndex < 0 ||
        !previous.transcript || messageIndex >= previous.transcript.length)
      throw new Error("Invalid transcript fork index");
    if (typeof prompt !== "string" || !prompt.trim()) throw new Error("Fork requires a new instruction");
    const sourceTitle = (previous.sessionId && this.sessions.get(previous.sessionId)?.title?.trim()) ||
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
      const run = this.runs.get(id);
      const live = this.live.get(id);
      if (run) this.assertSessionWritable(run);
      if (this.closing || this.storageFailed || !this.options.supportsPermissionUpdates ||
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
    const run = this.runs.get(id),
      live = this.live.get(id);
    if (run) this.assertSessionWritable(run);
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
  private persist(run: HarnessRun): Promise<void> {
    const pending = this.pendingSaves.get(run.id);
    if (pending) return pending;
    // Calls queued before this writer's turn share its latest snapshot. Once
    // writing starts, later changes get their own turn and durability promise.
    const task = this.saving.then(async () => {
      this.pendingSaves.delete(run.id);
      if (this.storageFailed) throw new Error("运行记录保存失败，执行已停止。");
      const sequence = run.events.length;
      const record = structuredClone(run);
      this.quota.assertRecord(JSON.stringify(record));
      const snapshot = JSON.stringify(await this.messages.encode(record));
      this.quota.assert(run.id + ".json", snapshot);
      await atomicFileWrite(resolve(this.directory, run.id + ".json"), snapshot);
      this.quota.published(run.id + ".json", snapshot);
      this.messages.published(run.id);
      this.durableSequences.set(run.id, sequence);
    }).catch(error => {
      this.storageFailed = true;
      for (const live of this.live.values())
        live.controller.abort(new Error("运行记录保存失败，执行已停止。"));
      throw error;
    });
    this.pendingSaves.set(run.id, task);
    this.saving = task.catch(() => {});
    return task;
  }
  private record(run: HarnessRun, event: HostEvent) {
    const row = { seq: run.events.length + 1, time: Date.now(), event };
    run.events.push(row);
    run.updatedAt = row.time;
    if (event.type === "request" && event.request.status === "pending")
      run.status = "waiting";
    return this.persist(run).then(() => {
      if (run.sessionId) this.wakeSession(run.sessionId);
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
    const timeoutMs = this.options.runTimeoutMs ?? (run.delegatedFrom || run.goal ? 1800000 : undefined);
    const timer = timeoutMs === undefined ? undefined : setTimeout(
      () => controller.abort(new Error("运行已达到配置的时限，已停止。")),
      timeoutMs,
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
    if (run) this.assertSessionWritable(run);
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
    await this.sessionSaving;
  }
  private wakeSession(id: string) {
    for (const wake of this.sessionListeners.get(id) ?? []) wake();
  }
  subscribeSession(id: string, wake: () => void) {
    if (!this.sessions.has(id)) throw new Error("会话不存在。");
    let listeners = this.sessionListeners.get(id);
    if (!listeners) this.sessionListeners.set(id, listeners = new Set());
    listeners.add(wake);
    return () => { listeners!.delete(wake); if (!listeners!.size) this.sessionListeners.delete(id); };
  }
  sessionEventBatch(id: string, after?: string, limit = 200) {
    if (!this.sessions.has(id)) throw new Error("会话不存在。");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error("Invalid event limit");
    const runs = this.sessionRuns(id).filter(run => !this.admitting.has(run.id))
      .sort((a, b) => (a.sessionOrder ?? 1) - (b.sessionOrder ?? 1));
    let position = 0, sequence = -1;
    if (after) {
      let cursor: { runId: string; seq: number };
      try { cursor = JSON.parse(Buffer.from(after, "base64url").toString()); }
      catch { throw new Error("Invalid session cursor"); }
      position = runs.findIndex(run => run.id === cursor?.runId);
      if (position < 0 || !Number.isSafeInteger(cursor.seq) || cursor.seq < 0 || cursor.seq > (this.durableSequences.get(cursor.runId) ?? 0)) throw new Error("Invalid session cursor");
      sequence = cursor.seq;
    }
    const data: { cursor: string; runId: string; seq: number; time: number; event: HostEvent }[] = [];
    const append = (run: HarnessRun, seq: number, time: number, event: HostEvent) => {
      data.push({ cursor: Buffer.from(JSON.stringify({ runId: run.id, seq })).toString("base64url"), runId: run.id, seq, time, event });
    };
    for (; position < runs.length && data.length < limit; position++) {
      const run = runs[position];
      if (sequence < 0) append(run, 0, run.createdAt, { type: "run", id: run.id });
      const durable = this.durableSequences.get(run.id) ?? 0;
      if (this.storageFailed && durable < run.events.length && sequence >= durable) throw new Error("Session event persistence failed");
      for (const row of run.events) {
        if (data.length >= limit) break;
        if (row.seq > sequence && row.seq <= durable) append(run, row.seq, row.time, row.event);
      }
      if (data.length >= limit || activeRun(run.status) || durable < run.events.length) break;
      sequence = -1;
    }
    return { data, next: data.at(-1)?.cursor ?? after ?? null, headRunId: this.sessions.get(id)!.headRunId ?? null };
  }
}
