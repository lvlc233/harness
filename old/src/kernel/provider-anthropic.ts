// 保留新 Messages 适配器尚未接管的旧系统提示词投影和网关鉴权。
import { projectMessage } from "../contract/message-projection";
import type { KernelMessage } from "./loop";

function systemInstructions(history: KernelMessage[]) {
  return history.map(projectMessage)
    .flatMap(message => message.role === "system" && message.content ? [message.content] : [])
    .join("\n\n");
}

function openCodeAnthropicAuthorization(url: URL, apiKey?: string) {
  if (apiKey && url.href === "https://opencode.ai/inference/go/anthropic/v1/messages") {
    return { authorization: `Bearer ${apiKey}` };
  }
}
