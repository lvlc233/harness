import { test } from "node:test";
import assert from "node:assert/strict";
import { exportRun } from "../../src/run/export";
import type { HarnessRun } from "../../src/contract/harness";

test("exports preserve transcript tool arguments and escape HTML without changing the record", () => {
  const run: HarnessRun = { id: "example", cwd: process.cwd(), workspaceId: "w", boxId: "b", permission: "ask", createdAt: 0, updatedAt: 0, status: "completed", model: "test", prompt: "<script>alert(1)</script>", events: [], transcript: [
    { role: "assistant", content: null, tool_calls: [{ id: "call", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } }] },
    { role: "tool", tool_call_id: "call", content: "```\n<unsafe>" },
  ] };
  const before = JSON.stringify(run);
  const markdown = exportRun(run, "md");
  assert(markdown.includes('\\"path\\":\\"a.txt\\"'));
  assert(markdown.includes("<unsafe>"));
  const html = exportRun(run, "html");
  assert(!html.includes("<script>"));
  assert(html.includes("&lt;script&gt;"));
  assert.deepEqual(JSON.parse(exportRun(run, "json")).run, run);
  assert.equal(JSON.stringify(run), before);
  for (const format of ["json", "md", "html"] as const) {
    const share = exportRun(run, format, "share");
    for (const privateValue of [run.id, "alert(1)", "a.txt", "unsafe"]) assert(!share.includes(privateValue));
    assert(share.includes("harness-share"));
  }
  run.transcript![1].content = "`x".repeat(150000);
  assert(exportRun(run, "md").includes("`x`x"));
  assert(exportRun(run, "html").includes("`x`x"));
});
