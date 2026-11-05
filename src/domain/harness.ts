import type { HostEvent } from "./types";
export type RunStatus =
  | "queued"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "stopped"
  | "interrupted";
export type RunEvent = { seq: number; time: number; event: HostEvent };
export type RunMessage = {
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
export type HarnessRun = {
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
  capabilities?: { steering: boolean };
  steering?: {
    id: string;
    text: string;
    queuedAt: number;
    status: "queued" | "delivered" | "rejected";
  }[];
};
export const activeRun = (status: RunStatus) =>
  ["queued", "running", "waiting"].includes(status);
