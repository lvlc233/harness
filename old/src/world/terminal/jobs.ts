import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { runTerminal } from "./terminal.mjs";
import { atomicFileWrite } from "../../shared/atomic-file";

type Job = { id: string; command: string; status: "running" | "completed" | "failed" | "interrupted" | "unknown";
  statusDetail?: string;
  output: string; createdAt: number; finishedAt?: number; exitCode?: number };
export type JobLimits = { maxConcurrent?: number; maxJobs?: number; timeoutMs?: number };

/** Owned by one runtime; restarting never executes archived commands. */
export class TerminalJobs {
  static async inspect(directory: string, id?: string) {
    if (id && !/^[a-f\d-]{36}$/.test(id)) throw new Error("Invalid job ID");
    let names: string[];
    try { names = id ? [id + ".json"] : (await readdir(directory)).filter(name => /^[a-f\d-]{36}\.json$/.test(name)).sort(); }
    catch (error: any) { if (!id && error.code === "ENOENT") return { jobs: [], truncated: false }; throw error; }
    const jobs = [];
    for (const name of names.slice(0, 200)) {
      const path = resolve(directory, name);
      if ((await stat(path)).size > 1024 * 1024) throw new Error("Job record exceeds 1 MiB");
      const record = JSON.parse(await readFile(path, "utf8"));
      if (record.schemaVersion !== 1 || record.job?.id + ".json" !== name || typeof record.job?.output !== "string" ||
          typeof record.job?.command !== "string" || !Number.isFinite(record.job?.createdAt) ||
          !["running", "completed", "failed", "interrupted", "unknown"].includes(record.job?.status)) throw new Error("Invalid terminal job record");
      if (id) return record.job as Job;
      const { output, ...job } = record.job as Job;
      jobs.push({ ...job, outputChars: output.length });
    }
    return { jobs, truncated: names.length > 200 };
  }
  private jobs = new Map<string, Job>();
  private live = new Map<string, { controller: AbortController; task: Promise<void> }>();
  private closing = false;
  private storageFailure: unknown;
  constructor(private directory: string, private cwd: string, private limits: JobLimits = {}, private execute: typeof runTerminal = runTerminal) {
    if (!limits || typeof limits !== "object" || Array.isArray(limits) || Object.keys(limits).some(key => !["maxConcurrent", "maxJobs", "timeoutMs"].includes(key)))
      throw new Error("Invalid job limits");
    for (const [value, min, max] of [[limits.maxConcurrent ?? 4, 1, 32], [limits.maxJobs ?? 200, 1, 1000], [limits.timeoutMs ?? 300000, 1000, 300000]])
      if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error("Invalid job limits");
  }
  private async save(job: Job) {
    try { await atomicFileWrite(resolve(this.directory, job.id + ".json"), JSON.stringify({ schemaVersion: 1, job })); }
    catch (error) { this.storageFailure = error; for (const live of this.live.values()) live.controller.abort(); throw error; }
  }
  async initialize() {
    await mkdir(this.directory, { recursive: true });
    for (const name of await readdir(this.directory)) {
      if (!/^[a-f\d-]{36}\.json$/.test(name)) continue;
      const record = JSON.parse(await readFile(resolve(this.directory, name), "utf8"));
      const job = record.job as Job;
      if (record.schemaVersion !== 1 || !job || job.id + ".json" !== name || typeof job.command !== "string" || typeof job.output !== "string" ||
          !["running", "completed", "failed", "interrupted", "unknown"].includes(job.status) || !Number.isFinite(job.createdAt))
        throw new Error("Invalid terminal job record");
      if (job.status === "running") {
        job.status = "unknown";
        job.statusDetail = "The owner stopped before recording completion. The command may still be running; inspect actual processes and side effects before retrying.";
        delete job.finishedAt;
        await this.save(job);
      }
      this.jobs.set(job.id, job);
    }
  }
  get(id: string) { if (this.storageFailure) throw this.storageFailure; const job = this.jobs.get(id); if (!job) throw new Error("Job not found"); return structuredClone(job); }
  list() { return [...this.jobs.values()].map(job => this.get(job.id)); }
  async start(command: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.closing) throw new Error("Job registry closing");
    if (this.storageFailure) throw this.storageFailure;
    if (typeof command !== "string" || !command.trim() || command.length > 12000) throw new Error("Invalid command");
    if (this.live.size >= (this.limits.maxConcurrent ?? 4) || this.jobs.size >= (this.limits.maxJobs ?? 200)) throw new Error("Background job limit reached");
    const job: Job = { id: randomUUID(), command, status: "running", output: "", createdAt: Date.now() };
    const controller = new AbortController();
    const cancelStart = () => controller.abort();
    signal?.addEventListener("abort", cancelStart, { once: true });
    // Reserve admission before the first await; execution starts only after durable intent.
    const intent = this.save(job);
    const task = (async () => {
      try {
        await intent;
        const finished = structuredClone(job);
        try {
        const result = await this.execute(command, { cwd: this.cwd, signal: controller.signal, timeout: this.limits.timeoutMs ?? 300000,
          onOutput: text => { job.output += text; } });
        finished.output = result.output; finished.exitCode = result.exitCode;
        finished.status = result.exitCode === 0 ? "completed" : "failed";
      } catch (error) {
        finished.status = (error as Error & { outcomeUnknown?: boolean }).outcomeUnknown ? "unknown" : controller.signal.aborted ? "interrupted" : "failed";
        finished.output = (error as Error).message;
      }
      if (finished.status !== "unknown") finished.finishedAt = Date.now();
      await this.save(finished);
      this.jobs.set(job.id, finished);
      } finally { this.live.delete(job.id); }
    })();
    this.jobs.set(job.id, job); this.live.set(job.id, { controller, task });
    // Observe failure even if a caller never waits. wait/close still receive it.
    void task.catch(() => {});
    try { await intent; signal?.throwIfAborted(); }
    finally { signal?.removeEventListener("abort", cancelStart); }
    return this.get(job.id);
  }
  async wait(id: string, signal?: AbortSignal) {
    this.get(id); signal?.throwIfAborted();
    const task = this.live.get(id)?.task;
    if (task && signal) {
      let abort!: () => void;
      const cancelled = new Promise<never>((_accept, reject) => { abort = () => reject(signal.reason ?? new Error("Wait cancelled")); signal.addEventListener("abort", abort, { once: true }); });
      try { await Promise.race([task, cancelled]); }
      finally { signal.removeEventListener("abort", abort); }
    } else await task;
    if (this.storageFailure) throw this.storageFailure;
    return this.get(id);
  }
  async cancel(id: string) { this.get(id); this.live.get(id)?.controller.abort(); return this.wait(id); }
  async close() { this.closing = true; const live = [...this.live.values()]; live.forEach(job => job.controller.abort()); await Promise.allSettled(live.map(job => job.task)); if (this.storageFailure) throw this.storageFailure; }
}
