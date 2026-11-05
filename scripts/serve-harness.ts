import { resolve } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createLocalServer } from "./local-server";
import type { RuntimeFactory, RuntimeOptions } from "./runtime-contract";
import { HarnessRuns } from "./harness-runs";
import { HarnessProjects } from "./harness-projects";
import { activeRun } from "../src/domain/harness";

const reply = (res: ServerResponse, code: number, value: unknown) => {
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(value));
};
async function body(req: IncomingMessage) {
  if (!req.headers["content-type"]?.startsWith("application/json"))
    throw new Error("需要JSON请求。");
  let size = 0;
  const parts = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw new Error("输入内容过大。");
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts).toString("utf8"));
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
  const runs = new HarnessRuns(resolve(storage, "runs"), options, factory);
  await runs.initialize();
  const startedAt = new Date().toISOString();
  const server = createLocalServer({
    ...options,
    discovery: {
      provider: "harness",
      mode: "agent",
      basePath: "/api/harness",
      capabilities: { approvals: true, files: true, runs: true },
    },
    extension: async (req, res, url) => {
      if (!url.pathname.startsWith("/api/harness/")) return false;
      try {
        const route = url.pathname.slice("/api/harness/".length),
          method = req.method;
        const workspaceId = url.searchParams.get("workspaceId") ?? "";
        if (route === "status" && method === "GET") {
          reply(res, 200, {
            schemaVersion: 1,
            provider: options.provider,
            model: options.model,
            startedAt,
            ...runs.status(),
            capabilities: {
              approvals: true,
              files: true,
              runs: true,
              steering: options.supportsSteering === true,
              osSandbox: false,
            },
          });
          return true;
        }
        if (route === "runs" && method === "GET") {
          reply(res, 200, runs.list(workspaceId || undefined));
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
          const run = await runs.create({
            workspaceId: input.workspaceId,
            boxId: input.boxId,
            prompt: input.prompt,
            permission: input.permission,
            cwd: await projects.root(input.workspaceId),
          });
          reply(res, 201, { id: run.id });
          return true;
        }
        const match =
          /^runs\/([a-f\d-]{36})(?:\/(events|cancel|respond|retry|resume|steer))?$/.exec(
            route,
          );
        if (match) {
          const id = match[1];
          if (match[2] === "steer" && method === "POST") {
            const input = await body(req);
            await runs.steer(id, input.prompt);
            reply(res, 200, {});
            return true;
          }
          if (match[2] === "resume" && method === "POST") {
            const previous = runs.get(id),
              input = await body(req);
            if ((await projects.root(previous.workspaceId)) !== previous.cwd)
              throw new Error("项目目录已改变，请先恢复原目录再续接。");
            const next = await runs.resume(id, input.prompt);
            reply(res, 201, { id: next.id });
            return true;
          }
          if (!match[2] && method === "GET") {
            reply(res, 200, runs.get(id));
            return true;
          }
          if (match[2] === "cancel" && method === "POST") {
            await runs.cancel(id);
            reply(res, 200, {});
            return true;
          }
          if (match[2] === "retry" && method === "POST") {
            const previous = runs.get(id);
            if (activeRun(previous.status)) throw new Error("请先结束原运行。");
            const next = await runs.create({
              workspaceId: previous.workspaceId,
              boxId: previous.boxId,
              cwd: previous.cwd,
              permission: previous.permission,
              prompt: previous.prompt,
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
            res.writeHead(200, {
              "content-type": "application/x-ndjson; charset=utf-8",
              "cache-control": "no-store",
            });
            let last = after;
            const send = (row: { seq: number }) => {
              if (row.seq > last && !res.destroyed) {
                last = row.seq;
                res.write(JSON.stringify(row) + "\n");
              }
            };
            const unsubscribe = runs.subscribe(id, send);
            const snapshot = runs.get(id);
            snapshot.events.forEach(send);
            const timer = setInterval(() => {
              if (!res.destroyed) res.write("\n");
            }, 15000);
            res.on("close", () => {
              unsubscribe();
              clearInterval(timer);
            });
            const finish = runs.subscribe(id, (row) => {
              if (
                row.event.type === "done" &&
                !activeRun(runs.get(id).status)
              ) {
                res.end();
                finish();
              }
            });
            res.on("close", finish);
            if (!activeRun(snapshot.status)) res.end();
            return true;
          }
        }
        if (["project", "tree", "file", "search", "changes"].includes(route)) {
          if (!workspaceId || workspaceId.length > 256)
            throw new Error("缺少工作区标识。");
          if (route === "project" && method === "GET") {
            reply(res, 200, { path: await projects.root(workspaceId) });
            return true;
          }
          if (route === "project" && method === "PUT") {
            if (runs.list(workspaceId).some((r) => activeRun(r.status)))
              throw new Error("请先停止当前工作区的运行，再切换目录。");
            const input = await body(req);
            if (typeof input.path !== "string")
              throw new Error("缺少项目目录。");
            reply(res, 200, {
              path: await projects.bind(workspaceId, input.path),
            });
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
