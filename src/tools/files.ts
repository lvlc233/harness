/**
 * 工作区里的文件工具：读、写、列目录。
 *
 * 所有路径相对工作区；越界直接拒绝。真正执行位置由调用方决定（例如放进沙箱）。
 */
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { Plugin } from "../harness/assembly";
import type { ToolBinding } from "./contract";
import type { ToolRegistry } from "./registry";
import { tool } from "./tool";

export function createFileTools(workspace: string): readonly ToolBinding[] {
  const root = resolve(workspace);
  const inside = (path: string) => {
    const full = resolve(root, path);
    const rel = relative(root, full);
    if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("Path is outside the workspace");
    return full;
  };

  return [
    tool("read_file", {
      description: "Read a UTF-8 text file inside the workspace.",
      input: { path: "string" as const },
      execute: async ({ path }) => {
        const full = inside(path);
        const info = await stat(full);
        if (!info.isFile()) throw new Error("Not a file");
        if (info.size > 256 * 1024) throw new Error("File is too large to read");
        return readFile(full, "utf8");
      },
    }),
    tool("write_file", {
      description: "Write a UTF-8 text file inside the workspace, creating directories as needed.",
      input: { path: "string" as const, content: "string" as const },
      execute: async ({ path, content }) => {
        const full = inside(path);
        await mkdir(dirname(full), { recursive: true });
        await writeFile(full, content, "utf8");
        return { written: path, bytes: Buffer.byteLength(content, "utf8") };
      },
    }),
    tool("list_dir", {
      description: "List entries of a directory inside the workspace.",
      input: { path: "string" as const },
      execute: async ({ path }) => {
        const entries = await readdir(inside(path), { withFileTypes: true });
        return entries.map(entry => ({ name: entry.name, kind: entry.isDirectory() ? "dir" : "file" }));
      },
    }),
  ];
}

/** 文件读写是装进"工具"这项能力的三行，不是能力本身。 */
export function fileTools(workspace: string): Plugin {
  return {
    needs: ["tools"],
    install(host) {
      const tools = host.get<ToolRegistry>("tools");
      if (!tools) throw new Error("工具能力还没有挂上");
      for (const binding of createFileTools(workspace)) host.effect(tools.add(binding));
    },
  };
}
