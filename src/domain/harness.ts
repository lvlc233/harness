import type { HostEvent } from "./protocol";
const reasoningEfforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = (typeof reasoningEfforts)[number];
export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && reasoningEfforts.some(effort => effort === value);
}
export type ExecutionPolicy = {
  mode: "execute" | "plan";
  osSandbox: false;
  terminalBackend?: "host" | "docker";
  channels?: {
    terminal: "host" | "docker";
    files: "host-workspace";
    webFetch: "host-public-network";
    mcp: { name: string; transport: "stdio" | "docker" | "http" | "sse"; execution: "host" | "docker" | "remote" }[];
  };
  toolPolicy: Record<string, "ask" | "deny">;
  profile?: string;
};
export type RunStatus =
  | "queued"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "stopped"
  | "interrupted";
export type RunEvent = { seq: number; time: number; event: HostEvent };
export type TokenEstimate = { method: "utf8-bytes-v1"; inputTokens: number; outputTokens: number; totalTokens: number };
export type RunMessage = {
  generation?: { provider: string; protocol: "responses" | "chat-completions" | "anthropic-messages"; model: string };
  stopReason?: string;
  responsesReplay?: { provider: string; model: string; output: Record<string, unknown>[] };
  attemptId?: string;
  messageId?: string;
  createdAt?: number;
  sourceRunId?: string;
  parts?: MessagePart[];
  compactedContext?: { keepMessages: number; firstKeptMessageId?: string };
  origin?: "host";
  usage?: { inputTokens: number; outputTokens: number; totalTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number };
  estimatedUsage?: TokenEstimate;
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: {
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }[];
  tool_call_id?: string;
  instructionId?: string;
};
export type MessagePart =
  | { type: "text"; text: string }
  | { type: "tool-call"; callId: string; name: string; arguments: string }
  | { type: "tool-result"; callId: string; text: string }
  | { type: "attachment"; outputId: string; name: string; mediaType: string };
export type HarnessSession = {
  headRunId?: string;
  parentSessionId?: string;
  forkMessageId?: string;
  id: string;
  workspaceId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  archivedAt?: number;
  pinned: boolean;
};
export type HarnessRun = {
  clientRequestOperation?: { type: "resume" | "fork" | "retry" | "compact"; sourceRunId: string };
  clientRequestId?: string;
  clientRequestSessionId?: string;
  sessionOrder?: number;
  sessionId?: string;
  reasoningEffort?: ReasoningEffort;
  outputSchema?: Record<string, unknown>;
  primaryRoute?: string;
  delegatedFrom?: string;
  delegationRole?: string;
  delegationBudget?: { maxTokens?: number; maxCostUsd?: number };
  goal?: { id: string; round: number; revision: number; automatic?: true; maxTokens?: number; maxCostUsd?: number };
  compactOnly?: true;
  mode?: "execute" | "plan";
  title?: string;
  metadata?: { harnessVersion: string; provider: string; nodeVersion: string; platform: string; gitHead?: string; executionPolicy?: ExecutionPolicy };
  schemaVersion?: 1;
  id: string;
  workspaceId: string;
  boxId: string;
  cwd: string;
  model: string;
  permission: "ask" | "workspace" | "full";
  prompt: string;
  status: RunStatus;
  createdAt: number;
  updatedAt: number;
  events: RunEvent[];
  transcript?: RunMessage[];
  resumedFrom?: string;
  importedFrom?: string;
  forkMessageIndex?: number;
  capabilities?: { steering: boolean };
  steering?: {
    id: string;
    text: string;
    queuedAt: number;
    status: "queued" | "delivered" | "rejected" | "withdrawn";
  }[];
};
export const activeRun = (status: RunStatus) =>
  ["queued", "running", "waiting"].includes(status);
