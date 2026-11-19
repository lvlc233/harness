// Extracted from this repository's legacy domain types; shared runtime protocol.
import type { RunStatus } from "./harness";
export type RequestCard = {
  id: string;
  status: "pending" | "resolved" | "expired";
  error?: string;
} & (
  | {
      kind: "approval";
      title: string;
      description: string;
      command?: string;
      decision?: "allow-once" | "deny";
    }
  | {
      kind: "input";
      title: string;
      description?: string;
      fields: {
        id: string;
        label: string;
        description?: string;
        options?: { value: string; label: string }[];
        required?: boolean;
        multiline?: boolean;
      }[];
      answers?: Record<string, string>;
    }
);
export type HostEvent =
  | { type: "run"; id: string }
  | { type: "text"; text: string; attemptId?: string; messageId?: string; deltaIndex?: number }
  | { type: "reasoning"; text: string; attemptId?: string; messageId?: string; deltaIndex?: number }
  | { type: "message"; attemptId: string; messageId: string; status: "started" | "completed" | "failed" | "cancelled"; text?: string }
  | { type: "state"; from: RunStatus | null; to: RunStatus; reason?: string }
  | {
      type: "activity";
      label: string;
      detail: string;
      status: "running" | "done" | "error" | "unknown";
      callId?: string;
      toolName?: string;
      durationMs?: number;
      spanId?: string;
      parentSpanId?: string;
      errorCode?: string;
      attemptId?: string;
      messageId?: string;
    }
  | { type: "request"; request: RequestCard }
  | { type: "error"; message: string }
  | { type: "done" };
