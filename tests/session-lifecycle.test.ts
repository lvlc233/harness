import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createHarnessServer } from "../scripts/serve-harness";
import type { RuntimeFactory } from "../scripts/runtime-contract";

test("sessions own their runs and survive rename, pin, soft delete and restore", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "harness-sessions-")));
  const factory: RuntimeFactory = (_options, checkpoint) => ({
    async run(prompt, emit, signal) {
      if (signal.aborted) return;
      if (prompt === "hold") {
        await new Promise<void>(accept => signal.addEventListener("abort", () => accept(), { once: true }));
        return;
      }
      emit({ type: "text", text: "ok" });
      await checkpoint?.([
        { role: "user", content: prompt },
        { role: "assistant", content: "ok" },
      ]);
    },
    async stop() {},
    async respond() {},
  });
  const start = async () => {
    const service = await createHarnessServer(
      { cwd: directory, env: {}, model: "test", provider: "test" },
      directory,
      factory,
    );
    service.server.listen(0, "127.0.0.1");
    await once(service.server, "listening");
    const base = `http://127.0.0.1:${(service.server.address() as { port: number }).port}/api/harness/`;
    return {
      ...service,
      get: async (route: string) => (await fetch(base + route)).json(),
      send: (route: string, method: string, value?: unknown) =>
        fetch(base + route, {
          method,
          headers: { "content-type": "application/json" },
          ...(value === undefined ? {} : { body: JSON.stringify(value) }),
        }),
      async close() {
        await service.runs.close();
        service.server.close();
        service.server.closeAllConnections();
      },
    };
  };
  let service = await start();
  const waitFor = async (runId: string, status?: string) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const record = await service.get(`runs/${runId}`);
      if (status ? record.status === status : !["queued", "running", "waiting"].includes(record.status))
        return record;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error("run did not settle");
  };
  try {
    // A session can exist before any run.
    const created = await service.send("sessions", "POST", { workspaceId: "w", title: "生命周期" });
    assert.equal(created.status, 201);
    const session = await created.json();
    assert.deepEqual(
      [session.archived, session.pinned, session.runCount, session.latestRunId, session.active],
      [false, false, 0, null, false],
    );
    // A run without sessionId opens its own session named after the prompt.
    const automatic = await (await service.send("runs", "POST", {
      workspaceId: "w", boxId: "auto", prompt: "自动会话的提问", permission: "ask",
    })).json();
    const automaticRecord = await waitFor(automatic.id);
    const automaticSession = await service.get(`sessions/${automaticRecord.sessionId}`);
    assert.equal(automaticSession.title, "自动会话的提问");
    assert.deepEqual(automaticSession.runIds, [automatic.id]);
    // A session created before its first message takes the prompt as its title.
    const untitled = await (await service.send("sessions", "POST", { workspaceId: "w" })).json();
    assert.equal(untitled.title, "新会话");
    const titled = await (await service.send("runs", "POST", {
      workspaceId: "w", boxId: "untitled", prompt: "预建会话的第一条消息", permission: "ask", sessionId: untitled.id,
    })).json();
    await waitFor(titled.id);
    assert.equal((await service.get(`sessions/${untitled.id}`)).title, "预建会话的第一条消息");
    // A bound run and its resume stay in one session.
    const first = await (await service.send("runs", "POST", {
      workspaceId: "w", boxId: "first", prompt: "第一轮", permission: "ask", sessionId: session.id,
    })).json();
    await waitFor(first.id);
    const resumed = await (await service.send(`runs/${first.id}/resume`, "POST", { prompt: "继续" })).json();
    const resumedRecord = await waitFor(resumed.id);
    assert.equal(resumedRecord.sessionId, session.id);
    const detail = await service.get(`sessions/${session.id}`);
    assert.deepEqual(detail.runIds, [first.id, resumed.id]);
    assert.equal(detail.runCount, 2);
    assert.equal(detail.latestRunId, resumed.id);
    const filtered = await service.get(`runs?sessionId=${session.id}`);
    assert.deepEqual(filtered.map((run: { id: string }) => run.id).sort(), [first.id, resumed.id].sort());
    // Fork opens a new session linked to the same transcript position.
    const forked = await (await service.send(`runs/${resumed.id}/fork`, "POST", {
      messageIndex: 1, prompt: "分支",
    })).json();
    const forkRecord = await waitFor(forked.id);
    assert.notEqual(forkRecord.sessionId, session.id);
    const forkSession = await service.get(`sessions/${forkRecord.sessionId}`);
    assert.equal(forkSession.title, "分叉：生命周期");
    assert.deepEqual(forkSession.runIds, [forked.id]);
    // Rename and pin are durable session writes.
    const patched = await (await service.send(`sessions/${session.id}`, "PATCH", {
      title: "改名后", pinned: true,
    })).json();
    assert.equal(patched.title, "改名后");
    assert.equal(patched.pinned, true);
    // Soft delete hides the session, keeps its runs for audit, and blocks writes.
    const deleted = await (await service.send(`sessions/${session.id}`, "DELETE")).json();
    assert.equal(deleted.archived, true);
    const visible = await service.get("sessions?workspaceId=w");
    assert(!visible.some((item: { id: string }) => item.id === session.id));
    const archived = await service.get("sessions?workspaceId=w&includeArchived=1");
    assert(archived.some((item: { id: string }) => item.id === session.id));
    assert.equal((await service.get(`sessions/${session.id}`)).archived, true);
    assert.equal((await service.get(`runs?sessionId=${session.id}`)).length, 2);
    assert.equal((await service.send(`sessions/${session.id}`, "PATCH", { title: "不能改" })).status, 400);
    assert.equal((await service.send("runs", "POST", {
      workspaceId: "w", boxId: "blocked", prompt: "不能写", permission: "ask", sessionId: session.id,
    })).status, 400);
    const refusedResume = await service.send(`runs/${resumed.id}/resume`, "POST", { prompt: "继续" });
    assert.equal(refusedResume.status, 400);
    assert.match((await refusedResume.json()).error, /恢复会话/);
    // An active run blocks deletion.
    const holding = await (await service.send("runs", "POST", {
      workspaceId: "w", boxId: "hold", prompt: "hold", permission: "ask",
    })).json();
    const holdingRecord = await waitFor(holding.id, "running");
    assert.equal((await service.send(`sessions/${holdingRecord.sessionId}`, "DELETE")).status, 400);
    await service.send(`runs/${holding.id}/cancel`, "POST");
    // Restore clears the soft delete.
    const restored = await (await service.send(`sessions/${session.id}/restore`, "POST")).json();
    assert.equal(restored.archived, false);
    assert.equal(restored.archivedAt, undefined);
    assert((await service.get("sessions?workspaceId=w")).some((item: { id: string }) => item.id === session.id));
    // A restart reloads the same session facts instead of rebuilding them from runs.
    await service.close();
    service = await start();
    const persisted = await service.get("sessions?workspaceId=w");
    const reloaded = persisted.find((item: { id: string }) => item.id === session.id);
    assert.equal(reloaded.title, "改名后");
    assert.equal(reloaded.pinned, true);
    assert.deepEqual((await service.get(`sessions/${session.id}`)).runIds, [first.id, resumed.id]);
    assert.equal((await service.get(`runs/${resumed.id}`)).sessionId, session.id);
  } finally {
    await service.close();
  }
});
