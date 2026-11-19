import { test } from "node:test";
import assert from "node:assert/strict";
import type { HarnessRun } from "../../src/contract/harness";
import { itemsFromRun } from "../../clients/web/src/shared/harness-session";

const liveEvents: HarnessRun["events"] = [
  { seq: 1, time: 10, event: { type: "text", text: "你" } },
  { seq: 2, time: 11, event: { type: "text", text: "好" } },
  { seq: 3, time: 12, event: { type: "text", text: "" } },
  {
    seq: 4,
    time: 20,
    event: {
      type: "activity",
      label: "read · call_1",
      detail: '{"path": "README.md"}',
      status: "running",
      callId: "call_1",
      toolName: "read",
    },
  },
  {
    seq: 5,
    time: 21,
    event: {
      type: "activity",
      label: "read · call_1",
      detail: "## Harness",
      status: "done",
      callId: "call_1",
      toolName: "read",
      durationMs: 12,
    },
  },
  { seq: 6, time: 30, event: { type: "activity", label: "Model step 2", detail: "Model response received", status: "done" } },
  { seq: 7, time: 31, event: { type: "text", text: "完成" } },
  {
    seq: 8,
    time: 40,
    event: {
      type: "request",
      request: {
        id: "req_1",
        kind: "approval",
        title: "允许本次 read 操作？",
        description: "需要确认",
        command: "cat README.md",
        status: "pending",
      },
    },
  },
  { seq: 9, time: 50, event: { type: "done" } },
];

const finishedEvents: HarnessRun["events"] = [
  { seq: 1, time: 10, event: { type: "text", text: "开始" } },
  {
    seq: 2,
    time: 20,
    event: {
      type: "request",
      request: {
        id: "req_denied",
        kind: "approval",
        title: "允许本次 write 操作？",
        description: "写入文件",
        command: "write a.txt",
        status: "pending",
      },
    },
  },
  {
    seq: 3,
    time: 30,
    event: {
      type: "activity",
      label: "search · call_2",
      detail: '{"pattern": "cursor"}',
      status: "running",
      callId: "call_2",
      toolName: "search",
    },
  },
  {
    seq: 4,
    time: 31,
    event: {
      type: "activity",
      label: "search · call_2",
      detail: "no match",
      status: "done",
      callId: "call_2",
      toolName: "search",
      durationMs: 8,
    },
  },
  {
    seq: 5,
    time: 40,
    event: {
      type: "request",
      request: {
        id: "req_denied",
        kind: "approval",
        title: "允许本次 write 操作？",
        description: "写入文件",
        command: "write a.txt",
        status: "resolved",
        decision: "deny",
      },
    },
  },
  {
    seq: 6,
    time: 50,
    event: {
      type: "request",
      request: {
        id: "req_answer",
        kind: "input",
        title: "需要你的决定",
        fields: [{ id: "name", label: "你的名字是什么？" }],
        status: "pending",
      },
    },
  },
  {
    seq: 7,
    time: 60,
    event: {
      type: "request",
      request: {
        id: "req_answer",
        kind: "input",
        title: "需要你的决定",
        fields: [{ id: "name", label: "你的名字是什么？" }],
        status: "resolved",
        answers: { name: "小明" },
      },
    },
  },
  {
    seq: 8,
    time: 70,
    event: {
      type: "request",
      request: {
        id: "req_unresolved",
        kind: "approval",
        title: "允许本次 terminal 操作？",
        description: "运行命令",
        command: "echo hi",
        status: "pending",
      },
    },
  },
  { seq: 9, time: 80, event: { type: "done" } },
];

function run(events: HarnessRun["events"], status: HarnessRun["status"]): HarnessRun {
  return {
    id: "run_1",
    workspaceId: "w",
    boxId: "b",
    cwd: "/work",
    model: "deepseek-flash",
    permission: "ask",
    prompt: "读取说明",
    status,
    createdAt: 1,
    updatedAt: 90,
    events,
  };
}

test("run events merge text, group tools by call id, and replay requests with their resolved record", () => {
  const live = itemsFromRun(run(liveEvents, "waiting"));
  assert.deepEqual(
    live.map((item) => item.kind),
    ["user", "assistant", "tool", "assistant", "approval"],
  );
  assert.equal((live[1] as { text: string }).text, "你好");
  const tool = (live[2] as { tool: { status: string; target?: string; output?: string; kind: string } }).tool;
  assert.equal(tool.kind, "read");
  assert.equal(tool.status, "done");
  assert.equal(tool.target, "README.md");
  assert.equal(tool.output, "## Harness");
  assert.equal(live.filter((item) => item.kind === "tool").length, 1);
  assert.equal((live[3] as { text: string }).text, "完成");

  const finished = itemsFromRun(run(finishedEvents, "completed"));
  assert.deepEqual(
    finished.map((item) => item.kind),
    ["user", "assistant", "approval", "tool", "question"],
  );
  const denied = finished[2] as { approval: { status: string } };
  assert.equal(denied.approval.status, "denied");
  const search = finished[3] as { tool: { kind: string } };
  assert.equal(search.tool.kind, "grep");
  const answer = finished[4] as { question: { status: string; answer?: string[] } };
  assert.equal(answer.question.status, "answered");
  assert.deepEqual(answer.question.answer, ["小明"]);
  // A pending approval that never received a resolved record stays hidden.
  assert.equal(
    finished.some((item) => item.kind === "approval" && item.approval.command === "echo hi"),
    false,
  );
});
