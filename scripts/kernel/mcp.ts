import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { KernelTool } from "./runtime";
import { harnessVersion } from "../version";

export type McpServerConfig = {
  name: string;
  command: string;
  args?: string[];
  envVars?: string[];
};
export function validateMcpServers(
  value: unknown,
): asserts value is McpServerConfig[] {
  if (!Array.isArray(value) || value.length > 16)
    throw new Error("Invalid MCP server list");
  const names = new Set<string>();
  for (const server of value) {
    if (
      !server ||
      typeof server !== "object" ||
      Array.isArray(server) ||
      Object.keys(server).some(
        (key) => !["name", "command", "args", "envVars"].includes(key),
      ) ||
      typeof server.name !== "string" ||
      !/^[a-zA-Z0-9_-]{1,32}$/.test(server.name) ||
      names.has(server.name) ||
      typeof server.command !== "string" ||
      !isAbsolute(server.command) ||
      (server.args !== undefined &&
        (!Array.isArray(server.args) ||
          server.args.length > 128 ||
          server.args.some(
            (arg: unknown) => typeof arg !== "string" || arg.length > 32000,
          ))) ||
      (server.envVars !== undefined &&
        (!Array.isArray(server.envVars) ||
          server.envVars.some(
            (key: unknown) =>
              typeof key !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key),
          )))
    )
      throw new Error("Invalid MCP server configuration");
    names.add(server.name);
  }
}
export class McpConnections {
  private clients: Client[] = [];
  private definitions: KernelTool[] = [];
  private closed = false;
  private closing?: Promise<void>;
  async connect(servers: McpServerConfig[], cwd: string, signal: AbortSignal) {
    if (this.closed) throw new Error("MCP connections closed");
    validateMcpServers(servers);
    try {
      for (const server of servers) {
        signal.throwIfAborted();
        const env = getDefaultEnvironment();
        for (const key of server.envVars ?? [])
          if (process.env[key] !== undefined) env[key] = process.env[key]!;
        const transport = new StdioClientTransport({
          command: server.command,
          args: server.args,
          cwd,
          env,
          stderr: "pipe",
          maxBufferSize: 8 * 1024 * 1024,
        });
        transport.stderr?.on("data", () => {}); // Never mix server diagnostics or secrets into model/tool output.
        const client = new Client({
          name: "nonlinear-harness",
          version: harnessVersion,
        });
        this.clients.push(client);
        await client.connect(transport, { signal, timeout: 15000 });
        let cursor: string | undefined;
        for (let page = 0; ; page++) {
          if (page >= 32) throw new Error("MCP tool pagination exceeds budget");
          const response = await client.listTools(
            cursor ? { cursor } : undefined,
            { signal, timeout: 15000 },
          );
          for (const tool of response.tools) {
            if (this.definitions.length >= 256)
              throw new Error("MCP tool catalog exceeds budget");
            const name = `mcp_${server.name}_${createHash("sha256").update(tool.name).digest("hex").slice(0, 12)}`;
            if (this.definitions.some((existing) => existing.name === name))
              throw new Error("Duplicate MCP tool");
            this.definitions.push({
              name,
              description: `${server.name}/${tool.name}: ${(tool.description ?? "").slice(0, 4000)}`,
              parameters: tool.inputSchema,
              approval: true,
              execute: async (input, callSignal) => {
                if (this.closed) throw new Error("MCP connection closed");
                const result = await client.callTool(
                  { name: tool.name, arguments: input },
                  undefined,
                  { signal: callSignal, timeout: 120000 },
                );
                const content = Array.isArray(result.content)
                  ? result.content
                  : [];
                const text = content
                  .map((block) =>
                    block.type === "text"
                      ? String(block.text)
                      : `[MCP ${String(block.type)} content omitted: this tool surface is text-only]`,
                  )
                  .join("\n");
                if (result.isError) throw new Error(text || "MCP tool failed");
                return text;
              },
            });
          }
          cursor = response.nextCursor;
          if (!cursor) break;
        }
      }
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  tools() {
    return [...this.definitions];
  }
  async close() {
    return (this.closing ??= (async () => {
      this.closed = true;
      const results = await Promise.allSettled(
        this.clients.map((client) => client.close()),
      );
      this.clients = [];
      if (results.some((result) => result.status === "rejected"))
        throw new Error("MCP connection cleanup failed");
    })());
  }
}
