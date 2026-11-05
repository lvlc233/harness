// Adapted from this project's serve-dsh.ts HTTP transport; no execution runtime dependency.
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { resolve, sep, extname } from "node:path";
import { fileURLToPath } from "node:url";
export function createLocalServer(options: {
  cwd: string;
  model: string;
  directory?: string;

  discovery?: Record<string, unknown>;
  extension?: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ) => Promise<boolean>;
}) {
  const directory = resolve(
    options.directory ?? fileURLToPath(new URL("../dist/", import.meta.url)),
  );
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
      if (!res.headersSent) json(500, { error: "本机服务请求失败。" });
      else res.destroy();
    });
  });
  return server;
}
