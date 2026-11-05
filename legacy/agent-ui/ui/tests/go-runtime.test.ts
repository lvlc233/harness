import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { Readable } from "node:stream";
import {
  Response as UpstreamResponse,
  type fetch as upstreamFetch,
} from "undici";
import { createGoServer } from "../scripts/serve-go";
import { connectLocalGo } from "../src/adapters/local-go";
import {
  currentApiConnection,
  disconnectApi,
} from "../src/adapters/compatible-api";
import { makeBox } from "../src/domain/seed";
import type { ConversationHost } from "../src/domain/types";

async function fixture(fetcher: typeof upstreamFetch) {
  const server = createGoServer({
    apiKey: "fixture-private-key",
    models: ["glm-5.3-flash"],
    fetcher,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  return { server, origin: `http://127.0.0.1:${address.port}` };
}
const body = {
  model: "glm-5.3-flash",
  stream: true,
  messages: [{ role: "user", content: "Explain TypeScript" }],
};
const headers = {
  "content-type": "application/json",
  "x-opencode-session": "workspace:conversation",
};

test("local Go relay exposes no key and rejects foreign origins, hosts, missing identity and nontext requests before upstream", async () => {
  let calls = 0;
  const { server, origin } = await fixture((async () => {
    calls++;
    throw new Error();
  }) as typeof upstreamFetch);
  try {
    const runtime = await fetch(`${origin}/api/local-runtime`);
    const metadata = await runtime.text();
    assert(!metadata.includes("fixture-private-key"));
    assert.equal(JSON.parse(metadata).provider, "opencode-go");
    const foreignHeaders: Record<string, string>[] = [
      { origin: "https://foreign.example" },
      { host: "attacker.example" },
      { "sec-fetch-site": "cross-site" },
    ];
    for (const patch of foreignHeaders) {
      const status = await new Promise<number | undefined>(
        (resolve, reject) => {
          const r = httpRequest(
            `${origin}/api/go/v1/chat/completions`,
            {
              method: "POST",
              headers: { ...headers, ...patch },
            },
            (reply) => {
              reply.resume();
              resolve(reply.statusCode);
            },
          );
          r.on("error", reject);
          r.end(JSON.stringify(body));
        },
      );
      assert.equal(status, 403, JSON.stringify(patch));
    }
    const missing = await fetch(`${origin}/api/go/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(missing.status, 400);
    const invalid = await fetch(`${origin}/api/go/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        ...body,
        messages: [{ role: "user", content: [] }],
      }),
    });
    assert.equal(invalid.status, 400);
    assert.equal((await fetch(`${origin}/%2e%2e%2fpackage.json`)).status, 403);
    assert.equal(calls, 0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("Go relay fixes upstream and client identity, hashes stable session IDs, forwards SSE, and sanitizes upstream errors", async () => {
  const calls: {
    url: string;
    headers: Record<string, string>;
    body: string;
  }[] = [];
  const { server, origin } = await fixture((async (url, init) => {
    calls.push({
      url: String(url),
      headers: init?.headers as Record<string, string>,
      body: String(init?.body),
    });
    return calls.length < 4
      ? new UpstreamResponse(
          'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } },
        )
      : new UpstreamResponse("fixture-private-key should never reach browser", {
          status: 401,
        });
  }) as typeof upstreamFetch);
  try {
    for (const id of ["one", "one", "two", "one"]) {
      const r = await fetch(`${origin}/api/go/v1/chat/completions`, {
        method: "POST",
        headers: { ...headers, "x-opencode-session": id },
        body: JSON.stringify({
          ...body,
          apiKey: "discard",
          tools: ["discard"],
        }),
      });
      const text = await r.text();
      assert(!text.includes("fixture-private-key"));
      assert.equal(r.status, calls.length === 4 ? 401 : 200);
    }
    assert.equal(
      calls[0].url,
      "https://opencode.ai/inference/go/openai/v1/chat/completions",
    );
    assert.equal(calls[0].headers.authorization, "Bearer fixture-private-key");
    assert.equal(calls[0].headers["user-agent"], "nonlinear-agent-ui/1.0");
    assert.equal(
      calls[0].headers["x-opencode-session"],
      calls[1].headers["x-opencode-session"],
    );
    assert.notEqual(
      calls[0].headers["x-opencode-session"],
      calls[2].headers["x-opencode-session"],
    );
    assert.deepEqual(Object.keys(JSON.parse(calls[0].body)).sort(), [
      "messages",
      "model",
      "stream",
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("closing the browser stream aborts the real upstream request", async () => {
  let markAborted!: () => void;
  const aborted = new Promise<void>((r) => {
    markAborted = r;
  });
  const { server, origin } = await fixture((async (_url, init) => {
    init!.signal!.addEventListener("abort", markAborted, { once: true });
    return new UpstreamResponse(
      Readable.from(
        (async function* () {
          yield "data: started\n\n";
          await aborted;
        })(),
      ),
      { headers: { "content-type": "text/event-stream" } },
    );
  }) as typeof upstreamFetch);
  try {
    const stop = new AbortController();
    const response = await fetch(`${origin}/api/go/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: stop.signal,
    });
    const reader = response.body!.getReader();
    await reader.read();
    stop.abort();
    await Promise.race([
      aborted,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("Upstream not aborted")),
          2000,
        ).unref(),
      ),
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("local adapter captures simultaneous conversation identities and never replaces an existing host", async () => {
  const previousWindow = globalThis.window;
  const previousLocation = globalThis.location;
  let host: ConversationHost | undefined;
  const ids: string[] = [];
  Object.assign(globalThis, {
    location: { origin: "http://127.0.0.1:4173" },
    window: {
      nonlinearUI: {
        connect(value: ConversationHost) {
          host = value;
          window.nonlinearHost = value;
        },
        disconnect() {
          window.nonlinearHost = undefined;
        },
      },
    },
  });
  const fetcher = (async (url, init) => {
    if (url === "/api/local-runtime")
      return Response.json({
        version: 1,
        provider: "opencode-go",
        basePath: "/api/go/v1",
        models: ["glm-5.3-flash"],
      });
    ids.push(new Headers(init?.headers).get("x-opencode-session")!);
    return Response.json({
      choices: [
        { message: { content: "fixture reply" }, finish_reason: "stop" },
      ],
    });
  }) as typeof fetch;
  try {
    await connectLocalGo(fetcher);
    assert(host);
    assert.equal(currentApiConnection()?.sendTextFiles, true);
    assert.equal(currentApiConnection()?.sessionHeader, "x-opencode-session");
    const box = makeBox({ id: "one", title: "One" });
    const send = (id: string) =>
      host!.send(
        {
          workspaceId: "workspace",
          box: { ...box, id },
          message: {
            id: "current",
            role: "user",
            content: "TypeScript",
            createdAt: 0,
          },
          signal: new AbortController().signal,
        },
        () => {},
      );
    await Promise.all([send("one"), send("two"), send("one")]);
    assert.deepEqual(ids, ["workspace:one", "workspace:two", "workspace:one"]);
    const original = host;
    window.nonlinearHost = original;
    await connectLocalGo(fetcher);
    assert.equal(host, original);
    disconnectApi();
    assert.equal(window.nonlinearHost, undefined);
    assert.equal(currentApiConnection(), null);
  } finally {
    Object.assign(globalThis, {
      window: previousWindow,
      location: previousLocation,
    });
  }
});
