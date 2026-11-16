// Adapted from this project's serve-dsh.ts HTTP transport; no execution runtime dependency.
import { readFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";

const workbenchBuild = new URL("../clients/web/dist/", import.meta.url);
const assetTypes: Record<string, string> = {
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  woff: "font/woff",
  woff2: "font/woff2",
};

async function serveWorkbench(req: IncomingMessage, res: ServerResponse, pathname: string) {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const asset = /^\/assets\/[\w-]+\.([a-z0-9]+)$/.exec(pathname);
  const contentType = pathname === "/" ? "text/html; charset=utf-8"
    : pathname === "/favicon.svg" ? "image/svg+xml"
    : asset && Object.hasOwn(assetTypes, asset[1]) ? assetTypes[asset[1]]
    : undefined;
  if (!contentType) return false;
  const file = await readFile(new URL(pathname === "/" ? "index.html" : pathname.slice(1), workbenchBuild))
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
  if (!file && pathname !== "/") return false;
  const body = file ?? Buffer.from("Web 工作台尚未构建。请在 Harness 源码目录运行 npm run web:build。");
  res.writeHead(file ? 200 : 404, {
    "content-type": file ? contentType : "text/plain; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(req.method === "HEAD" ? undefined : body);
  return true;
}

export function createLocalServer(options: {
  cwd: string;
  model: string;

  discovery?: Record<string, unknown>;
  extension?: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ) => Promise<boolean>;
}) {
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
          provider: "harness",
          basePath: "/api/harness",
          models: [options.model],
          cwd: options.cwd,
          mode: "agent",
          ...options.discovery,
        });
      if (url.pathname.startsWith("/api/"))
        return json(404, { error: "未知接口。" });
      if (await serveWorkbench(req, res, url.pathname)) return;
      return json(404, { error: "未找到。" });
    })().catch(() => {
      if (!res.headersSent) json(500, { error: "本机服务请求失败。" });
      else res.destroy();
    });
  });
  return server;
}
