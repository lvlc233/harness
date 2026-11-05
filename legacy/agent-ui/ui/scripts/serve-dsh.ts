import { createServer } from "node:http";
import { readFile, stat, mkdir } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { resolve, sep, extname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { DshRuntime, DshTimeoutError, type DshOptions } from "./dsh-runtime";
import type { HostEvent } from "../src/domain/types";

export function createDshServer(
  options: DshOptions & {
    directory?: string;
    turnTimeoutMs?: number;
    discovery?: Record<string, unknown>;
    extension?: (
      req: IncomingMessage,
      res: ServerResponse,
      url: URL,
    ) => Promise<boolean>;
    runtime?: () => Pick<DshRuntime, "run" | "stop">;
  },
) {
  const directory = resolve(
    options.directory ?? fileURLToPath(new URL("../dist/", import.meta.url)),
  );
  const active = new Set<Pick<DshRuntime, "run" | "stop">>();
  const server = createServer((req, res) => {
    const json = (code: number, data: unknown) => {
      res.writeHead(code, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(data));
    };
    void (async () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const host = req.headers.host;
      if (
        !host ||
        ![`127.0.0.1:${port}`, `localhost:${port}`].includes(host) ||
        (req.headers.origin && req.headers.origin !== `http://${host}`) ||
        (req.headers["sec-fetch-site"] &&
          !["same-origin", "none"].includes(
            String(req.headers["sec-fetch-site"]),
          ))
      )
        return json(403, { error: "拒绝非本机同源请求。" });
      const url = new URL(req.url ?? "/", `http://${host}`);
      if (options.extension && (await options.extension(req, res, url))) return;
      if (url.pathname === "/api/local-runtime" && req.method === "GET")
        return json(200, {
          version: 1,
          provider: "dsh",
          basePath: "/api/dsh",
          models: [options.model],
          cwd: options.cwd,
          mode: "read-search",
          ...options.discovery,
        });
      if (url.pathname === "/api/dsh/turn" && req.method === "POST") {
        if (!req.headers["content-type"]?.startsWith("application/json"))
          return json(415, { error: "需要JSON请求。" });
        if (active.size >= 3)
          return json(429, { error: "已有3个DSH任务运行，请稍后重试。" });
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 4 * 1024 * 1024)
            return json(413, { error: "请求内容过大。" });
          chunks.push(chunk);
        }
        let body;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return json(400, { error: "请求格式错误。" });
        }
        if (
          !body ||
          typeof body !== "object" ||
          Object.keys(body).some(
            (key) => !["prompt", "model", "workspaceId", "boxId"].includes(key),
          ) ||
          typeof body.prompt !== "string" ||
          !body.prompt.trim() ||
          body.model !== options.model ||
          typeof body.workspaceId !== "string" ||
          !body.workspaceId ||
          typeof body.boxId !== "string" ||
          !body.boxId
        )
          return json(400, { error: "缺少有效的讨论标识、模型或内容。" });
        if (active.size >= 3)
          return json(429, { error: "已有3个DSH任务运行，请稍后重试。" });
        const runtime = options.runtime?.() ?? new DshRuntime(options);
        active.add(runtime);
        const controller = new AbortController();
        const abort = () => {
          if (!res.writableEnded) controller.abort();
        };
        res.on("close", abort);
        let timedOut = false;
        const timeout = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, options.turnTimeoutMs ?? 360000);
        res.writeHead(200, {
          "content-type": "application/x-ndjson; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.flushHeaders();
        const emit = (event: HostEvent) => {
          if (!res.destroyed && !controller.signal.aborted)
            res.write(JSON.stringify(event) + "\n");
        };
        try {
          await runtime.run(body.prompt, emit, controller.signal);
        } catch (cause) {
          if (!res.destroyed && !res.writableEnded)
            res.write(
              JSON.stringify({
                type: "error",
                message:
                  timedOut || cause instanceof DshTimeoutError
                    ? "DSH任务超时，已停止本轮执行，请重试或缩小任务范围。"
                    : controller.signal.aborted
                      ? "DSH任务已停止。"
                      : "DSH执行失败。请检查模型凭据、网络和本机运行时；已收到内容仍保留。",
              }) + "\n",
            );
        } finally {
          clearTimeout(timeout);
          res.off("close", abort);
          await runtime.stop();
          active.delete(runtime);
          res.end();
        }
        return;
      }
      if (url.pathname.startsWith("/api/"))
        return json(404, { error: "未知接口。" });
      if (!["GET", "HEAD"].includes(req.method ?? ""))
        return json(405, { error: "方法不支持。" });
      let path;
      try {
        path = resolve(
          directory,
          `.${decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname)}`,
        );
      } catch {
        return json(400, { error: "路径无效。" });
      }
      if (!path.startsWith(directory + sep))
        return json(403, { error: "路径不可访问。" });
      try {
        if (!(await stat(path)).isFile())
          return json(404, { error: "文件不存在。" });
        const type =
          (
            {
              ".html": "text/html",
              ".js": "text/javascript",
              ".css": "text/css",
              ".svg": "image/svg+xml",
              ".png": "image/png",
              ".woff2": "font/woff2",
            } as Record<string, string>
          )[extname(path)] ?? "application/octet-stream";
        res.writeHead(200, {
          "content-type": type,
          "cache-control": "no-cache",
        });
        if (req.method === "HEAD") res.end();
        else
          createReadStream(path)
            .on("error", () => res.destroy())
            .pipe(res);
      } catch {
        json(404, { error: "文件不存在。" });
      }
    })().catch(() => {
      if (!res.headersSent) json(500, { error: "本机DSH连接失败。" });
      else res.destroy();
    });
  });
  server.on("close", () => {
    for (const runtime of active) void runtime.stop();
  });
  return server;
}

export async function dshOptions(harness = false): Promise<DshOptions> {
  const project = fileURLToPath(new URL("../../", import.meta.url));
  const home = resolve(project, "ui/.local/dsh-runtime");
  await mkdir(home, { recursive: true });
  const cwd = resolve(process.env.NONLINEAR_WORKSPACE || project);
  if (!(await stat(cwd)).isDirectory()) throw new Error("工作目录不存在。");
  let key = process.env.OPENCODE_API_KEY || process.env.OPENCODE_GO_API_KEY;
  if (!key) {
    try {
      key = JSON.parse(
        await readFile(
          resolve(homedir(), ".local/share/opencode/auth.json"),
          "utf8",
        ),
      )["opencode-go"]?.key;
    } catch {
      /* runtime reports credential absence */
    }
  }
  const executable =
    process.env.DSH_EXECUTABLE || "G:/tool/dsh/DeepSeek Harness.exe";
  const entry =
    process.env.DSH_CLI_ENTRY ||
    "G:/tool/dsh/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js";
  const extra: string[] = [];
  if (harness) {
    const patch = resolve(home, "harness.patch.yml");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      patch,
      `- id: sdk-jsonrpc-server\n  disabled: true\n- id: tool-fs\n  config:\n    read: true\n    readImage: false\n    write: true\n    edit: true\n- id: tool-pwsh\n  disabled: true\n- id: tool-bash\n  disabled: true\n- insert:\n    - id: conversation-harness\n      name: ${JSON.stringify(pathToFileURL(resolve(project, "ui/runtime/harness-plugin.mjs")).href)}\n`,
      "utf8",
    );
    extra.push("--patch", patch);
    if (process.env.HARNESS_PATCHES) {
      const { isAbsolute } = await import("node:path");
      const patches: unknown = JSON.parse(process.env.HARNESS_PATCHES);
      if (!Array.isArray(patches) || patches.length > 8)
        throw new Error("HARNESS_PATCHES需要最多8个绝对路径。");
      for (const path of patches) {
        if (
          typeof path !== "string" ||
          !isAbsolute(path) ||
          !(await stat(path)).isFile()
        )
          throw new Error("Harness扩展配置不存在。");
        extra.push("--patch", path);
      }
    }
  }
  return {
    executable,
    args: [
      "--expose-internals",
      entry,
      "--profile",
      "sdk",
      "--patch",
      resolve(project, "ui/runtime/dsh-readonly.yml"),
      ...extra,
    ],
    cwd,
    provider: harness
      ? process.env.HARNESS_PROVIDER || "opencode-go"
      : "opencode-go",
    model: harness
      ? process.env.HARNESS_MODEL || "deepseek-v4.1-flash"
      : "deepseek-v4.1-flash",
    harness,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      DSH_HOME: home,
      DSH_PERMISSION_MODE: "read-only",
      NONLINEAR_DSH_MODULE_ROOT: resolve(entry, "../../../"),
      ...(key ? { OPENCODE_API_KEY: key } : {}),
    },
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const options = await dshOptions();
    const probe = new DshRuntime(options);
    try {
      await probe.initialize();
    } finally {
      await probe.stop();
    }
    const server = createDshServer(options);
    const port = Number(process.env.PORT || 4173);
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    console.log(
      `DSH read/search runtime: http://127.0.0.1:${port}/\nWorkspace: ${options.cwd}`,
    );
    const stop = () => {
      server.close();
      server.closeAllConnections();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch {
    console.error("DSH启动失败：请检查本机安装、SDK配置、模型路由及端口。");
    process.exitCode = 1;
  }
}
