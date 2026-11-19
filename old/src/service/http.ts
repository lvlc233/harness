// Adapted from this project's serve-dsh.ts HTTP transport; no execution runtime dependency.
import { readFile } from "node:fs/promises";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";

const workbenchBuild = new URL("../../clients/web/dist/", import.meta.url);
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
  serviceToken?: string;

  discovery?: Record<string, unknown>;
  extension?: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ) => Promise<boolean>;
}) {
  const token = options.serviceToken;
  if (token !== undefined && (!token.trim() || /[\r\n]/.test(token)))
    throw new Error("HARNESS_SERVICE_TOKEN must be nonblank and contain no newlines");
  const cookie = randomBytes(32).toString("hex");
  const matches = (actual: string, expected: string) => timingSafeEqual(
    createHash("sha256").update(actual).digest(), createHash("sha256").update(expected).digest());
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
      if (token && url.pathname === "/auth") {
        if (req.method === "POST") {
          let input = "";
          for await (const chunk of req) {
            input += chunk.toString();
            if (input.length > 8192) return json(413, { error: "Authentication request too large" });
          }
          if (!matches(new URLSearchParams(input).get("token") ?? "", token))
            return json(401, { error: "Invalid service token" });
          res.writeHead(303, { location: "/", "cache-control": "no-store",
            "set-cookie": `harness_auth=${cookie}; HttpOnly; SameSite=Strict; Path=/` });
          res.end();
          return;
        }
        if (req.method === "GET") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
            "content-security-policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'" });
          res.end('<!doctype html><html lang="en"><title>Harness sign in</title><form method="post" action="/auth"><label>Service token <input type="password" name="token" required autocomplete="off"></label><button>Sign in</button></form></html>');
          return;
        }
      }
      if (token && url.pathname.startsWith("/api/")) {
        const bearer = req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : "";
        const credential = /(?:^|;\s*)harness_auth=([^;]*)/.exec(req.headers.cookie ?? "")?.[1] ?? "";
        if (!matches(bearer, token) && !matches(credential, cookie)) {
          res.setHeader("www-authenticate", 'Bearer realm="Harness"');
          return json(401, { error: "Service authentication required. Open /auth to sign in." });
        }
      }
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
