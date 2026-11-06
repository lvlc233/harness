import type { HarnessRun } from "../src/domain/harness";

/** Share records contain only fixed categories and counts from the transcript. */
export function shareRecord(run: HarnessRun) {
  const roles = { user: 0, assistant: 0, tool: 0, system: 0 };
  let toolCalls = 0;
  for (const message of run.transcript ?? []) {
    roles[message.role]++;
    toolCalls += message.tool_calls?.length ?? 0;
  }
  const requests = new Map<string, "approval" | "input">();
  for (const { event } of run.events) {
    if (event.type === "request") requests.set(event.request.id, event.request.kind);
  }
  let approvals = 0;
  let questions = 0;
  for (const kind of requests.values()) {
    if (kind === "approval") approvals++;
    else questions++;
  }
  return {
    schemaVersion: 1, kind: "harness-share", status: run.status, mode: run.mode ?? null,
    roles, toolCalls, approvals, questions, events: run.events.length,
  };
}

export function exportRun(run: HarnessRun, format: "json" | "md" | "html", view: "archive" | "share" = "archive"): string {
  const share = view === "share";
  const record = JSON.stringify(share ? shareRecord(run) : { schemaVersion: 1, run }, null, 2);
  if (format === "json") return record + "\n";
  let fenceLength = 3;
  for (const match of record.matchAll(/`+/g)) fenceLength = Math.max(fenceLength, match[0].length + 1);
  const fence = "`".repeat(fenceLength);
  const title = share ? "Harness run summary" : `Harness run ${run.id}`;
  const markdown = `# ${title}\n\nStatus: ${run.status}\n\n${fence}json\n${record}\n${fence}\n`;
  if (format === "md") return markdown;
  const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Harness run</title><body><h1>${escape(title)}</h1><pre>${escape(record)}</pre></body></html>\n`;
}
