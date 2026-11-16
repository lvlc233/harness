import type { KernelTool } from "./runtime";
import type { TerminalJobs } from "../../runtime/terminal-jobs";
import { dockerTerminalContext } from "../../runtime/terminal.mjs";

export function jobTools(jobs: TerminalJobs, dockerTerminal = false): KernelTool[] {
  const id = { type: "string", pattern: "^[a-f0-9-]{36}$" };
  return [{ name: "start_job", description: "Start an approved background terminal command owned by this run. Jobs are cancelled when the run finishes; wait_job before finishing to retain completion." +
      (dockerTerminal ? " " + dockerTerminalContext : ""), approval: true,
    ...(dockerTerminal && { approvalContext: dockerTerminalContext }),
    parameters: { type: "object", properties: { command: { type: "string", minLength: 1, maxLength: 12000 } }, required: ["command"], additionalProperties: false },
    async execute(input, signal) { signal.throwIfAborted(); return JSON.stringify(await jobs.start(String(input.command), signal)); } },
    ...(["get_job", "wait_job", "cancel_job"] as const).map(name => ({ name, description: "Query, wait for, or cancel a terminal job by ID without replaying its command.", approval: false,
      parameters: { type: "object", properties: { id }, required: ["id"], additionalProperties: false },
      async execute(input: Record<string, unknown>, signal: AbortSignal) {
        signal.throwIfAborted(); const id = String(input.id);
        return JSON.stringify(name === "get_job" ? jobs.get(id) : name === "wait_job" ? await jobs.wait(id, signal) : await jobs.cancel(id));
      } })),
    { name: "list_jobs", description: "List terminal jobs owned by this run.", approval: false, parameters: { type: "object", properties: {}, additionalProperties: false },
      async execute() { return JSON.stringify(jobs.list()); } }];
}
