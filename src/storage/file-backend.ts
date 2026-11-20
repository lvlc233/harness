/**
 * 落在磁盘上的介质：一个会话一个 JSONL，第一行是头，往后一行一条事件。
 */
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionEvent, StorageBackend } from "./session";

type Header = Readonly<{ workspace: string; createdAt: number }>;

const idPattern = /^[0-9a-f-]{36}$/;

function parse<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`会话文件损坏：${what}`);
  }
}

export function createFileBackend(root: string): StorageBackend {
  const fileFor = (id: string) => {
    if (!idPattern.test(id)) throw new TypeError(`不是会话 id：${id}`);
    return join(root, `${id}.jsonl`);
  };

  async function headerOf(id: string): Promise<Header> {
    const text = await readFile(fileFor(id), "utf8");
    const first = text.slice(0, text.indexOf("\n") === -1 ? text.length : text.indexOf("\n"));
    if (!first) throw new Error(`会话文件没有头：${id}`);
    return parse<Header>(first, id);
  }

  return {
    async create(workspace) {
      const id = randomUUID();
      const createdAt = Date.now();
      await mkdir(root, { recursive: true });
      await writeFile(fileFor(id), `${JSON.stringify({ workspace, createdAt })}\n`, "utf8");
      return { id, createdAt };
    },

    async append(sessionId, event: SessionEvent) {
      await appendFile(fileFor(sessionId), `${JSON.stringify(event)}\n`, "utf8");
    },

    async read(sessionId) {
      const text = await readFile(fileFor(sessionId), "utf8");
      const lines = text.split("\n");
      const events: SessionEvent[] = [];
      // 第一行是头；空行是最后一次写入留下的。
      for (const line of lines.slice(1)) {
        if (line.length === 0) continue;
        events.push(parse<SessionEvent>(line, sessionId));
      }
      return events;
    },

    async list() {
      let names: string[];
      try {
        names = await readdir(root);
      } catch {
        return [];
      }
      const headers = await Promise.all(
        names.filter(name => name.endsWith(".jsonl"))
          .map(async name => ({ id: name.slice(0, -".jsonl".length), header: await headerOf(name.slice(0, -".jsonl".length)) })),
      );
      return headers.map(({ id, header }) => ({ id, workspace: header.workspace, createdAt: header.createdAt }));
    },
  };
}
