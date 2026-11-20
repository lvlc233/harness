/**
 * 存储这项能力：会话日志。
 *
 * 这里是能力的正面——会话、追加、按顺序读回；怎么存是介质自己的事。
 * 会话日志是唯一真相：其余状态都从它重建。
 */
import { randomUUID } from "node:crypto";
import type { ModelItem } from "../providers/contract";
import type { ModelUsage } from "../providers/model-usage";

/** 日志里能放的东西。模型条目只是其中一种。 */
export type SessionRecord =
  /** 一轮开始了。往后的条目属于这一轮，直到下一条 turn。 */
  | Readonly<{ kind: "turn" }>
  | Readonly<{ kind: "item"; item: ModelItem }>
  | Readonly<{ kind: "usage"; usage: ModelUsage }>
  | Readonly<{ kind: "error"; message: string }>
  /** 这一轮被打断了：不是失败，是有人让它停下。 */
  | Readonly<{ kind: "interrupt" }>
  /** 折叠：seq 不超过 through 的条目，折成这一段。 */
  | Readonly<{ kind: "fold"; through: number; summary: string }>;

type Stamp = Readonly<{
  /** 写入顺序，从 0 开始。 */
  seq: number;
  at: number;
  /** 写这一条时跑的是哪个模式。 */
  mode: string;
}>;

export type SessionEvent =
  | (Stamp & Readonly<{ kind: "turn" }>)
  | (Stamp & Readonly<{ kind: "item"; item: ModelItem }>)
  | (Stamp & Readonly<{ kind: "usage"; usage: ModelUsage }>)
  | (Stamp & Readonly<{ kind: "error"; message: string }>)
  | (Stamp & Readonly<{ kind: "interrupt" }>)
  | (Stamp & Readonly<{ kind: "fold"; through: number; summary: string }>);

/** 只有条目是给模型看的那条线；别的记录不参与请求。 */
export function itemsOf(events: readonly SessionEvent[]): ModelItem[] {
  return events.flatMap(event => event.kind === "item" ? [event.item] : []);
}

/**
 * 最后一条 turn 到底落定没有。
 *
 * 落定 = 之后出现过 agent 的话、出错、或者打断；只有工具调用和工具结果不算。
 * 一轮没落定，就不该再开一轮——这不是锁，是日志自己说的。
 */
export function turnIsOpen(events: readonly SessionEvent[]): boolean {
  let open = false;
  for (const event of events) {
    if (event.kind === "turn") {
      open = true;
      continue;
    }
    if (!open) continue;
    if (event.kind === "error" || event.kind === "interrupt") {
      open = false;
      continue;
    }
    if (event.kind === "item" && event.item.kind === "text" && event.item.from === "agent") open = false;
  }
  return open;
}

/** 把一条没收尾的轮标记成打断；没有就返回 false。 */
export async function interruptOpenTurn(session: Session, mode: string): Promise<boolean> {
  if (!turnIsOpen(await session.events())) return false;
  await session.append({ kind: "interrupt" }, mode);
  return true;
}

export type SessionSummary = Readonly<{
  id: string;
  workspace: string;
  createdAt: number;
  events: number;
}>;

export type Session = Readonly<{
  id: string;
  workspace: string;
  /** 追加一条记录；序号由存储分配。 */
  append(record: SessionRecord, mode: string): Promise<SessionEvent>;
  /** 按写入顺序读回全部。 */
  events(): Promise<readonly SessionEvent[]>;
}>;

export type SessionHeader = Readonly<{ id: string; workspace: string; createdAt: number }>;

/** 介质。能力不规定它是什么。 */
export type StorageBackend = Readonly<{
  create(workspace: string): Promise<Readonly<{ id: string; createdAt: number }>>;
  append(sessionId: string, event: SessionEvent): Promise<void>;
  read(sessionId: string): Promise<readonly SessionEvent[]>;
  list(): Promise<readonly SessionHeader[]>;
}>;

export type Storage = Readonly<{
  create(workspace: string): Promise<Session>;
  open(id: string): Promise<Session | undefined>;
  list(workspace?: string): Promise<readonly SessionSummary[]>;
}>;

export function createStorage(
  backend: StorageBackend,
  options: Readonly<{ now?: () => number }> = {},
): Storage {
  const now = options.now ?? Date.now;
  /** 同一会话的追加排队，序号不会撞。 */
  const queues = new Map<string, Promise<unknown>>();
  const opened = new Map<string, Session>();

  function serialize<T>(id: string, run: () => Promise<T>): Promise<T> {
    const previous = queues.get(id) ?? Promise.resolve();
    const task = previous.then(run, run);
    queues.set(id, task.catch(() => undefined));
    return task;
  }

  function wrap(id: string, workspace: string): Session {
    const existing = opened.get(id);
    if (existing) return existing;
    const session: Session = {
      id,
      workspace,
      append: (record, mode) => serialize(id, async () => {
        const events = await backend.read(id);
        const event = { seq: events.length, at: now(), mode, ...record } as SessionEvent;
        await backend.append(id, event);
        return event;
      }),
      events: () => backend.read(id),
    };
    opened.set(id, session);
    return session;
  }

  return {
    async create(workspace) {
      if (!workspace.trim()) throw new TypeError("Workspace is required");
      const created = await backend.create(workspace);
      return wrap(created.id, workspace);
    },

    async open(id) {
      const found = (await backend.list()).find(entry => entry.id === id);
      return found ? wrap(found.id, found.workspace) : undefined;
    },

    async list(workspace) {
      const entries = (await backend.list())
        .filter(entry => workspace === undefined || entry.workspace === workspace);
      return Promise.all(entries.map(async entry => ({
        id: entry.id,
        workspace: entry.workspace,
        createdAt: entry.createdAt,
        events: (await backend.read(entry.id)).length,
      })));
    },
  };
}

/** 放在内存里的介质；进程一关就没了。 */
export function createMemoryBackend(): StorageBackend {
  const sessions = new Map<string, { workspace: string; createdAt: number; events: SessionEvent[] }>();

  return {
    async create(workspace) {
      const id = randomUUID();
      const createdAt = Date.now();
      sessions.set(id, { workspace, createdAt, events: [] });
      return { id, createdAt };
    },

    async append(sessionId, event) {
      const session = sessions.get(sessionId);
      if (!session) throw new Error(`没有这个会话：${sessionId}`);
      session.events.push(event);
    },

    async read(sessionId) {
      const session = sessions.get(sessionId);
      if (!session) throw new Error(`没有这个会话：${sessionId}`);
      return [...session.events];
    },

    async list() {
      return [...sessions].map(([id, session]) => ({
        id,
        workspace: session.workspace,
        createdAt: session.createdAt,
      }));
    },
  };
}
