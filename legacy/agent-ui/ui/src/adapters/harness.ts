import type { ConversationHost, HostEvent } from "../domain/types";
import { dshPrompt } from "./local-dsh";
let available = false;
export const harnessAvailable = () => available;
export function registerHarnessRuntime() {
  available = true;
}

export async function harnessApi<T = any>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await fetch("/api/harness/" + path, {
    ...init,
    credentials: "omit",
    redirect: "error",
    headers: { "content-type": "application/json", ...init.headers },
  });
  const value = await response.json();
  if (!response.ok)
    throw new Error(value.error || `请求失败：${response.status}`);
  return value;
}
export function createHarnessHost(model: string): ConversationHost {
  const requests = new Map<string, string>();
  return {
    label: "Harness",
    capabilities: {
      models: [
        {
          id: model,
          label:
            model === "deepseek-v4.1-flash"
              ? "DeepSeek V4.1 Flash · Harness"
              : `${model} · Harness`,
        },
      ],
      attachments: true,
      voice: false,
      permissionControl: true,
      workbench: true,
    },
    validateInput(box, message) {
      dshPrompt(box, message);
    },
    async send({ workspaceId, box, message, signal }, emit) {
      // Do not lose a created run ID when Stop races with admission.
      const { id } = await harnessApi<{ id: string }>("runs", {
        method: "POST",
        body: JSON.stringify({
          workspaceId,
          boxId: box.id,
          permission: box.permission,
          prompt: dshPrompt(box, message),
        }),
      });
      const cancel = () => {
        void harnessApi(`runs/${id}/cancel`, {
          method: "POST",
          body: "{}",
        }).catch(() => {});
      };
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) {
        cancel();
        signal.throwIfAborted();
      }
      emit({ type: "run", id });
      let done = false,
        failure = "";
      try {
        const response = await fetch(`/api/harness/runs/${id}/events`, {
          signal,
          credentials: "omit",
          redirect: "error",
        });
        if (!response.ok || !response.body)
          throw new Error("运行事件暂不可用，请到项目与运行查看任务状态。");
        const reader = response.body.getReader(),
          decoder = new TextDecoder();
        let buffer = "";
        try {
          while (true) {
            const part = await reader.read();
            buffer += decoder.decode(part.value, { stream: !part.done });
            if (buffer.length > 2 * 1024 * 1024)
              throw new Error("运行事件过大。");
            let end;
            while ((end = buffer.indexOf("\n")) >= 0) {
              const line = buffer.slice(0, end).trim();
              buffer = buffer.slice(end + 1);
              if (!line) continue;
              const event = JSON.parse(line).event as HostEvent;
              if (event.type === "request") requests.set(event.request.id, id);
              if (event.type === "error") failure = event.message;
              if (event.type === "done") done = true;
              emit(event);
            }
            if (part.done) break;
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        if (failure) throw new Error(failure);
        if (!done)
          throw new Error(
            "连接中断；任务可能仍在执行，请到项目与运行恢复查看。",
          );
      } finally {
        signal.removeEventListener("abort", cancel);
        for (const [key, value] of requests)
          if (value === id) requests.delete(key);
      }
    },
    async respond(requestId, response, signal) {
      const id = requests.get(requestId);
      if (!id) throw new Error("请求已过期，请在运行记录查看当前待办。");
      await harnessApi(`runs/${id}/respond`, {
        method: "POST",
        body: JSON.stringify({ requestId, response }),
        signal,
      });
    },
  };
}
