// Adapted from this project's serve-dsh.ts HTTP transport; no execution runtime dependency.
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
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
      return json(404, { error: "未找到。" });
    })().catch(() => {
      if (!res.headersSent) json(500, { error: "本机服务请求失败。" });
      else res.destroy();
    });
  });
  return server;
}
