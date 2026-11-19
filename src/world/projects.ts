import {
  mkdir,
  readFile,
  stat,
  readdir,
  realpath,
} from "node:fs/promises";
import { resolve, relative, isAbsolute, sep } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { atomicFileWrite } from "../shared/atomic-file";
const execute = promisify(execFile);

export class HarnessProjects {
  private projects: Record<string, string> = {};
  private saving: Promise<void> = Promise.resolve();
  constructor(
    private file: string,
    private defaultPath: string,
  ) {}
  async initialize() {
    try {
      const data = JSON.parse(await readFile(this.file, "utf8"));
      if (
        !data ||
        typeof data !== "object" ||
        Object.values(data).some((p) => typeof p !== "string" || !isAbsolute(p))
      )
        throw new Error("项目记录格式错误。");
      this.projects = data;
    } catch (error: any) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  bindings() {
    return Object.entries(this.projects).map(([id, path]) => ({ id, path }));
  }
  hasBinding(id: string) {
    return Object.hasOwn(this.projects, id);
  }
  async root(workspaceId: string) {
    return realpath(
      Object.hasOwn(this.projects, workspaceId)
        ? this.projects[workspaceId]
        : this.defaultPath,
    );
  }
  async bind(workspaceId: string, path: string) {
    if (!isAbsolute(path)) throw new Error("请输入本机目录的绝对路径。");
    const canonical = await realpath(path);
    if (!(await stat(canonical)).isDirectory())
      throw new Error("请选择文件夹。");
    const task = this.saving.then(async () => {
      const next = { ...this.projects, [workspaceId]: canonical };
      await mkdir(resolve(this.file, ".."), { recursive: true });
      await atomicFileWrite(this.file, JSON.stringify(next));
      this.projects = next;
    });
    this.saving = task.catch(() => {});
    await task;
    return canonical;
  }
  private async target(workspaceId: string, path = "") {
    const root = await this.root(workspaceId),
      full = await realpath(resolve(root, path));
    const rel = relative(root, full);
    if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel))
      throw new Error("路径不在当前项目中。");
    return { root, full, path: rel };
  }
  async tree(workspaceId: string, path: string) {
    const target = await this.target(workspaceId, path);
    const entries = await readdir(target.full, { withFileTypes: true });
    return {
      path: target.path,
      entries: entries
        .filter((e) => ![".git", "node_modules", ".local"].includes(e.name))
        .sort(
          (a, b) =>
            Number(b.isDirectory()) - Number(a.isDirectory()) ||
            a.name.localeCompare(b.name),
        )
        .slice(0, 300)
        .map((e) => ({
          name: e.name,
          path: relative(target.root, resolve(target.full, e.name)),
          directory: e.isDirectory(),
          link: e.isSymbolicLink(),
        })),
      truncated: entries.length > 300,
    };
  }
  async fileText(workspaceId: string, path: string) {
    const target = await this.target(workspaceId, path),
      info = await stat(target.full);
    if (!info.isFile() || info.size > 1024 * 1024)
      throw new Error("仅预览1MB以内的文本文件。");
    const buffer = await readFile(target.full);
    if (buffer.includes(0)) throw new Error("该文件不是可预览的文本。");
    return {
      path: target.path,
      text: new TextDecoder("utf-8", { fatal: true }).decode(buffer),
    };
  }
  async search(workspaceId: string, query: string) {
    if (!query.trim() || query.length > 200)
      throw new Error("请输入1至200字符的搜索内容。");
    const root = await this.root(workspaceId);
    const args = [
      "--json",
      "--fixed-strings",
      "--max-count",
      "20",
      "--max-filesize",
      "1M",
      "--glob",
      "!node_modules/**",
      "--glob",
      "!.git/**",
      "--glob",
      "!.local/**",
      "--",
      query,
      ".",
    ];
    let stdout = "";
    try {
      ({ stdout } = await execute("rg", args, {
        cwd: root,
        timeout: 10000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      }));
    } catch (error: any) {
      if (error.code === 1) return [];
      throw new Error("搜索失败或结果过多，请缩小查询范围。");
    }
    return stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((r) => r.type === "match")
      .slice(0, 200)
      .map((r) => ({
        path: r.data.path.text,
        line: r.data.line_number,
        text: String(r.data.lines.text).trimEnd().slice(0, 300),
      }));
  }
  async changes(workspaceId: string, path?: string) {
    const cwd = await this.root(workspaceId);
    const git = (args: string[]) => execute("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
      cwd, windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024,
    });
    try {
      if (path !== undefined) {
        const full = resolve(cwd, path),
          rel = relative(cwd, full);
        if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) throw new Error();
        const [unstaged, staged] = await Promise.all([
          git(["--literal-pathspecs", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--", rel || "."]),
          git(["--literal-pathspecs", "diff", "--cached", "--no-color", "--no-ext-diff", "--no-textconv", "--", rel || "."]),
        ]);
        return { text: unstaged.stdout + staged.stdout, unstaged: unstaged.stdout, staged: staged.stdout };
      }
      const [prefixResult, { stdout }] = await Promise.all([
        git(["rev-parse", "--show-prefix"]),
        git(["--literal-pathspecs", "status", "--porcelain=v1", "-z", "--", "."]),
      ]);
      // Porcelain v1 paths are always relative to the repository root.
      const prefix = prefixResult.stdout.replace(/\r?\n$/, "");
      const rows = stdout.split("\0");
      const entries = [];
      for (let i = 0; i < rows.length; i++)
        if (rows[i]) {
          const row = rows[i];
          const status = row.slice(0, 2), name = row.slice(3);
          if (name.startsWith(prefix) && name.length > prefix.length)
            entries.push({ status, path: name.slice(prefix.length) });
          if (/[RC]/.test(status)) i++;
        }
      return { entries };
    } catch {
      throw new Error(
        "无法读取Git变更；请确认当前目录是Git仓库，或缩小文件范围。",
      );
    }
  }
}
