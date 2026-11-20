/**
 * sandbox 这项能力：把执行放到一个受控的位置。
 *
 * 交出来的不是开关，是那个位置本身——读、写、列、跑都在它里面做，
 * 越界的路径根本走不到底下的文件系统。本机目录只是其中一种位置。
 */
import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";

export type SandboxEntry = Readonly<{ name: string; kind: "file" | "dir" }>;

export type RunOptions = Readonly<{
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
}>;

export type RunResult = Readonly<{
  code: number;
  stdout: string;
  stderr: string;
}>;

export type Sandbox = Readonly<{
  /** 这个位置叫什么，给人看的。 */
  name: string;
  /** 它的根。 */
  root: string;
  read(path: string): Promise<string>;
  write(path: string, content: string): Promise<void>;
  list(path: string): Promise<readonly SandboxEntry[]>;
  /** 在这个位置里跑一条命令。 */
  run(command: string, options?: RunOptions): Promise<RunResult>;
}>;

/** 读文件的上限：这个位置不交出比这更大的东西。 */
const maxReadBytes = 256 * 1024;
const maxOutputBytes = 1024 * 1024;

export function createLocalSandbox(root: string, name = "local"): Sandbox {
  const base = resolve(root);

  function inside(path: string): string {
    const full = resolve(base, path);
    const rel = relative(base, full);
    if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`路径越界：${path}`);
    return full;
  }

  return {
    name,
    root: base,

    async read(path) {
      const full = inside(path);
      const info = await stat(full);
      if (!info.isFile()) throw new Error(`不是文件：${path}`);
      if (info.size > maxReadBytes) throw new Error(`文件太大，读不了：${path}`);
      return readFile(full, "utf8");
    },

    async write(path, content) {
      const full = inside(path);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, content, "utf8");
    },

    async list(path) {
      const entries = await readdir(inside(path), { withFileTypes: true });
      return entries.map(entry => ({
        name: entry.name,
        kind: entry.isDirectory() ? "dir" as const : "file" as const,
      }));
    },

    run(command, options = {}) {
      const { cwd, timeoutMs, env, signal } = options;
      if (!command.trim()) return Promise.reject(new TypeError("命令不能为空"));
      if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1))
        return Promise.reject(new RangeError("超时必须是正整数毫秒"));
      signal?.throwIfAborted();

      return new Promise<RunResult>((resolveRun, rejectRun) => {
        const child = spawn(command, [], {
          cwd: cwd === undefined ? base : inside(cwd),
          env: { ...process.env, ...env },
          shell: true,
          windowsHide: true,
        });

        let stdout = "";
        let stderr = "";
        let settled = false;
        let timer: NodeJS.Timeout | undefined;

        const finish = (result: RunResult) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolveRun(result);
        };
        const fail = (error: unknown) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          rejectRun(error);
        };
        const onAbort = () => {
          child.kill("SIGKILL");
          fail(signal?.reason ?? new Error("命令被取消"));
        };

        // 输出只保留前面一段；超了就不再加，免得一条命令撑爆内存。
        const collect = (chunk: Buffer, add: (text: string) => void) => {
          add(chunk.toString("utf8"));
        };
        child.stdout.on("data", (chunk: Buffer) => {
          if (stdout.length < maxOutputBytes) collect(chunk, text => { stdout += text; });
        });
        child.stderr.on("data", (chunk: Buffer) => {
          if (stderr.length < maxOutputBytes) collect(chunk, text => { stderr += text; });
        });

        child.on("error", fail);
        child.on("close", code => finish({ code: code ?? -1, stdout, stderr }));

        if (timeoutMs !== undefined) {
          timer = setTimeout(() => {
            child.kill("SIGKILL");
            finish({ code: -1, stdout, stderr });
          }, timeoutMs);
        }
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}
