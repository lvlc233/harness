import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFile, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { once } from "node:events";
import { fetch, ProxyAgent } from "undici";

const upstream = "https://opencode.ai/inference/go/openai/v1/chat/completions";
const defaultModels = ["deepseek-v4.1-flash", "glm-5.3-flash"];
const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

export function createGoServer(options: {
  apiKey: string;
  models?: string[];
  directory?: string;
  fetcher?: typeof fetch;
}) {
  const models = options.models ?? defaultModels;
  if (
    !options.apiKey.trim() ||
    !models.length ||
    !models.every((id) => /^[a-zA-Z0-9._/-]{1,100}$/.test(id))
  )
    throw new Error("需要有效的OpenCode Go密钥及模型ID。");
  const directory = resolve(
    options.directory ?? fileURLToPath(new URL("../dist/", import.meta.url)),
  );
  const request = options.fetcher ?? fetch;
  const json = (res: ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(value));
  };
  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    // Reject DNS-rebound names and foreign browser origins before accessing the key.
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const host = req.headers.host;
    if (!host || ![`127.0.0.1:${port}`, `localhost:${port}`].includes(host))
      return json(res, 403, { error: "Invalid host" });
    if (req.headers.origin && req.headers.origin !== `http://${host}`)
      return json(res, 403, { error: "Cross-origin requests are not allowed" });
    if (
      req.headers["sec-fetch-site"] &&
      !["same-origin", "none"].includes(String(req.headers["sec-fetch-site"]))
    )
      return json(res, 403, { error: "Cross-site requests are not allowed" });
    const pathname = new URL(req.url ?? "/", `http://${host}`).pathname;
    if (pathname === "/api/local-runtime" && req.method === "GET")
      return json(res, 200, {
        version: 1,
        provider: "opencode-go",
        basePath: "/api/go/v1",
        models,
      });
    if (pathname === "/api/go/v1/models" && req.method === "GET")
      return json(res, 200, { data: models.map((id) => ({ id })) });
    if (pathname === "/api/go/v1/chat/completions" && req.method === "POST") {
      const session = req.headers["x-opencode-session"];
      if (
        typeof session !== "string" ||
        !session.trim() ||
        session.length > 4096
      )
        return json(res, 400, {
          error: "A conversation session ID is required",
        });
      if (!req.headers["content-type"]?.startsWith("application/json"))
        return json(res, 415, { error: "JSON required" });
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 16 * 1024 * 1024)
          return json(res, 413, { error: "Request too large" });
        chunks.push(chunk);
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return json(res, 400, { error: "Invalid JSON" });
      }
      if (
        !models.includes(body?.model) ||
        !Array.isArray(body.messages) ||
        !body.messages.length ||
        typeof body.stream !== "boolean" ||
        !body.messages.every(
          (item: { role?: unknown; content?: unknown }) =>
            item &&
            ["user", "assistant", "system"].includes(String(item.role)) &&
            typeof item.content === "string",
        )
      )
        return json(res, 400, { error: "Invalid model or text conversation" });
      const controller = new AbortController();
      res.on("close", () => controller.abort());
      const timeout = setTimeout(() => controller.abort(), 10 * 60 * 1000);
      try {
        const reply = await request(upstream, {
          method: "POST",
          redirect: "error",
          signal: controller.signal,
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${options.apiKey}`,
            "user-agent": "nonlinear-agent-ui/1.0",
            "x-opencode-session": `nonlinear-${createHash("sha256").update(session).digest("hex")}`,
          },
          body: JSON.stringify({
            model: body.model,
            messages: body.messages,
            stream: body.stream,
          }),
        });
        if (!reply.ok) {
          await reply.body?.cancel();
          return json(res, reply.status, {
            error: `OpenCode Go HTTP ${reply.status}`,
          });
        }
        const contentType = reply.headers.get("content-type") ?? "";
        if (
          !contentType.includes("text/event-stream") &&
          !contentType.includes("application/json")
        ) {
          await reply.body?.cancel();
          return json(res, 502, { error: "Unexpected model response" });
        }
        res.writeHead(200, {
          "content-type": contentType,
          "cache-control": "no-store",
          "x-accel-buffering": "no",
        });
        for await (const chunk of reply.body ?? []) {
          if (!res.write(chunk))
            await once(res, "drain", { signal: controller.signal });
        }
        res.end();
      } catch {
        if (!res.headersSent && !res.destroyed)
          json(res, 502, { error: "Model connection failed" });
        else res.destroy();
      } finally {
        clearTimeout(timeout);
      }
      return;
    }
    if (pathname.startsWith("/api/"))
      return json(res, 404, { error: "Unknown API route" });
    if (req.method !== "GET" && req.method !== "HEAD")
      return json(res, 405, { error: "Method not allowed" });
    let path;
    try {
      path = resolve(
        directory,
        `.${decodeURIComponent(pathname === "/" ? "/index.html" : pathname)}`,
      );
    } catch {
      return json(res, 400, { error: "Invalid path" });
    }
    if (!path.startsWith(directory + sep))
      return json(res, 403, { error: "Invalid path" });
    try {
      if (!(await stat(path)).isFile())
        return json(res, 404, { error: "Not found" });
      res.writeHead(200, {
        "content-type": types[extname(path)] ?? "application/octet-stream",
        "cache-control": "no-cache",
      });
      if (req.method === "HEAD") return res.end();
      createReadStream(path)
        .on("error", () => res.destroy())
        .pipe(res);
    } catch {
      json(res, 404, { error: "Not found" });
    }
  };
  const server = createServer((req, res) => {
    void handler(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed)
        json(res, 500, { error: "Local connection failed" });
      else res.destroy();
    });
  });
  return server;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    let apiKey = process.env.OPENCODE_GO_API_KEY?.trim();
    if (!apiKey) {
      const auth = JSON.parse(
        await readFile(
          resolve(homedir(), ".local/share/opencode/auth.json"),
          "utf8",
        ),
      );
      apiKey = auth["opencode-go"]?.key;
    }
    if (!apiKey) throw new Error();
    const proxy = process.env.NONLINEAR_PROXY || process.env.HTTPS_PROXY;
    const dispatcher = proxy ? new ProxyAgent(proxy) : undefined;
    const server = createGoServer({
      apiKey,
      models: process.env.OPENCODE_GO_MODELS?.split(",")
        .map((id) => id.trim())
        .filter(Boolean),
      fetcher: (url, init) => fetch(url, { ...init, dispatcher }),
    });
    const port = Number(process.env.PORT || 4173);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error();
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    console.log(
      `OpenCode Go local runtime: http://127.0.0.1:${port}/ (key stays in this process)`,
    );
    const stop = () => {
      server.close();
      server.closeAllConnections();
      void dispatcher?.close();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch {
    console.error(
      "无法启动本机连接。请检查端口、模型、OPENCODE_GO_API_KEY或本机OpenCode Go凭据，以及代理设置。",
    );
    process.exitCode = 1;
  }
}
