import { randomUUID } from "node:crypto";
import { open, readFile, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { activeRun, type HarnessRun, type HarnessSession } from "../contract/harness";
import { atomicFileWrite } from "../shared/atomic-file";
import { withFileLock } from "../shared/file-locks";
import { validRunRecord } from "./record";
import type { RunStore } from "./store";

export const SESSION_TITLE_LIMIT = 200;

export function sessionTitleFromPrompt(prompt: string) {
  return prompt.trim().slice(0, 40) || "新会话";
}

export function cleanSessionTitle(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.length > SESSION_TITLE_LIMIT)
    throw new Error("会话标题需为1至200字符。");
  return value.trim();
}

export function validSessionRecord(value: unknown): value is HarnessSession {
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

/**
 * 会话索引：一次会话是若干 Run 的序列，索引单独落盘，事务日志保证 Run 与会话同时生效。
 * 只读写会话结构，运行事实仍归 RunStore。
 */
export class SessionIndex {
  readonly sessions = new Map<string, HarnessSession>();
  loadedIds = new Set<string>();
  dirty = false;
  private listeners = new Map<string, Set<() => void>>();
  private saving: Promise<void> = Promise.resolve();

  constructor(
    readonly file: string,
    private store: RunStore,
    private isClosing: () => boolean,
    /** Detach run-level listeners when a session is purged with its runs. */
    private forgetRuns: (runIds: string[]) => void,
  ) {}

  flush() {
    return this.saving;
  }

  private unavailable(action: string) {
    if (this.isClosing() || this.store.storageFailed)
      throw new Error(`服务正在关闭或会话记录无法保存，暂不${action}会话。`);
  }

  /** Metadata-only redo. Recovery never invokes a model or replays a tool. */
  async recover() {
    const journal = this.file + ".transaction";
    let value: { schemaVersion: number; runs: HarnessRun[]; deleted: string[]; sessions: HarnessSession[] };
    try { value = JSON.parse(await readFile(journal, "utf8")); }
    catch (error: any) { if (error.code === "ENOENT") return; throw error; }
    if (value.schemaVersion !== 1 || !Array.isArray(value.runs) || !value.runs.every(validRunRecord) ||
        !Array.isArray(value.deleted) || !value.deleted.every(id => typeof id === "string" && /^[a-f\d-]{36}$/.test(id)) ||
        !Array.isArray(value.sessions) || !value.sessions.every(validSessionRecord))
      throw new Error("Invalid session transaction record");
    for (const run of value.runs) {
      const snapshot = JSON.stringify(await this.store.messages.encode(run, false)), name = run.id + ".json";
      await atomicFileWrite(resolve(this.store.directory, name), snapshot);
      this.store.quota.published(name, snapshot);
      this.store.messages.published(run.id);
    }
    for (const id of value.deleted) {
      await rm(resolve(this.store.directory, id + ".json"), { force: true });
      this.store.quota.deleted(id + ".json");
    }
    await atomicFileWrite(this.file, JSON.stringify({ schemaVersion: 1, sessions: value.sessions }));
    await rm(journal, { force: true });
    if (value.deleted.length) await this.store.messages.collectUnreferenced();
    if (process.platform !== "win32") {
      const folder = await open(dirname(journal), "r");
      try { await folder.sync(); } finally { await folder.close(); }
    }
  }

  /** Writes run records and the session index as one recoverable unit. */
  async commit(runs: HarnessRun[], deleted: string[]) {
    const task = this.store.flush().then(async () => {
      await this.saving;
      const records = [];
      for (const run of runs) {
        this.store.quota.assertRecord(JSON.stringify(run));
        records.push({ name: run.id + ".json", text: JSON.stringify(await this.store.messages.encode(run)) });
      }
      this.store.quota.assertBatch(records, deleted.map(id => id + ".json"));
      await atomicFileWrite(this.file + ".transaction", JSON.stringify({
        schemaVersion: 1, runs, deleted, sessions: [...this.sessions.values()],
      }));
      await this.recover();
      for (const run of runs) this.store.durableSequences.set(run.id, run.events.length);
    }).catch(error => {
      this.store.fail(new Error("Session transaction failed"));
      throw error;
    });
    this.store.chain(task);
    await task;
  }

  async load() {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.file, "utf8"));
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
  migrate(loaded: HarnessRun[]) {
    const chains = new Map<string, HarnessRun[]>();
    for (const run of loaded) {
      if (!run.sessionId) {
        run.sessionId = this.chainRoot(run).id;
        this.dirty = true;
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
      this.dirty = true;
    }
  }

  private chainRoot(run: HarnessRun) {
    const seen = new Set([run.id]);
    let current = run;
    while (current.resumedFrom && !seen.has(current.resumedFrom)) {
      const parent = this.store.runs.get(current.resumedFrom);
      if (!parent || parent.workspaceId !== run.workspaceId) break;
      seen.add(parent.id);
      current = parent;
    }
    return current;
  }

  runsOf(sessionId: string) {
    return [...this.store.runs.values()]
      .filter(run => run.sessionId === sessionId)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  summary(session: HarnessSession) {
    const chain = this.runsOf(session.id);
    return {
      ...structuredClone(session),
      runCount: chain.length,
      latestRunId: session.headRunId ?? null,
      active: chain.some(run => activeRun(run.status)),
    };
  }

  detail(id: string) {
    const session = this.sessions.get(id);
    if (!session) throw new Error("会话不存在。");
    return { ...this.summary(session), runIds: this.runsOf(id).map(run => run.id) };
  }

  assertWritable(run: HarnessRun) {
    this.assertHealthy(run.sessionId);
    if (!run.sessionId) return;
    if (this.sessions.get(run.sessionId)?.archived)
      throw new Error("会话已删除，请先恢复会话再继续。");
  }

  assertHealthy(sessionId?: string) {
    if (sessionId && this.store.storageIssues.some(issue => issue.sessionId === sessionId ||
      (!issue.sessionId && this.loadedIds.has(sessionId))))
      throw new Error("会话包含无法确认的损坏历史，请查看 status.storageIssues，修复记录后重启。");
  }

  persist(replacement?: HarnessSession) {
    const text = JSON.stringify({
      schemaVersion: 1,
      sessions: [...this.sessions.values()].filter(session => session.id !== replacement?.id)
        .concat(replacement ? [replacement] : []).sort((a, b) =>
        a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
    });
    const task = this.saving.then(async () => {
      await atomicFileWrite(this.file, text);
    });
    this.saving = task.catch(() => {});
    return task.catch(error => {
      this.store.fail(new Error("会话记录保存失败，执行已停止。"));
      throw error;
    });
  }

  async create(input: { workspaceId: string; title?: string }) {
    return withFileLock(this.file, async () => {
      this.unavailable("创建");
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
        await this.persist();
      } catch (error) {
        this.sessions.delete(session.id);
        throw error;
      }
      return this.detail(session.id);
    });
  }

  async update(id: string, patch: { title?: unknown; pinned?: unknown }) {
    return withFileLock(this.file, async () => {
      this.unavailable("更新");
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
      await this.persist(session);
      this.sessions.set(id, session);
      return this.detail(id);
    });
  }

  async archive(id: string) {
    return withFileLock(this.file, async () => {
      this.unavailable("删除");
      const stored = this.sessions.get(id);
      const session = stored && structuredClone(stored);
      if (!session) throw new Error("会话不存在。");
      if (this.runsOf(id).some(run => activeRun(run.status)))
        throw new Error("会话中有正在执行的运行，请先停止运行再删除。");
      if (session.archived) return this.summary(session);
      session.archived = true;
      session.archivedAt = Date.now();
      session.updatedAt = session.archivedAt;
      await this.persist(session);
      this.sessions.set(id, session);
      return this.summary(session);
    });
  }

  async restore(id: string) {
    return withFileLock(this.file, async () => {
      this.unavailable("恢复");
      const stored = this.sessions.get(id);
      const session = stored && structuredClone(stored);
      if (!session) throw new Error("会话不存在。");
      if (!session.archived) return this.detail(id);
      delete session.archivedAt;
      session.archived = false;
      session.updatedAt = Date.now();
      await this.persist(session);
      this.sessions.set(id, session);
      return this.detail(id);
    });
  }

  async purge(id: string) {
    return withFileLock(this.file, async () => {
      this.unavailable("删除");
      const session = this.sessions.get(id);
      if (!session) throw new Error("会话不存在。");
      const chain = this.runsOf(id);
      if (chain.some(run => activeRun(run.status)))
        throw new Error("会话中有正在执行的运行，请先停止运行再删除。");
      this.sessions.delete(id);
      try { await this.commit([], chain.map(run => run.id)); }
      catch (error) { this.sessions.set(id, session); throw error; }
      for (const run of chain) {
        this.store.runs.delete(run.id);
        this.store.cold.delete(run.id);
      }
      this.forgetRuns(chain.map(run => run.id));
      this.wake(id);
      return { id, deleted: true as const, runIds: chain.map(run => run.id) };
    });
  }

  wake(id: string) {
    for (const wake of this.listeners.get(id) ?? []) wake();
  }

  subscribe(id: string, wake: () => void) {
    if (!this.sessions.has(id)) throw new Error("会话不存在。");
    let listeners = this.listeners.get(id);
    if (!listeners) this.listeners.set(id, listeners = new Set());
    listeners.add(wake);
    return () => { listeners!.delete(wake); if (!listeners!.size) this.listeners.delete(id); };
  }
}
