import {
  spawn,
  execFile,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import type { HostEvent } from "../src/domain/types";

export type DshOptions = {
  executable: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  provider: string;
  model: string;
  harness?: boolean;
};

export class DshTimeoutError extends Error {
  constructor() {
    super("DSH请求超时，请检查连接后重试。");
  }
}

/** One owned SDK process per turn: UI context remains authoritative and stop is isolated. */
export class DshRuntime {
  private child: ChildProcessWithoutNullStreams;
  private pending = new Map<
    number,
    {
      resolve: (value: any) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private serial = 0;
  private closed = false;
  private stopping?: Promise<void>;
  private notify?: (method: string, params: any) => void;
  private requests = new Set<string>();
  async respond(
    requestId: string,
    response: { decision?: string; answers?: Record<string, string> },
  ) {
    if (!this.requests.has(requestId))
      throw new Error("请求已过期或不属于此运行。");
    await this.request("harness/respond", { requestId, response });
    this.requests.delete(requestId);
  }
  constructor(private options: DshOptions) {
    this.child = spawn(options.executable, options.args, {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      stdio: "pipe",
    });
    // Diagnostics are intentionally not forwarded to a browser or a shared log.
    this.child.stderr.resume();
    const lines = createInterface({ input: this.child.stdout });
    lines.on("line", (line) => {
      if (line.length > 8 * 1024 * 1024) {
        void this.stop();
        return;
      }
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        return;
      }
      if (frame.jsonrpc !== "2.0") return;
      if (frame.method) this.notify?.(frame.method, frame.params);
      else {
        const request = this.pending.get(frame.id);
        if (!request) return;
        this.pending.delete(frame.id);
        clearTimeout(request.timer);
        if (frame.error)
          request.reject(
            new Error("DSH请求失败，请检查本机模型、凭据和运行时配置。"),
          );
        else request.resolve(frame.result);
      }
    });
    const fail = () => {
      this.closed = true;
      for (const request of this.pending.values()) {
        clearTimeout(request.timer);
        request.reject(new Error("DSH进程已退出或请求已停止。"));
      }
      this.pending.clear();
      lines.close();
    };
    this.child.once("error", fail);
    this.child.once("exit", fail);
    this.child.stdin.on("error", fail);
    this.child.stdout.on("error", fail);
  }
  request(method: string, params?: unknown, timeout = 45000): Promise<any> {
    if (this.closed) return Promise.reject(new Error("DSH进程不可用。"));
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new DshTimeoutError());
        void this.stop();
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
        (error) => {
          if (!error) return;
          clearTimeout(timer);
          this.pending.delete(id);
          reject(new Error("无法向DSH发送请求。"));
        },
      );
    });
  }
  async initialize() {
    const reply = await this.request("initialize", {
      cwd: this.options.cwd,
      provider: this.options.provider,
      model: this.options.model,
      maxTokens: 8192,
    });
    if (reply?.serverInfo?.name !== "deepseek-harness-sdk-runtime")
      throw new Error("DSH协议握手不匹配。");
    if (this.options.harness && !reply?.harness?.approvals)
      throw new Error("DSH审批扩展未加载。");
  }
  async run(
    prompt: string,
    emit: (event: HostEvent) => void,
    signal: AbortSignal,
  ) {
    const sessionId = `nonlinear-${randomUUID()}`;
    const seen = new Set<number>();
    const calls = new Map<string, string>();
    const callDetails = new Map<string, string>();
    let failure = false;
    const stop = () => {
      void this.stop();
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      signal.throwIfAborted();
      this.notify = (method, params) => {
        if (
          this.options.harness &&
          method === "harness.request" &&
          params?.sessionId === sessionId &&
          !signal.aborted
        ) {
          const details =
            callDetails.get(params.callId) ?? params.request.command;
          if (params.request.kind === "approval" && !details?.trim()) {
            failure = true;
            emit({
              type: "error",
              message: "审批缺少可核对的操作详情，已阻止本轮执行。",
            });
            void this.stop();
            return;
          }
          this.requests.add(params.request.id);
          emit({
            type: "request",
            request: {
              ...params.request,
              ...(params.request.kind === "approval" && details
                ? { command: details }
                : {}),
            },
          });
          return;
        }
        if (
          signal.aborted ||
          params?.sessionId !== sessionId ||
          method !== "session.event"
        )
          return;
        const event = params.event;
        if (!event || seen.has(event.seq)) return;
        seen.add(event.seq);
        if (event.type === "assistant/message") {
          const content = event.data?.message?.content;
          if (!Array.isArray(content)) return;
          for (const block of content) {
            if (block.type === "text" && typeof block.text === "string")
              emit({ type: "text", text: block.text + "\n\n" });
            if (block.type === "tool-call" && typeof block.id === "string") {
              const name = String(block.name ?? block.toolName ?? "tool");
              calls.set(block.id, name);
              const input = block.input ?? block.arguments ?? {};
              callDetails.set(
                block.id,
                (typeof input === "string"
                  ? input
                  : JSON.stringify(input)
                ).slice(0, 12000),
              );
              emit({
                type: "activity",
                label: `${name} · ${block.id}`,
                detail: (typeof input === "string"
                  ? input
                  : JSON.stringify(input)
                ).slice(0, 12000),
                status: "running",
              });
            }
          }
        }
        if (event.type === "tool/result") {
          const message = event.data?.message;
          const callId = message?.source?.callId;
          if (!calls.has(callId)) return;
          const detail = (Array.isArray(message.content) ? message.content : [])
            .filter((b: any) => b.type === "text")
            .map((b: any) => b.text)
            .join("\n")
            .slice(0, 16000);
          emit({
            type: "activity",
            label: `${calls.get(callId)} · ${callId}`,
            detail,
            status: message.isError || event.data?.isError ? "error" : "done",
          });
        }
        if (
          !this.options.harness &&
          (event.type === "approval/asked" ||
            event.type === "user-questions/asked")
        ) {
          failure = true;
          emit({
            type: "error",
            message: "本次DSH SDK接入不支持交互审批或提问，请停止后调整任务。",
          });
          stop();
        }
        if (
          event.type === "turn/end" &&
          (event.data?.error ||
            ["error", "failed", "max-tokens"].includes(
              event.data?.reason?.kind,
            ))
        )
          failure = true;
      };
      emit({
        type: "activity",
        label: "DSH运行",
        detail: `工作目录：${this.options.cwd}\n${this.options.harness ? "文件与终端按选定权限执行，等待DSH提交消息。" : "仅开放本地读取与搜索；等待DSH提交消息。"}`,
        status: "running",
      });
      await this.initialize();
      signal.throwIfAborted();
      await this.request("session/prompt", {
        sessionId,
        contentBlocks: [{ type: "text", text: prompt }],
      });
      await this.request(
        "session/wait",
        { sessionId },
        this.options.harness ? 1800000 : 300000,
      );
      signal.throwIfAborted();
      if (failure) throw new Error("DSH本轮执行失败。已收到内容仍保留。");
      emit({
        type: "activity",
        label: "DSH运行",
        detail: `工作目录：${this.options.cwd}\n本轮执行结束。`,
        status: "done",
      });
      emit({ type: "done" });
    } finally {
      signal.removeEventListener("abort", stop);
      await this.stop();
    }
  }
  async stop() {
    if (this.stopping) return this.stopping;
    if (this.child.exitCode !== null || !this.child.pid) return;
    this.closed = true;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error("DSH请求已停止。"));
    }
    this.pending.clear();
    if (process.platform === "win32" && this.child.pid)
      this.stopping = new Promise<void>((resolve) =>
        execFile(
          "taskkill",
          ["/PID", String(this.child.pid), "/T", "/F"],
          { windowsHide: true },
          () => resolve(),
        ),
      );
    else
      this.stopping = new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.child.kill("SIGKILL");
          resolve();
        }, 2000);
        this.child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        this.child.kill("SIGTERM");
      });
    await this.stopping;
  }
}
