import { realpath, stat, open, mkdir } from "node:fs/promises";
import { resolve, relative, isAbsolute, sep, dirname } from "node:path";
import { HarnessProjects } from "../world/projects";
import { dockerTerminalContext, runTerminal } from "../world/terminal/terminal.mjs";
import { ToolPermissionError, type KernelTool } from "./loop";
import { withFileLock } from "../shared/file-locks";
import { atomicFileWrite } from "../shared/atomic-file";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import picomatch from "picomatch";
import type { FileCheckpoints } from "./checkpoints";
const execute = promisify(execFile);

const text = (input: Record<string, unknown>, key: string) => {
  if (typeof input[key] !== "string") throw new Error(`Missing string: ${key}`);
  return input[key] as string;
};
const schema = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const string = { type: "string" };
export function workspaceTools(
  cwd: string,
  permission: "ask" | "workspace" | "full" | (() => "ask" | "workspace" | "full"),
  protectedPaths: string[] = [],
  checkpoints?: FileCheckpoints,
  executeTerminal: typeof runTerminal = runTerminal,
  dockerTerminal = false,
): KernelTool[] {
  const projects = new HarnessProjects("", cwd);
  const writeApproval = typeof permission === "function" ? () => permission() === "ask" : permission === "ask";
  const observations = new Map<string, string>();
  const fingerprint = (text: string) =>
    createHash("sha256").update(text).digest("hex");
  const assertInside = (root: string, target: string) => {
    const rel = relative(root, target);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep))
      throw new ToolPermissionError("Workspace boundary denied: Path outside project");
  };
  const inside = async (path: string, creating = false) => {
    const root = await realpath(cwd),
      target = resolve(root, path);
    let full: string;
    try {
      full = creating
        ? resolve(
            await realpath(dirname(target)),
            target.slice(dirname(target).length + 1),
          )
        : await realpath(target);
    } catch (error) {
      if (creating && (error as NodeJS.ErrnoException).code === "ENOENT") assertInside(root, target);
      throw error;
    }
    assertInside(root, full);
    for (const path of [...protectedPaths, resolve(cwd, ".git")]) {
      let canonical: string;
      try {
        canonical = await realpath(path);
      } catch (error: any) {
        if (error.code !== "ENOENT") throw error;
        canonical = resolve(path);
      }
      const within = relative(canonical, full);
      if (
        !isAbsolute(within) &&
        within !== ".." &&
        !within.startsWith(".." + sep)
      )
        throw new ToolPermissionError("Path is reserved for kernel or version-control state");
    }
    return full;
  };
  const tools: KernelTool[] = [
    {
      name: "mkdir",
      sideEffect: true,
      description: "Create one project directory. Its parent must exist. Existing paths fail; kernel and version-control directories are protected.",
      parameters: schema({ path: string }, ["path"]),
      approval: writeApproval,
      async execute(input, signal) {
        signal.throwIfAborted();
        const path = text(input, "path"), target = await inside(path, true);
        return withFileLock(target, async () => {
          signal.throwIfAborted();
          await mkdir(target);
          return JSON.stringify({ path, created: true });
        }, signal);
      },
    },
    {
      name: "stat",
      description: "Inspect size, modification time and file/directory kind within the project without reading the body.",
      parameters: schema({ path: string }, ["path"]),
      approval: false,
      async execute(input, signal) {
        signal.throwIfAborted();
        const path = text(input, "path"), info = await stat(await inside(path));
        signal.throwIfAborted();
        return JSON.stringify({ path, size: info.size, modifiedAt: info.mtime.toISOString(), kind: info.isDirectory() ? "directory" : info.isFile() ? "file" : "other" });
      },
    },
    {
      name: "glob",
      description:
        "Find project files by glob pattern, e.g. **/*.ts. Paths are relative to project root. Respects ignore files, skips hidden paths, dependencies and kernel state; returns bounded results with explicit truncation.",
      parameters: schema(
        { pattern: { type: "string", minLength: 1, maxLength: 500 } },
        ["pattern"],
      ),
      approval: false,
      async execute(input, signal) {
        const pattern = text(input, "pattern");
        if (!pattern.trim() || pattern.length > 500 || pattern.includes("\0"))
          throw new Error("Invalid glob pattern");
        signal.throwIfAborted();
        const matches = picomatch(pattern, { nonegate: true });
        let stdout: string;
        try {
          ({ stdout } = await execute(
            "rg",
            [
              "--files",
              "--null",
              "--glob",
              "!node_modules/**",
              "--glob",
              "!.git/**",
              "--glob",
              "!.local/**",
              "--",
              ".",
            ],
            {
              cwd,
              signal,
              timeout: 10000,
              maxBuffer: 1024 * 1024,
              windowsHide: true,
            },
          ));
        } catch (error: any) {
          signal.throwIfAborted();
          if (error.code === 1 && !error.stdout && !error.stderr)
            return JSON.stringify({ paths: [], truncated: false });
          throw new Error(
            "File discovery failed or exceeded its 1 MiB/10 second budget; narrow the pattern and verify ripgrep is installed",
          );
        }
        const paths: string[] = [];
        let truncated = false,
          scanned = 0;
        for (const path of stdout.split("\0").filter(Boolean)) {
          signal.throwIfAborted();
          if (++scanned > 10000) {
            truncated = true;
            break;
          }
          if (
            !matches(
              path
                .replace(/^\.([\\/])/, "")
                .split(sep)
                .join("/"),
            )
          )
            continue;
          try {
            const full = await inside(path);
            if ((await stat(full)).isFile()) {
              if (paths.length >= 200) {
                truncated = true;
                break;
              }
              paths.push(relative(cwd, full).split(sep).join("/"));
            }
          } catch (error: any) {
            if (error.code && !["ENOENT", "ENOTDIR"].includes(error.code))
              throw error;
          }
        }
        return JSON.stringify({ paths, truncated });
      },
    },
    {
      name: "read",
      description: "Read UTF-8 text in project. Files up to 1 MiB.",
      parameters: schema({ path: string }, ["path"]),
      approval: false,
      async execute(input) {
        const target = await inside(text(input, "path"));
        const value = (await projects.fileText("kernel", text(input, "path")))
          .text;
        observations.set(target, fingerprint(value));
        return value;
      },
    },
    {
      name: "list",
      description:
        "List project directory; excludes dependencies and internal storage.",
      parameters: schema({ path: string }, []),
      approval: false,
      async execute(input) {
        const path = typeof input.path === "string" ? input.path : "";
        await inside(path);
        const tree = await projects.tree("kernel", path);
        const visible = await Promise.all(
          tree.entries.map(async (entry) => {
            try {
              await inside(entry.path);
              return entry;
            } catch {
              return null;
            }
          }),
        );
        return JSON.stringify({ ...tree, entries: visible.filter(Boolean) });
      },
    },
    {
      name: "search",
      description: "Search literal text in project with ripgrep.",
      parameters: schema({ query: string }, ["query"]),
      approval: false,
      async execute(input) {
        const matches = await projects.search("kernel", text(input, "query"));
        const visible = await Promise.all(
          matches.map(async (match) => {
            try {
              await inside(match.path);
              return match;
            } catch {
              return null;
            }
          }),
        );
        return JSON.stringify(visible.filter(Boolean));
      },
    },
    {
      name: "write",
      sideEffect: true,
      description:
        "Create or replace a UTF-8 project file. Parent directory must exist. Before replacing, use read in this run, then provide expected text. Changed files must be read again.",
      parameters: schema({ path: string, text: string, expected: string }, [
        "path",
        "text",
      ]),
      approval: writeApproval,
      async execute(input, signal) {
        const path = text(input, "path"),
          content = text(input, "text");
        if (Buffer.byteLength(content) > 1024 * 1024)
          throw new Error("File exceeds 1 MiB");
        let existing = false;
        try {
          await stat(await inside(path));
          existing = true;
        } catch (error: any) {
          if (error.code !== "ENOENT") throw error;
        }
        const target = await inside(path, !existing);
        return withFileLock(target, async () => {
          signal.throwIfAborted();
          let mode = 0o666;
          let before: string | null = null;
          if (existing) {
            const handle = await open(target, "r");
            try {
              const info = await handle.stat();
              mode = info.mode & 0o777;
              if (info.size > 1024 * 1024)
                throw new Error("File exceeds 1 MiB");
              const bytes = await handle.readFile();
              if (bytes.includes(0)) throw new Error("File is not text");
              const previous = new TextDecoder("utf-8", { fatal: true }).decode(
                bytes,
              );
              if (observations.get(target) !== fingerprint(previous))
                throw new Error(
                  "Read this file before replacing it; it may have changed since your last read",
                );
              if (
                typeof input.expected !== "string" ||
                previous !== input.expected
              )
                throw new Error(
                  "File changed or expected content missing; read again before writing",
                );
              before = bytes.toString("utf8");
            } finally {
              await handle.close();
            }
          }
          const checkpoint = await checkpoints?.prepare(relative(await realpath(cwd), target), before, content, mode, signal);
          if (checkpoint && before !== null) {
            if (await inside(path) !== target) throw new Error("File path changed during checkpoint preparation");
            const expected = Buffer.from(before, "utf8");
            const current = await open(target, "r");
            try {
              const info = await current.stat();
              const actual = Buffer.alloc(expected.length);
              const { bytesRead } = await current.read(actual, 0, actual.length, 0);
              if (info.size !== expected.length || (info.mode & 0o777) !== mode ||
                  bytesRead !== expected.length || !actual.equals(expected))
                throw new Error("File changed during checkpoint preparation");
            } finally {
              await current.close();
            }
          }
          await atomicFileWrite(target, content, {
            mode,
            createOnly: !existing,
            signal,
          });
          observations.set(target, fingerprint(content));
          if (checkpoint) await checkpoints!.applied(checkpoint);
          return `Written ${Buffer.byteLength(content)} bytes to ${path}`;
        }, signal);
      },
    },
    {
      name: "edit",
      sideEffect: true,
      description:
        "Replace exactly one matching text occurrence in a project file; ambiguity fails.",
      parameters: schema({ path: string, old: string, replacement: string }, [
        "path",
        "old",
        "replacement",
      ]),
      approval: writeApproval,
      async execute(input, signal) {
        const path = text(input, "path"),
          target = await inside(path);
        if ((await stat(target)).size > 1024 * 1024)
          throw new Error("File exceeds 1 MiB");
        const previous = (await projects.fileText("kernel", path)).text,
          old = text(input, "old");
        const index = previous.indexOf(old);
        if (!old || index < 0 || previous.indexOf(old, index + 1) >= 0)
          throw new Error("Edit anchor must match exactly once");
        const write = tools.find((t) => t.name === "write")!;
        return write.execute(
          {
            path,
            text:
              previous.slice(0, index) +
              text(input, "replacement") +
              previous.slice(index + old.length),
            expected: previous,
          },
          signal,
        );
      },
    },
    {
      name: "terminal",
      description: "Execute a command in project after explicit approval. " + (dockerTerminal
        ? dockerTerminalContext
        : `Runs as host user, without OS sandbox. ${process.platform === "win32" ? "Use cmd.exe syntax." : "Use bash syntax."}`),
      ...(dockerTerminal && { approvalContext: dockerTerminalContext }),
      parameters: schema(
        {
          command: string,
          timeout_ms: { type: "integer", minimum: 1, maximum: 300000 },
        },
        ["command"],
      ),
      approval: true,
      async execute(input, signal) {
        const timeout = input.timeout_ms ?? 60000;
        if (
          !Number.isInteger(timeout) ||
          Number(timeout) < 1 ||
          Number(timeout) > 300000
        )
          throw new Error("Invalid terminal timeout");
        const result = await executeTerminal(text(input, "command"), {
          cwd,
          signal,
          timeout: Number(timeout),
        });
        if (result.exitCode !== 0)
          throw new Error(`Exit ${result.exitCode}\n${result.output}`);
        return result.output;
      },
    },
  ];
  return tools;
}
