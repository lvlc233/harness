import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { McpConnections } from "../scripts/kernel/mcp";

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
const server = new Server({name:'fixture',version:'1.0.0'},{capabilities:{tools:{}}});
server.setRequestHandler(ListToolsRequestSchema, async()=>({tools:[{name:'echo',description:'Echo',inputSchema:{type:'object',properties:{text:{type:'string'}},required:['text']}}]}));
server.setRequestHandler(CallToolRequestSchema, async request=>({content:[{type:'text',text:request.params.arguments.text}]}));
await server.connect(new StdioServerTransport());
`,
  );
  const connections = new McpConnections();
  try {
    await connections.connect(
      [{ name: "fixture", command: process.execPath, args: [script] }],
      directory,
      new AbortController().signal,
    );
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
  } finally {
    await connections.close();
    assert(directory.startsWith(resolve(".local/tmp") + sep));
    await rm(directory, { recursive: true, force: true });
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
