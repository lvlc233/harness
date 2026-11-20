/**
 * 界面这一层最小的样子：一个页面，对着会话日志画。
 *
 * 它只认识日志和"再走一轮"这两件事；harness 的零件在它下面，不在它里面。
 */
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Storage } from "../storage/plugin";

export type TurnOutcome = Readonly<{ type: string; text?: string; message?: string }>;

export type ServerOptions = Readonly<{
  storage: Storage;
  /** 没配模型时，页面还能看，但发不出去。 */
  configured: boolean;
  modes: readonly string[];
  initialMode: string;
  switchMode(mode: string): Promise<void>;
  turn(sessionId: string, input: string, onText: (delta: string) => void): Promise<TurnOutcome>;
}>;

const pagePath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "ui", "index.html");

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  let text = "";
  for await (const chunk of request) {
    text += String(chunk);
    if (text.length > 1_000_000) throw new Error("请求太大");
  }
  if (!text) return {};
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("请求体不是对象");
  return value as Record<string, unknown>;
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const payload = JSON.stringify(value);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(payload);
}

export function createApp(options: ServerOptions) {
  let mode = options.initialMode;

  return createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    try {
      if (request.method === "GET" && url.pathname === "/") {
        const html = await readFile(pagePath, "utf8");
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        response.end(html);
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/state") {
        json(response, 200, {
          configured: options.configured,
          mode,
          modes: options.modes,
          sessions: await options.storage.list(),
        });
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/sessions") {
        const value = await body(request);
        const workspace = String(value.workspace ?? "ui");
        const session = await options.storage.create(workspace);
        json(response, 200, { id: session.id, workspace: session.workspace });
        return;
      }

      if (request.method === "GET" && url.pathname.startsWith("/api/sessions/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/sessions/".length));
        const session = await options.storage.open(id);
        if (!session) return json(response, 404, { error: "没有这个会话" });
        json(response, 200, { id: session.id, workspace: session.workspace, events: await session.events() });
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/mode") {
        const value = await body(request);
        const next = String(value.mode ?? "");
        if (!options.modes.includes(next)) return json(response, 400, { error: `不认识的模式：${next}` });
        await options.switchMode(next);
        mode = next;
        json(response, 200, { mode });
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/turn") {
        if (!options.configured) return json(response, 503, { error: "没配模型，发不出去" });
        const value = await body(request);
        const sessionId = String(value.session ?? "");
        const input = String(value.input ?? "");
        if (!sessionId || !input.trim()) return json(response, 400, { error: "要会话和一句话" });

        response.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
          connection: "keep-alive",
        });
        const send = (event: unknown) => response.write(`data: ${JSON.stringify(event)}\n\n`);

        const outcome = await options.turn(sessionId, input, delta => send({ type: "delta", text: delta }));
        send({ type: "done", outcome });
        response.end();
        return;
      }

      json(response, 404, { error: "没有这个地址" });
    } catch (error) {
      if (response.headersSent) {
        response.end();
        return;
      }
      json(response, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
}
