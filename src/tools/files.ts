/**
 * 文件工具：读、写、列目录。
 *
 * 文件放在哪、边界在哪，都是 sandbox 的事；这里只管工具的形状。
 */
import type { Plugin } from "../harness/assembly";
import type { Sandbox } from "../sandbox/sandbox";
import type { ToolBinding } from "./contract";
import type { ToolRegistry } from "./registry";
import { tool } from "./tool";

export function createFileTools(sandbox: Sandbox): readonly ToolBinding[] {
  return [
    tool("read_file", {
      description: "Read a UTF-8 text file inside the workspace.",
      input: { path: "string" as const },
      execute: ({ path }) => sandbox.read(path),
    }),
    tool("write_file", {
      description: "Write a UTF-8 text file inside the workspace, creating directories as needed.",
      input: { path: "string" as const, content: "string" as const },
      execute: async ({ path, content }) => {
        await sandbox.write(path, content);
        return { written: path, bytes: Buffer.byteLength(content, "utf8") };
      },
    }),
    tool("list_dir", {
      description: "List entries of a directory inside the workspace.",
      input: { path: "string" as const },
      execute: ({ path }) => sandbox.list(path),
    }),
  ];
}

/** 文件读写是装进"工具"这项能力的三行，不是能力本身。 */
export const fileTools: Plugin = {
  needs: ["tools", "sandbox"],
  install(host) {
    const tools = host.get<ToolRegistry>("tools");
    const sandbox = host.get<Sandbox>("sandbox");
    if (!tools) throw new Error("工具能力还没有挂上");
    if (!sandbox) throw new Error("sandbox 还没有挂上");
    for (const binding of createFileTools(sandbox)) host.effect(tools.add(binding));
  },
};
