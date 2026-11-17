import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { McpConnections } from "../scripts/kernel/mcp";
import { createNativeServer } from "../scripts/serve-native";
import { NativeRuntime } from "../scripts/kernel/runtime";
import type { HostEvent } from "../src/domain/protocol";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { ListToolsRequestSchema, CallToolRequestSchema, ListResourcesRequestSchema, ListResourceTemplatesRequestSchema, ReadResourceRequestSchema,
  ListPromptsRequestSchema, GetPromptRequestSchema } from "@modelcontextprotocol/sdk/types.js";

test("MCP stdio handshake, discovery, approved invocation and cleanup use the real SDK", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".local/tmp/mcp-"));
  const script = resolve(directory, "server.mjs");
  await writeFile(
    script,
    `
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { appendFile } from 'node:fs/promises';
if (process.argv[2]) await appendFile(process.argv[2], 'started');
const server = new Server({name:'fixture',version:'1.0.0'},{capabilities:{tools:{}}});
server.setRequestHandler(ListToolsRequestSchema, async()=>({tools:[{name:'echo',description:'Echo',inputSchema:{type:'object',properties:{text:{type:'string'}},required:['text']}},{name:'hidden',inputSchema:{type:'object'}}]}));
server.setRequestHandler(CallToolRequestSchema, async (request, extra)=>{
  const text = request.params.arguments.text;
  const progressToken = request.params._meta?.progressToken;
  if (text === 'with progress' && progressToken !== undefined) {
    for (let progress = 1; progress <= 40; progress++) {
      await extra.sendNotification({ method: 'notifications/progress',
        params: { progressToken, progress, total: 40, message: 'step' + String.fromCharCode(27) + 'ok' } });
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (text === 'structured only') return {content:[],structuredContent:{count:2,items:['one','two']}};
  if (text === 'mixed') return {content:[{type:'text',text:'summary'},{type:'image',data:'YWJj',mimeType:'image/png'}],structuredContent:{count:1}};
  return {content:[{type:'text',text}]};
});
await server.connect(new StdioServerTransport());
`,
  );
  const connections = new McpConnections();
  try {
    const servers = [
      { name: "broken", command: resolve(directory, "missing-executable") },
      { name: "disabled", command: process.execPath, enabled: false },
      { name: "fixture", command: process.execPath, args: [script], required: true, allowTools: ["echo"] },
    ];
    const statuses: string[] = [];
    await connections.connect(
      servers,
      directory,
      new AbortController().signal,
      result => statuses.push(result.status),
    );
    assert.deepEqual(statuses, ["failed", "disabled", "ready"]);
    const tools = connections.tools();
    assert.equal(tools.length, 1);
    assert.equal(tools[0].approval, true);
    assert.equal(
      await tools[0].execute(
        { text: "real MCP result" },
        new AbortController().signal,
      ),
      "real MCP result",
    );
    assert.deepEqual(JSON.parse(await tools[0].execute({ text: "structured only" }, AbortSignal.timeout(2000))),
      { structuredContent: { count: 2, items: ["one", "two"] } });
    assert.deepEqual(JSON.parse(await tools[0].execute({ text: "mixed" }, AbortSignal.timeout(2000))),
      { structuredContent: { count: 1 }, text: "summary\n[MCP image content omitted: this tool surface is text-only]" });
    const progressEvents: HostEvent[] = [];
    const runtime = new NativeRuntime({
      maxSteps: 2,
      tools,
      async generate(messages) {
        if (messages.at(-1)?.role === "tool") {
          assert.equal(messages.at(-1)?.content, "with progress");
          return { role: "assistant", content: "done" };
        }
        return { role: "assistant", content: "", tool_calls: [{
          id: "mcp-progress-call", type: "function",
          function: { name: tools[0].name, arguments: '{"text":"with progress"}' },
        }] };
      },
    });
    await runtime.run("exercise progress", event => {
      progressEvents.push(event);
      if (event.type === "request" && event.request.status === "pending")
        void runtime.respond(event.request.id, { decision: "allow-once" });
    }, AbortSignal.timeout(5000));
    const activity = progressEvents.filter((event): event is Extract<HostEvent, { type: "activity" }> =>
      event.type === "activity" && event.callId === "mcp-progress-call");
    const progress = activity.slice(1, -1);
    assert(progress.length > 0 && progress.length <= 32);
    assert(progress.every(event => event.status === "running" && event.spanId === activity[0].spanId &&
      event.parentSpanId === activity[0].parentSpanId));
    assert.equal(progress[0].detail, "1/40 · step ok");
    assert.equal(activity.at(-1)?.status, "done");
    const config = resolve(directory, "harness.yml");
    await writeFile(config, JSON.stringify({ mcpServers: servers }));
    const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(
      process.execPath, ["bin/harness.mjs", ...args, "--cd", directory],
      { env: { ...process.env, HARNESS_CONFIG: config }, windowsHide: true },
    )).stdout);
    const listed = await cli("mcp-list");
    assert.deepEqual(listed.map((server: { name: string }) => server.name), ["broken", "disabled", "fixture"]);
    assert(!JSON.stringify(listed).includes(script));
    const inspected = await cli("mcp-inspect", "fixture");
    assert.deepEqual(inspected.tools, [tools[0].name]);
    const required = new McpConnections();
    await assert.rejects(required.connect([
      { ...servers[2], allowTools: ["echo", "missing"] },
    ], directory, AbortSignal.timeout(10000)), /Required MCP server "fixture" did not provide all configured tools/);
    assert.deepEqual(required.tools(), []);
    const unavailable = new McpConnections();
    await assert.rejects(unavailable.connect([
      { ...servers[0], required: true },
    ], directory, AbortSignal.timeout(10000)), /Required MCP server "broken" is unavailable/);
    const marker = resolve(directory, "optional-started");
    const advertised: string[][] = [];
    const provider = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString());
      advertised.push(input.tools.map((tool: { function: { name: string } }) => tool.function.name)
        .filter((name: string) => name.startsWith("mcp_")));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "done" } }] }));
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const baseUrl = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
    let native;
    try {
      native = await createNativeServer({
        cwd: directory, storage: resolve(directory, "state"), port: 0, baseUrl, model: "fixture", maxSteps: 2,
        maxTokens: 128, timeoutMs: 3000,
        primaryRoutes: { minimal: { baseUrl, model: "fixture", modelProtocol: "chat-completions", mcpServers: [] } },
        mcpServers: [servers[2], { name: "optional", command: process.execPath, args: [script, marker], allowTools: ["echo"] }],
      });
      for (const primaryRoute of ["minimal", undefined]) {
        const run = await native.runs.create({
          cwd: directory, workspaceId: "fixture", boxId: primaryRoute ?? "default",
          prompt: "inspect advertised tools", primaryRoute, permission: "ask",
        });
        const deadline = Date.now() + 10000;
        while (["queued", "running", "waiting"].includes(native.runs.get(run.id).status)) {
          assert(Date.now() < deadline, "MCP route fixture did not finish");
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        assert.equal(native.runs.get(run.id).status, "completed");
        if (primaryRoute) await assert.rejects(readFile(marker), { code: "ENOENT" });
      }
      assert.equal(await readFile(marker, "utf8"), "started");
      assert.deepEqual(advertised[0], [tools[0].name]);
      assert.equal(advertised[1].length, 2);
      assert(advertised[1].some(name => name.startsWith("mcp_optional_")));
    } finally {
      await native?.close();
      provider.close();
    }
  } finally {
    await connections.close();
    assert(directory.startsWith(resolve(".local/tmp") + sep));
    await rm(directory, { recursive: true, force: true });
  }
});

test("MCP HTTP and legacy SSE expose approved tools with environment bearer auth", async () => {
  const serverFor = () => {
    const server = new Server({ name: "network-fixture", version: "1.0.0" }, { capabilities: { tools: {}, resources: {}, prompts: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{
      name: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } } },
    }] }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => ({
      content: [{ type: "text", text: String(params.arguments?.text) }],
    }));
    server.setRequestHandler(ListResourcesRequestSchema, async () => ({
      resources: [{ name: "fixture", uri: "fixture://source" }],
    }));
    server.setRequestHandler(ListResourceTemplatesRequestSchema, async ({ params }) => {
      if (params?.cursor === "next-template") return {
        resourceTemplates: [{ name: "item", uriTemplate: "fixture://items/{id}", description: "Find a fixture item", mimeType: "text/plain" }],
      };
      assert.equal(params?.cursor, undefined);
      return {
        resourceTemplates: [{ name: "group", uriTemplate: "fixture://groups/{group}" }],
        nextCursor: "next-template",
      };
    });
    server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => ({
      contents: [{ uri: params.uri, text: params.uri === "fixture://items/example" ? "example fixture item" : "resource text" }, { uri: params.uri, blob: "YWJj" }],
    }));
    server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [{ name: "review" }] }));
    server.setRequestHandler(GetPromptRequestSchema, async ({ params }) => ({
      messages: [{ role: "user", content: { type: "text", text: String(params.arguments?.topic) } }],
    }));
    return server;
  };
  const streamable = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true });
  const httpMcp = serverFor();
  await httpMcp.connect(streamable);
  let sse: SSEServerTransport | undefined;
  const sseMcp = serverFor();
  let sinkHits = 0;
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      if (req.url === "/sink") { sinkHits++; res.writeHead(400).end(); return; }
      assert.equal(req.headers.authorization, "Bearer local-fixture-token");
      if (req.url === "/redirect") { res.writeHead(307, { location: "/sink" }).end(); return; }
      if (req.url === "/mcp") await streamable.handleRequest(req, res);
      else if (req.url === "/sse" && req.method === "GET") {
        sse = new SSEServerTransport("/messages", res);
        await sseMcp.connect(sse);
      } else if (req.url?.startsWith("/messages?") && sse) await sse.handlePostMessage(req, res);
      else res.writeHead(404).end();
    } catch (error) {
      errors.push(error);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const env = "HARNESS_MCP_TEST_TOKEN";
  const prior = process.env[env];
  process.env[env] = "local-fixture-token";
  const client = new McpConnections();
  try {
    const statuses: string[] = [];
    await client.connect([
      { name: "redirect", transport: "http", url: origin + "/redirect", bearerEnv: env },
      { name: "streamable", transport: "http", url: origin + "/mcp", bearerEnv: env, resources: true, prompts: true, maxResponseBytes: 8192 },
      { name: "legacy", transport: "sse", url: origin + "/sse", bearerEnv: env },
    ], process.cwd(), AbortSignal.timeout(10000), status => statuses.push(status.status));
    assert.deepEqual(statuses, ["failed", "ready", "ready"]);
    const tools = client.tools();
    assert.equal(tools.length, 7);
    for (const tool of tools.filter(tool => /_[a-f0-9]{12}$/.test(tool.name))) {
      assert.equal(tool.approval, true);
      assert.equal(await tool.execute({ text: "remote result" }, AbortSignal.timeout(5000)), "remote result");
    }
    const invoke = async (name: string, input: Record<string, unknown>) => {
      const tool = tools.find(tool => tool.name === "mcp_streamable_" + name)!;
      assert.equal(tool.approval, true);
      return JSON.parse(await tool.execute(input, AbortSignal.timeout(5000)));
    };
    assert.deepEqual((await invoke("list_resources", {})).resources, [{ name: "fixture", uri: "fixture://source" }]);
    const resource = await invoke("read_resource", { uri: "fixture://source" });
    assert.equal(resource.contents[0].text, "resource text");
    assert.deepEqual(resource.contents[1], { uri: "fixture://source", omitted: "binary resource" });
    const templates = await invoke("list_resource_templates", {});
    assert.deepEqual(templates, {
      resourceTemplates: [{ name: "group", uriTemplate: "fixture://groups/{group}" }], nextCursor: "next-template",
    });
    assert.deepEqual(await invoke("list_resource_templates", { cursor: templates.nextCursor }), {
      resourceTemplates: [{ name: "item", uriTemplate: "fixture://items/{id}", description: "Find a fixture item", mimeType: "text/plain" }],
      nextCursor: null,
    });
    assert.equal((await invoke("read_resource", { uri: "fixture://items/example" })).contents[0].text, "example fixture item");
    assert(!tools.some(tool => tool.name === "mcp_legacy_list_resource_templates"));
    assert.deepEqual((await invoke("list_prompts", {})).prompts, [{ name: "review" }]);
    assert.deepEqual((await invoke("get_prompt", { name: "review", arguments: { topic: "Review a fixture" } })).messages,
      [{ role: "user", text: "Review a fixture" }]);
    const echo = tools.find(tool => /^mcp_streamable_[a-f0-9]{12}$/.test(tool.name))!;
    await assert.rejects(echo.execute({ text: "x".repeat(10000) }, AbortSignal.timeout(2000)), /configured byte limit/);
    const sibling = tools.find(tool => /^mcp_legacy_[a-f0-9]{12}$/.test(tool.name))!;
    assert.equal(await sibling.execute({ text: "still available" }, AbortSignal.timeout(2000)), "still available");
    assert.equal(sinkHits, 0);
    assert.deepEqual(errors, []);
  } finally {
    if (prior === undefined) delete process.env[env]; else process.env[env] = prior;
    await client.close();
    await httpMcp.close();
    await sseMcp.close();
    server.close();
    server.closeAllConnections();
  }
});

test("MCP discovers independent servers concurrently and admits their tools in configuration order", async () => {
  let markSecondListed!: () => void;
  const secondListed = new Promise<void>(resolve => { markSecondListed = resolve; });
  const makePlugin = async (name: string, beforeList: () => Promise<void> | void) => {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true });
    const plugin = new Server({ name, version: "1" }, { capabilities: { tools: {} } });
    plugin.setRequestHandler(ListToolsRequestSchema, async () => {
      await beforeList();
      return { tools: [{ name, inputSchema: { type: "object" } }] };
    });
    await plugin.connect(transport);
    return { plugin, transport };
  };
  const first = await makePlugin("first", () => secondListed);
  const second = await makePlugin("second", markSecondListed);
  const server = createServer((req, res) => {
    const endpoint = req.url === "/first" ? first : second;
    void endpoint.transport.handleRequest(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = new McpConnections();
  try {
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const results: string[] = [];
    await client.connect(["first", "second"].map(name => ({
      name, transport: "http" as const, url: origin + "/" + name, required: true,
    })), process.cwd(), AbortSignal.timeout(10000), result => results.push(result.name + ":" + result.status));
    assert.deepEqual(results, ["first:ready", "second:ready"]);
    assert.deepEqual(client.tools().map(tool => tool.description.trim()), ["first/first:", "second/second:"]);
  } finally {
    markSecondListed();
    try {
      await client.close();
      await Promise.all([first.plugin.close(), second.plugin.close()]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
});

test("MCP discovery discards tools when pagination exhausts the total deadline", async () => {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true });
  const plugin = new Server({ name: "paged", version: "1" }, { capabilities: { tools: {} } });
  let pages = 0;
  plugin.setRequestHandler(ListToolsRequestSchema, async () => {
    await new Promise(resolve => setTimeout(resolve, 100));
    const page = ++pages;
    return {
      tools: [{ name: "tool" + page, inputSchema: { type: "object" } }],
      nextCursor: page < 20 ? String(page) : undefined,
    };
  });
  await plugin.connect(transport);
  const server = createServer((req, res) => void transport.handleRequest(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = new McpConnections();
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
    const results: unknown[] = [];
    await client.connect([{ name: "paged", transport: "http", url, discoveryTimeoutMs: 1000 }],
      process.cwd(), AbortSignal.timeout(10000), result => results.push(result));
    assert.ok(pages > 0 && pages < 20);
    assert.deepEqual(results, [{ name: "paged", status: "failed", tools: [] }]);
    assert.deepEqual(client.tools(), []);
  } finally {
    try {
      await client.close();
      await plugin.close();
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
});

test("invalid MCP configuration is rejected before launching any configured process", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".local/tmp/mcp-invalid-"));
  const connections = new McpConnections();
  try {
    await assert.rejects(
      connections.connect(
        [
          {
            name: "first",
            command: process.execPath,
            args: [
              "-e",
              'require("fs").writeFileSync("unwanted.txt","started")',
            ],
          },
          { name: "invalid", command: "relative-command" },
        ],
        directory,
        new AbortController().signal,
      ),
    );
    const { access } = await import("node:fs/promises");
    await assert.rejects(access(resolve(directory, "unwanted.txt")));
  } finally {
    await connections.close();
    assert(directory.startsWith(resolve(".local/tmp") + sep));
    await rm(directory, { recursive: true, force: true });
  }
});
