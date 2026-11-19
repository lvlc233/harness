import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, realpath, unlink } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { atomicFileWrite } from "../shared/atomic-file";
import { OutputStore } from "./outputs";
import { withFileLock } from "../shared/file-locks";

const checkpointId = /^[a-f\d-]{36}$/;
type RestoreDirection = "undo" | "redo";
type RestoreFile = { path: string; expected: string | null; replacement: string | null; mode: number; expectedMode: number | null };
type FileCheckpoint = {
  schemaVersion: 1;
  id: string;
  path: string;
  time: number;
  mode: number;
  before: string | null;
  after: string;
  status: "prepared" | "applied";
  sequence?: number;
};

/** File images are saved before publishing the corresponding project write. */
export class FileCheckpoints {
  private readonly directory: string;
  private readonly outputs: OutputStore;
  private sequence = 0;
  constructor(private readonly storage: string, private readonly runId: string, private readonly cwd: string) {
    if (!checkpointId.test(runId)) throw new Error("Invalid checkpoint run ID");
    this.directory = resolve(storage, "checkpoints", runId);
    this.outputs = new OutputStore(storage, cwd);
  }

  async prepare(path: string, previous: string | null, next: string, mode: number, signal: AbortSignal) {
    const before = previous === null ? null : await this.outputs.preserve(previous, signal);
    const after = await this.outputs.preserve(next, signal);
    await mkdir(this.directory, { recursive: true });
    const record: FileCheckpoint = {
      schemaVersion: 1, id: randomUUID(), path, time: Date.now(), mode, before, after, status: "prepared", sequence: ++this.sequence,
    };
    await atomicFileWrite(this.file(record.id), JSON.stringify(record), { signal, createOnly: true });
    return record;
  }

  async applied(record: FileCheckpoint) {
    await atomicFileWrite(this.file(record.id), JSON.stringify({ ...record, status: "applied" }));
  }

  async list() {
    let entries: string[];
    try {
      entries = await readdir(this.directory);
    } catch (error: any) {
      if (error.code === "ENOENT") return { entries: [], truncated: false };
      throw error;
    }
    const ids = entries.filter(name => name.endsWith(".json") && checkpointId.test(name.slice(0, -5)));
    const records: FileCheckpoint[] = [];
    for (const name of ids.slice(0, 500)) {
      records.push(JSON.parse(await readFile(resolve(this.directory, name), "utf8")));
    }
    records.sort((a, b) => a.sequence !== undefined && b.sequence !== undefined
      ? a.sequence - b.sequence : a.time - b.time || a.id.localeCompare(b.id));
    return { entries: records, truncated: ids.length > records.length };
  }

  async restore(id: string, direction: RestoreDirection, confirm?: string, protectedPaths: string[] = []) {
    if (!checkpointId.test(id) || !["undo", "redo"].includes(direction)) throw new Error("Invalid restore request");
    const record: FileCheckpoint = JSON.parse(await readFile(this.file(id), "utf8"));
    if (record.id !== id || record.schemaVersion !== 1 || record.status !== "applied" ||
        !Number.isInteger(record.mode) || record.mode < 0 || record.mode > 0o777)
      throw new Error("Restore requires an applied file checkpoint");
    const expected = direction === "undo" ? record.after : record.before;
    const replacement = direction === "undo" ? record.before : record.after;
    const plan = { id, path: record.path, direction, expected, replacement };
    const confirmation = createHash("sha256").update(JSON.stringify(plan)).digest("hex");
    if (confirm === undefined) return { ...plan, confirmation, applied: false as const };
    if (confirm !== confirmation) throw new Error("Restore confirmation does not match the preview");
    const operation = await this.restoreOperation({
      path: record.path, expected, replacement, mode: record.mode, expectedMode: record.before === null ? null : record.mode,
    }, protectedPaths);
    await withFileLock(operation.target, operation.publish);
    return { ...plan, applied: true as const };
  }

  async restoreRun(direction: RestoreDirection, confirm?: string, protectedPaths: string[] = [], priorRuns: string[] = []) {
    if (!["undo", "redo"].includes(direction)) throw new Error("Invalid restore direction");
    const runIds = [...priorRuns, this.runId];
    const entries: FileCheckpoint[] = [];
    for (const id of runIds) {
      const result = await (id === this.runId ? this : new FileCheckpoints(this.storage, id, this.cwd)).list();
      if (result.truncated || entries.length + result.entries.length > 500)
        throw new Error("Batch restore exceeds the 500-checkpoint limit");
      entries.push(...result.entries);
    }
    if (!entries.length || entries.some(record => record.status !== "applied"))
      throw new Error("Batch restore requires a complete set of applied checkpoints");
    const grouped = new Map<string, FileCheckpoint[]>();
    for (const record of entries) {
      const key = process.platform === "win32" ? record.path.toLowerCase() : record.path;
      const chain = grouped.get(key) ?? [];
      const previous = chain.at(-1);
      if (previous && (previous.after !== record.before ||
          (previous.sequence === undefined && record.sequence === undefined && previous.time === record.time)))
        throw new Error("File checkpoint history is not continuous: " + record.path);
      chain.push(record);
      grouped.set(key, chain);
    }
    if (grouped.size > 100) throw new Error("Batch restore exceeds the 100-file limit");
    const files: RestoreFile[] = [];
    for (const chain of grouped.values()) {
      const first = chain[0], last = chain.at(-1)!;
      files.push({
        path: first.path, expected: direction === "undo" ? last.after : first.before,
        replacement: direction === "undo" ? first.before : last.after,
        mode: direction === "undo" ? first.mode : last.mode,
        expectedMode: first.before === null ? null : direction === "undo" ? last.mode : first.mode,
      });
    }
    files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const plan = { direction, runIds, files, checkpoints: entries.map(record => record.id) };
    const confirmation = createHash("sha256").update(JSON.stringify(plan)).digest("hex");
    if (confirm === undefined) return { ...plan, confirmation, applied: false };
    if (confirm !== confirmation) throw new Error("Restore confirmation does not match the preview");
    const operations = await Promise.all(files.map(file => this.restoreOperation(file, protectedPaths)));
    const key = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
    operations.sort((a, b) => key(a.target) < key(b.target) ? -1 : key(a.target) > key(b.target) ? 1 : 0);
    if (new Set(operations.map(operation => key(operation.target))).size !== operations.length)
      throw new Error("Batch restore contains duplicate target paths");
    const execute = async (index: number): Promise<object> => {
      if (index < operations.length)
        return withFileLock(operations[index].target, () => execute(index + 1));
      for (const operation of operations) await operation.validateTarget();
      const operationId = randomUUID();
      const directory = resolve(this.directory, "restores");
      await mkdir(directory, { recursive: true });
      const receiptPath = resolve(directory, operationId + ".json");
      const completed: string[] = [];
      let pending: string | null = null;
      const save = () => atomicFileWrite(receiptPath, JSON.stringify({ schemaVersion: 1, operationId, plan, completed, pending }));
      for (const operation of operations) {
        pending = operation.path;
        await save();
        try {
          await operation.publish();
        } catch (error) {
          return { ...plan, operationId, applied: false, completed, pending, error: (error as Error).message };
        }
        completed.push(operation.path);
        pending = null;
        await save();
      }
      return { ...plan, operationId, applied: true, completed };
    };
    return execute(0);
  }

  async receipt(id: string) {
    if (!checkpointId.test(id)) throw new Error("Invalid restoration receipt ID");
    return JSON.parse(await readFile(resolve(this.directory, "restores", id + ".json"), "utf8"));
  }

  async receiptIds() {
    const names = await readdir(resolve(this.directory, "restores")).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    const ids = names.filter(name => name.endsWith(".json") && checkpointId.test(name.slice(0, -5)))
      .map(name => name.slice(0, -5));
    return { ids: ids.slice(0, 500), truncated: ids.length > 500 };
  }

  private async restoreOperation(record: RestoreFile, protectedPaths: string[]) {
    const { expected, replacement } = record;
    if (!Number.isInteger(record.mode) || record.mode < 0 || record.mode > 0o777)
      throw new Error("Invalid checkpoint permissions");
    const root = await realpath(this.cwd);
    const target = resolve(root, record.path);
    const inside = (parent: string, child: string) => {
      const rel = relative(parent, child);
      return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
    };
    if (!record.path || isAbsolute(record.path) || !inside(root, target) || target === root)
      throw new Error("Restore path outside project");
    for (const path of [resolve(root, ".git"), this.storage, this.storage + ".lock", ...protectedPaths]) {
      const canonical = await realpath(path).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return resolve(path);
      });
      if (inside(canonical, target)) throw new Error("Restore path is reserved");
    }
    const next = replacement === null ? null : await this.outputs.readFileImage(replacement);
    const prior = expected === null ? null : await this.outputs.readFileImage(expected);
    const validateTarget = async () => {
      if (await realpath(dirname(target)) !== dirname(target)) throw new Error("Restore parent path changed");
      const info = await lstat(target).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (expected === null) {
        if (info) throw new Error("File appeared after checkpoint");
      } else {
        if (!info?.isFile() || await realpath(target) !== target || info.size > 1024 * 1024 ||
            (record.expectedMode !== null && (info.mode & 0o777) !== record.expectedMode)) throw new Error("File changed after checkpoint");
        const handle = await open(target, "r");
        try {
          const bytes = Buffer.alloc(Buffer.byteLength(prior!) + 1);
          let offset = 0;
          while (offset < bytes.length) {
            const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
          }
          if (createHash("sha256").update(bytes.subarray(0, offset)).digest("hex") !== expected)
            throw new Error("File changed after checkpoint");
        } finally { await handle.close(); }
      }
    };
    const publish = async () => {
      // Check the parent before writing the staging file, then check the target at publication.
      if (await realpath(dirname(target)) !== dirname(target)) throw new Error("Restore parent path changed");
      if (next === null) {
        await validateTarget();
        await unlink(target);
      } else {
        await atomicFileWrite(target, next, { mode: record.mode, createOnly: expected === null, beforePublish: validateTarget });
      }
    };
    return { path: record.path, target, validateTarget, publish };
  }

  private file(id: string) {
    return resolve(this.directory, id + ".json");
  }
}
