// Adapted from this project's serve-dsh.ts HTTP transport; no execution runtime dependency.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cross-origin-opener-policy": "same-origin",
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

export function createLocalServer(options: {
  cwd: string;
  model: string;
  /** Built web client directory. Omitted in protocol tests and API-only runs. */
  directory?: string;
  discovery?: Record<string, unknown>;
  extension?: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>;
}) {
  const directory = options.directory ? resolve(options.directory) : undefined;
  const server = createServer((req, res) => {
    const json = (code: number, data: unknown) => {
      res.writeHead(code, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...SECURITY_HEADERS,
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
        (req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(String(req.headers["sec-fetch-site"])))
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
      if (url.pathname.startsWith("/api/")) return json(404, { error: "未知接口。" });
      if (!directory)
        return json(404, {
          error: "未找到。本服务未提供 Web 前端；请使用 npm run web:build 构建后重新启动。",
        });
      if (!["GET", "HEAD"].includes(req.method ?? "")) return json(405, { error: "方法不支持。" });
      let file: string;
      try {
        const decoded = decodeURIComponent(url.pathname);
        file = resolve(directory, `.${decoded === "/" ? "/index.html" : decoded}`);
      } catch {
        return json(400, { error: "路径无效。" });
      }
      if (file !== directory && !file.startsWith(directory + sep))
        return json(403, { error: "路径不可访问。" });
      let info = await stat(file).catch(() => undefined);
      // Unknown extension-less paths are client routes: serve the shell and let the app route.
      if ((!info || !info.isFile()) && !extname(file)) {
        file = resolve(directory, "index.html");
        info = await stat(file).catch(() => undefined);
      }
      if (!info || !info.isFile()) {
        const missing = extname(file) === ".html" ? "web-client-missing" : "文件不存在。";
        return json(404, {
          error:
            missing === "web-client-missing"
              ? "Web 前端尚未构建。运行 npm run web:build 后重新启动。"
              : missing,
        });
      }
      const immutable = url.pathname.startsWith("/assets/");
      res.writeHead(200, {
        "content-type": MIME[extname(file)] ?? "application/octet-stream",
        "content-length": info.size,
        "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
        ...SECURITY_HEADERS,
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      createReadStream(file)
        .on("error", () => res.destroy())
        .pipe(res);
    })().catch(() => {
      if (!res.headersSent) json(500, { error: "本机服务请求失败。" });
      else res.destroy();
    });
  });
  return server;
}
