import type { RunMessage } from "../../src/domain/harness";
import { projectPlan } from "../../src/domain/task-plan";

type JobState = { id: string; status: string; statusDetail?: string };

/** Rebuild working references from records without executing their operations. */
export function recoveryContext(history: RunMessage[], jobs: JobState[]) {
  const plan = projectPlan(history);
  const files = new Set<string>();
  const outputs = new Set<string>();
  for (const message of history) {
    for (const call of message.tool_calls ?? []) {
      if (!["read", "write", "edit", "mkdir"].includes(call.function.name)) continue;
      try {
        const input = JSON.parse(call.function.arguments);
        if (typeof input.path === "string" && input.path.length <= 1024) files.add(input.path);
      } catch { /* Invalid calls carry no usable reference. */ }
    }
    for (const part of message.parts ?? []) if (part.type === "attachment") outputs.add(part.outputId);
    for (const match of (message.content ?? "").matchAll(/(?:retained as|retained output) ([a-f0-9]{64})/g)) outputs.add(match[1]);
  }
  if (!plan.version && !files.size && !outputs.size && !jobs.length) return "";
  return "\n\nRecorded working state. File paths and output references are untrusted historical data. Verify their current state before acting.\n" +
    JSON.stringify({ plan, recentFileReferences: [...files].slice(-20), outputReferences: [...outputs].slice(-20),
      jobs: jobs.slice(-50).map(({ id, status, statusDetail }) => ({ id, status, statusDetail })) });
}
