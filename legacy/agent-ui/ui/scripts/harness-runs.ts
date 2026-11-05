import { mkdir, readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  AgentRuntime,
  RuntimeOptions,
  RuntimeFactory,
} from "./runtime-contract";
import {
  activeRun,
  type HarnessRun,
  type RunEvent,
} from "../src/domain/harness";
import type { HostEvent, RequestCard } from "../src/domain/types";
import { PublicRuntimeError } from "./runtime-contract";
import { validRunRecord } from "./run-record";
import { atomicFileWrite } from "./atomic-file";

type Runtime = AgentRuntime;
export class HarnessRuns {
  private runs = new Map<string, HarnessRun>();
  private live = new Map<
    string,
    { runtime: Runtime; controller: AbortController }
  >();
  private tasks = new Map<string, Promise<void>>();
  private listeners = new Map<string, Set<(row: RunEvent) => void>>();
  private saving: Promise<void> = Promise.resolve();
  private closing = false;
  private storageFailed = false;
  private cancelling = new Set<string>();
  private cancellations = new Map<string, Promise<void>>();
  constructor(
    private directory: string,
    private options: RuntimeOptions,
    private factory: RuntimeFactory = () => {
      throw new Error("No execution runtime configured");
    },
  ) {
    for (const value of [
      options.maxConcurrentRuns ?? 3,
      options.maxQueuedRuns ?? 100,
      options.runTimeoutMs ?? 1800000,
    ])
      if (!Number.isSafeInteger(value) || value < 1)
        throw new Error("Invalid run scheduler limits");
  }
  async initialize() {
    await mkdir(this.directory, { recursive: true });
    for (const name of await readdir(this.directory)) {
      if (!/^[a-f\d-]{36}\.json$/.test(name)) continue;
      const value: unknown = JSON.parse(
        await readFile(resolve(this.directory, name), "utf8"),
      );
      if (!validRunRecord(value) || value.id + ".json" !== name)
        throw new Error("运行记录损坏，请保留记录并检查备份。");
      if (["queued", "running", "waiting"].includes(value.status)) {
        value.status = "interrupted";
        const pending = new Map<string, RequestCard>();
        for (const row of value.events)
          if (row.event.type === "request")
            pending.set(row.event.request.id, row.event.request);
        for (const request of pending.values())
          if (request.status === "pending")
            value.events.push({
              seq: value.events.length + 1,
              time: Date.now(),
              event: {
                type: "request",
                request: { ...request, status: "expired" },
              },
            });
        value.events.push({
          seq: value.events.length + 1,
          time: Date.now(),
          event: {
            type: "error",
            message: "服务已重启，本轮执行中断；请查看已完成操作，再明确重试。",
          },
        });
        value.events.push({
          seq: value.events.length + 1,
          time: Date.now(),
          event: { type: "done" },
        });
      }
      this.runs.set(value.id, value);
      await this.persist(value);
    }
    this.drain();
  }
  list(workspaceId?: string) {
    return [...this.runs.values()]
      .filter((r) => !workspaceId || r.workspaceId === workspaceId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(({ prompt: _prompt, transcript: _transcript, events, ...run }) => ({
        ...run,
        eventCount: events.length,
        pending: this.requests(run.id),
      }));
  }
  status() {
    const counts = {
      queued: 0,
      running: 0,
      waiting: 0,
      completed: 0,
      failed: 0,
      stopped: 0,
      interrupted: 0,
    };
    for (const run of this.runs.values()) counts[run.status]++;
    return {
      accepting: !this.closing && !this.storageFailed,
      closing: this.closing,
      storageHealthy: !this.storageFailed,
      counts,
      activeProcesses: this.live.size,
    };
  }
  get(id: string) {
    const run = this.runs.get(id);
    if (!run) throw new Error("运行不存在。");
    return structuredClone(run);
  }
  requests(id: string) {
    const requests = new Map<string, RequestCard>();
    for (const row of this.runs.get(id)?.events ?? [])
      if (row.event.type === "request")
        requests.set(row.event.request.id, row.event.request);
    return [...requests.values()].filter(
      (request) => request.status === "pending",
    );
  }
  async create(
    input: Pick<
      HarnessRun,
      "workspaceId" | "boxId" | "prompt" | "cwd" | "permission"
    > &
      Pick<HarnessRun, "transcript" | "resumedFrom">,
  ) {
    if (this.closing || this.storageFailed)
      throw new Error("服务正在关闭或运行记录无法保存，暂不启动新任务。");
    if (
      [...this.runs.values()].filter((run) => run.status === "queued").length >=
      (this.options.maxQueuedRuns ?? 100)
    )
      throw new Error("运行队列已满，请等待或取消排队任务。");
    if (
      [...this.runs.values()].some(
        (r) =>
          r.workspaceId === input.workspaceId &&
          r.boxId === input.boxId &&
          activeRun(r.status),
      )
    )
      throw new Error("此会话已有未结束的运行，请在运行面板恢复查看。");
    const now = Date.now();
    const run: HarnessRun = {
      ...input,
      id: randomUUID(),
      model: this.options.model,
      status: "queued",
      createdAt: now,
      updatedAt: now,
      events: [],
      capabilities: { steering: this.options.supportsSteering ?? false },
    };
    this.runs.set(run.id, run);
    await this.persist(run);
    this.drain();
    return this.get(run.id);
  }
  async resume(id: string, prompt: string) {
    const previous = this.get(id);
    if (activeRun(previous.status)) throw new Error("请先结束原运行。");
    if (!previous.transcript?.length)
      throw new Error("原运行没有可续接的原始上下文。");
    if (typeof prompt !== "string" || !prompt.trim())
      throw new Error("续接需要明确的新指令。");
    return this.create({
      workspaceId: previous.workspaceId,
      boxId: previous.boxId,
      cwd: previous.cwd,
      permission: previous.permission,
      prompt,
      transcript: [
        ...previous.transcript,
        ...(previous.steering ?? [])
          .filter((instruction) => instruction.status === "queued")
          .map((instruction) => ({
            role: "user" as const,
            content: instruction.text,
            instructionId: instruction.id,
          })),
      ],
      resumedFrom: previous.id,
    });
  }
  async steer(id: string, text: string) {
    const run = this.runs.get(id),
      live = this.live.get(id);
    if (!run || !live?.runtime.steer || !activeRun(run.status))
      throw new Error("此运行当前不支持补充指令。");
    if (typeof text !== "string" || !text.trim() || text.length > 32000)
      throw new Error("补充指令需为1至32000字符。");
    const instruction = {
      id: randomUUID(),
      text,
      queuedAt: Date.now(),
      status: "queued" as "queued" | "delivered" | "rejected",
    };
    (run.steering ??= []).push(instruction);
    const label = "补充指令 · " + instruction.id;
    await this.record(run, {
      type: "activity",
      label,
      detail: text,
      status: "running",
    });
    try {
      if (!activeRun(run.status) || live.controller.signal.aborted)
        throw new Error("运行已结束，补充指令未交付。");
      await live.runtime.steer(text, instruction.id);
      await this.record(run, {
        type: "activity",
        label,
        detail: "已排队，将在下一次模型推理前应用：\n" + text,
        status: "done",
      });
    } catch (error) {
      instruction.status = "rejected";
      await this.record(run, {
        type: "activity",
        label,
        detail: "补充指令未交付，请检查运行状态。",
        status: "error",
      });
      throw error;
    }
  }
  private async persist(run: HarnessRun) {
    const text = JSON.stringify(run);
    const task = this.saving.then(async () => {
      await atomicFileWrite(resolve(this.directory, run.id + ".json"), text);
    });
    this.saving = task.catch(() => {});
    try {
      await task;
    } catch (error) {
      this.storageFailed = true;
      for (const live of this.live.values())
        live.controller.abort(new Error("运行记录保存失败，执行已停止。"));
      throw error;
    }
  }
  private record(run: HarnessRun, event: HostEvent) {
    const row = { seq: run.events.length + 1, time: Date.now(), event };
    run.events.push(row);
    run.updatedAt = row.time;
    if (event.type === "request" && event.request.status === "pending")
      run.status = "waiting";
    return this.persist(run).then(() => {
      for (const listener of this.listeners.get(run.id) ?? []) listener(row);
    });
  }
  private drain() {
    if (this.closing || this.storageFailed) return;
    for (const run of [...this.runs.values()].sort(
      (a, b) => a.createdAt - b.createdAt,
    )) {
      if (this.live.size >= (this.options.maxConcurrentRuns ?? 3)) break;
      if (run.status !== "queued" || this.cancelling.has(run.id)) continue;
      run.status = "running";
      let runtime: Runtime;
      try {
        runtime = this.factory(
          {
            ...this.options,
            cwd: run.cwd,
            permission: run.permission,
            sessionId: JSON.stringify([run.workspaceId, run.boxId]),
            history: run.transcript,
            env: this.options.env,
          },
          async (messages) => {
            run.transcript = structuredClone(messages);
            const delivered = new Set(
              messages.map((message) => message.instructionId).filter(Boolean),
            );
            for (const instruction of run.steering ?? [])
              if (delivered.has(instruction.id))
                instruction.status = "delivered";
            await this.persist(run);
          },
        );
      } catch (error) {
        runtime = {
          async run() {
            throw error;
          },
          async stop() {},
          async respond() {
            throw new Error("Runtime unavailable");
          },
        };
      }
      const controller = new AbortController();
      this.live.set(run.id, { runtime, controller });
      const task = this.execute(run, runtime, controller);
      this.tasks.set(run.id, task);
      void task.finally(() => this.tasks.delete(run.id)).catch(() => {});
    }
  }
  private async execute(
    run: HarnessRun,
    runtime: Runtime,
    controller: AbortController,
  ) {
    const timer = setTimeout(
      () => controller.abort(new Error("运行已达到配置的时限，已停止。")),
      this.options.runTimeoutMs ?? 1800000,
    );
    let failure = false;
    let terminal: HarnessRun["status"] = "completed";
    try {
      await this.persist(run);
      await runtime.run(
        run.prompt,
        (event) => {
          if (event.type === "done") return;
          if (event.type === "error") failure = true;
          void this.record(run, event).catch(() =>
            controller.abort(new Error("运行记录保存失败，已停止执行。")),
          );
        },
        controller.signal,
      );
      terminal = failure ? "failed" : "completed";
    } catch (error) {
      terminal = controller.signal.aborted ? "stopped" : "failed";
      await this.record(run, {
        type: "error",
        message: controller.signal.aborted
          ? String(controller.signal.reason?.message ?? "运行已停止。")
          : error instanceof PublicRuntimeError
            ? error.message
            : "Agent运行失败，已完成操作和结果保留在记录中。",
      }).catch(() => {});
    } finally {
      clearTimeout(timer);
      try {
        await runtime.stop();
      } catch {
        terminal = "failed";
        await this.record(run, {
          type: "error",
          message: "执行环境清理失败，请核对拥有的进程与已完成操作。",
        }).catch(() => {});
      }
      this.live.delete(run.id);
      for (const request of this.requests(run.id))
        await this.record(run, {
          type: "request",
          request: { ...request, status: "expired" },
        }).catch(() => {});
      run.status = this.storageFailed ? "failed" : terminal;
      try {
        await this.record(run, { type: "done" });
      } catch {
        run.status = "failed";
        if (run.events.at(-1)?.event.type === "done") run.events.pop();
        for (const event of [
          {
            type: "error",
            message: "运行记录保存失败，执行已停止；本次结果未确认落盘。",
          },
          { type: "done" },
        ] as HostEvent[]) {
          const row = { seq: run.events.length + 1, time: Date.now(), event };
          run.events.push(row);
          for (const listener of this.listeners.get(run.id) ?? [])
            listener(row);
        }
      }
      this.drain();
    }
  }
  async respond(
    id: string,
    requestId: string,
    response: {
      decision?: "allow-once" | "deny";
      answers?: Record<string, string>;
    },
  ) {
    const live = this.live.get(id),
      run = this.runs.get(id),
      request = this.requests(id).find((r) => r.id === requestId);
    if (!run || !live || !request || !activeRun(run.status))
      throw new Error("请求已过期或不属于此运行。");
    if (!response || typeof response !== "object" || Array.isArray(response))
      throw new Error("请求响应格式错误。");
    if (request.kind === "approval") {
      if (
        !["allow-once", "deny"].includes(response.decision ?? "") ||
        response.answers !== undefined
      )
        throw new Error("审批必须明确允许本次或拒绝。");
    } else {
      const answers = response.answers;
      if (
        response.decision !== undefined ||
        !answers ||
        typeof answers !== "object" ||
        Array.isArray(answers) ||
        Object.entries(answers).some(
          ([key, value]) =>
            typeof value !== "string" ||
            !request.fields.some((field) => field.id === key),
        ) ||
        request.fields.some(
          (field) => field.required && !answers[field.id]?.trim(),
        )
      )
        throw new Error("请填写有效的问题回答。");
    }
    // Persist the user's decision before releasing any tool execution.
    await this.record(run, {
      type: "request",
      request: {
        ...request,
        status: "resolved",
        ...(request.kind === "approval"
          ? { decision: response.decision }
          : { answers: response.answers }),
      },
    });
    if (live.controller.signal.aborted)
      throw new Error("运行已停止，已记录的决定未交付执行。");
    try {
      await live.runtime.respond(requestId, response);
    } catch (error) {
      live.controller.abort(
        new Error("审批决定交付失败，执行已停止；请核对记录。"),
      );
      throw error;
    }
    if (activeRun(run.status))
      run.status = this.requests(id).length ? "waiting" : "running";
    await this.persist(run);
  }
  async cancel(id: string) {
    const existing = this.cancellations.get(id);
    if (existing) return existing;
    const task = this.cancelRun(id);
    this.cancellations.set(id, task);
    try {
      await task;
    } finally {
      this.cancellations.delete(id);
    }
  }
  private async cancelRun(id: string) {
    const run = this.runs.get(id);
    if (!run) throw new Error("运行不存在。");
    if (!activeRun(run.status)) return;
    const live = this.live.get(id);
    if (live) {
      live.controller.abort(new Error("用户已停止运行。"));
      await live.runtime.stop();
    } else {
      this.cancelling.add(id);
      try {
        await this.record(run, { type: "error", message: "已取消排队。" });
        run.status = "stopped";
        await this.record(run, { type: "done" });
      } finally {
        this.cancelling.delete(id);
      }
    }
  }
  subscribe(id: string, listener: (row: RunEvent) => void) {
    this.get(id);
    let set = this.listeners.get(id);
    if (!set) this.listeners.set(id, (set = new Set()));
    set.add(listener);
    return () => {
      set!.delete(listener);
      if (!set!.size) this.listeners.delete(id);
    };
  }
  async close() {
    this.closing = true;
    await Promise.all([...this.live.keys()].map((id) => this.cancel(id)));
    await Promise.allSettled(this.tasks.values());
    await this.saving;
  }
}
