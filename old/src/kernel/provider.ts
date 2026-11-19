// 保留旧路由的预算、故障切换和网关会话语义供迁移对照。
import { createHash, randomUUID } from "node:crypto";
import { PublicRuntimeError } from "../contract/runtime";

export function requestOutputTokens(configured: number, remaining: number | undefined, minimum = 1) {
  if (remaining === undefined) return configured;
  const ceiling = Math.min(configured, remaining);
  if (ceiling < minimum)
    throw new PublicRuntimeError(`Run token budget cannot allow the protocol minimum of ${minimum} output tokens`);
  return ceiling;
}

export function openCodeSessionHeader(url: URL, sessionId?: string): Record<string, string> {
  if (url.hostname !== "opencode.ai") return {};
  const hash = createHash("sha256").update(sessionId ?? randomUUID()).digest("hex");
  return { "x-opencode-session": "nonlinear-" + hash };
}

export function providerIdentity(baseUrl: string) {
  return createHash("sha256").update(baseUrl).digest("hex");
}
