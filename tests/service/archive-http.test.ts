import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createHarnessServer } from "../../src/service/api";
import { OutputStore } from "../../src/kernel/outputs";
import { TerminalJobs } from "../../src/world/terminal/jobs";
import { request } from "node:http";

test("Docker terminal runs cannot continue after restarting with host terminal", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "harness-terminal-policy-")));
  let executions = 0;
  const start = async (terminalBackend: "docker" | "host") => {
    const service = await createHarnessServer({
      cwd: directory, env: {}, model: "test", provider: "test", supportsCompaction: true,
      executionPolicy: { mode: "execute", osSandbox: false, terminalBackend, toolPolicy: {} },
    }, directory, (_options, checkpoint) => ({
      async run(prompt) { executions++; await checkpoint?.([{ role: "user", content: prompt }]); },
      async stop() {},
      async respond() {},
    }));
    service.server.listen(0, "127.0.0.1");
    await once(service.server, "listening");
    const base = `http://127.0.0.1:${(service.server.address() as { port: number }).port}/api/harness/`;
    return {
      ...service,
      get: async (route: string) => (await fetch(base + route)).json(),
      post: (route: string, value: unknown) => fetch(base + route, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value),
      }),
      async close() { await service.runs.close(); service.server.close(); service.server.closeAllConnections(); },
    };
  };
  const docker = await start("docker");
  let id: string;
  let parentId: string;
  let childId: string;
  const runInput = { workspaceId: "w", boxId: "b", prompt: "test", permission: "ask", requireTerminalSandbox: true };
  const goalInput = { workspaceId: "w", objective: "test", requireTerminalSandbox: true,
    completion: { path: "proof.txt", sha256: "0".repeat(64) } };
  try {
    const parent = await docker.post("goals", goalInput);
    assert.equal(parent.status, 201);
    const parentGoal = await parent.json();
    ({ id: parentId } = parentGoal);
    assert.equal(parentGoal.requireTerminalSandbox, true);
    const child = await docker.post("goals", { ...goalInput, parentId, requireTerminalSandbox: false });
    assert.equal(child.status, 201);
    const childGoal = await child.json();
    ({ id: childId } = childGoal);
    assert.equal(childGoal.requireTerminalSandbox, true);
    const malformed = await docker.post("runs", { ...runInput, requireTerminalSandbox: "true" });
    assert.equal(malformed.status, 400);
    assert.match((await malformed.json()).error, /must be a boolean/);
    const created = await docker.post("runs", runInput);
    assert.equal(created.status, 201);
    ({ id } = await created.json());
    const deadline = Date.now() + 5000;
    while (docker.runs.get(id).status !== "completed" && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 10));
    const record = await docker.get(`runs/${id}`);
    assert.equal(record.status, "completed");
    assert.equal(record.metadata.executionPolicy.terminalBackend, "docker");
  } finally { await docker.close(); }
  const host = await start("host");
  try {
    for (const input of [goalInput, { ...goalInput, parentId, requireTerminalSandbox: false }]) {
      const refused = await host.post("goals", input);
      assert.equal(refused.status, 400);
      assert.match((await refused.json()).error, /Docker terminal sandbox/);
    }
    assert.equal((await host.get("goals")).length, 2);
    for (const [goalId, automatic] of [[parentId, undefined], [childId, true]] as const) {
      const refused = await host.post(`goals/${goalId}/next`, { revision: 1, round: 1, instruction: "start", automatic });
      assert.equal(refused.status, 400);
      assert.match((await refused.json()).error, /Docker terminal sandbox/);
    }
    assert.equal((await host.get("status")).terminalBackend, "host");
    const required = await host.post("runs", runInput);
    assert.equal(required.status, 400);
    assert.match((await required.json()).error, /Docker terminal sandbox/);
    const preview = await host.get(`runs/${id}/resume`);
    assert.equal(preview.eligible, false);
    assert.match(preview.blockedReason, /Docker terminal sandbox/);
    for (const [operation, input] of [
      ["resume", { prompt: "continue" }], ["fork", { prompt: "branch", messageIndex: 0 }],
      ["retry", {}], ["compact", {}],
    ] as const) {
      const response = await host.post(`runs/${id}/${operation}`, input);
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, /Docker terminal sandbox/);
    }
    assert.equal(executions, 1);
    assert.equal(host.runs.list().length, 1);
  } finally { await host.close(); }
});

test("HTTP archives import without execution and remain searchable and resumable", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "harness-archive-http-")));
  let executions = 0;
  const { server, runs } = await createHarnessServer({ cwd: directory, env: {}, model: "test", provider: "test" }, directory,
    () => { executions++; throw new Error("unexpected execution"); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as {port:number}).port}/api/harness/`;
  const archive = { schemaVersion: 1, run: { id: "12345678-1234-1234-1234-123456789abc", cwd: directory, workspaceId: "archive-workspace", boxId: "b", permission: "ask", model: "test", prompt: "needle", status: "completed", createdAt: 1, updatedAt: 1, events: [], transcript: [{ role: "user", content: "needle" }] } };
  const send = (value: unknown) => fetch(base + "runs/import", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
  try {
    const response = await send(archive);
    assert.equal(response.status, 201);
    const { id } = await response.json();
    const projected = await (await fetch(base + `runs/${id}/plan`)).json();
    assert.equal(projected.schemaVersion, 1);
    assert.deepEqual(projected.plan.steps, []);
    const jobRegistry = new TerminalJobs(join(directory, "jobs", id), directory);
    await jobRegistry.initialize();
    const job = await jobRegistry.start("echo HTTP_JOB_OUTPUT");
    await jobRegistry.wait(job.id); await jobRegistry.close();
    const listing = await (await fetch(base + `runs/${id}/jobs`)).json();
    assert.equal(listing.record.jobs.length, 1);
    assert.equal(listing.record.jobs[0].output, undefined);
    const detail = await (await fetch(base + `runs/${id}/jobs/${job.id}`)).json();
    assert.equal(detail.record.status, "completed");
    assert(detail.record.output.includes("HTTP_JOB_OUTPUT"));
    const outputId = await new OutputStore(directory, directory).preserve("retained-output", new AbortController().signal);
    const outputResponse = await fetch(base + `runs/${id}/outputs/${outputId}?offset=9&limit=6`);
    assert.equal(outputResponse.status, 200);
    assert.equal((await outputResponse.json()).text, "output");
    assert.equal(executions, 0);
    assert.equal((await (await fetch(base + "runs/latest?workspaceId=archive-workspace")).json()).id, id);
    assert.equal((await (await fetch(base + "runs/search?q=needle")).json())[0].id, id);
    assert.equal((await send({ ...archive, schemaVersion: 2 })).status, 400);
    assert.equal((await send({ ...archive, run: { ...archive.run, cwd: join(directory, "other") } })).status, 400);
    assert.equal(runs.list().length, 1);
    assert.equal(executions, 0);
  } finally { await runs.close(); server.close(); server.closeAllConnections(); }
});

test("a delayed bind request cannot switch a project after a run starts", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "harness-bind-race-")));
  const { server, runs } = await createHarnessServer({ cwd: directory, env: {}, model: "test", provider: "test" }, directory,
    () => ({ async run(_prompt, _emit, signal) { if (signal.aborted) return; await new Promise<void>(accept => signal.addEventListener("abort", () => accept(), { once: true })); }, async stop() {}, async respond() {} }));
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as {port:number}).port}`;
  const bind = request(origin + "/api/harness/project?workspaceId=w", { method: "PUT", headers: { "content-type": "application/json" } });
  const response = new Promise<number>(accept => bind.once("response", res => { res.resume(); accept(res.statusCode!); }));
  bind.flushHeaders();
  try {
    const created = await fetch(origin + "/api/harness/runs", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "w", boxId: "b", prompt: "wait", permission: "ask" }) });
    assert.equal(created.status, 201);
    bind.end(JSON.stringify({ path: directory }));
    assert.equal(await response, 400);
  } finally { bind.destroy(); await runs.close(); server.close(); server.closeAllConnections(); }
});

test("a run with a stale expected project path is rejected after rebinding", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "harness-stale-project-")));
  const rebound = await realpath(await mkdtemp(join(directory, "rebound-")));
  let executions = 0;
  const { server, runs } = await createHarnessServer({ cwd: directory, env: {}, model: "test", provider: "test" }, directory,
    () => { executions++; throw new Error("unexpected execution"); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/harness/`;
  const send = (route: string, method: string, value: unknown) =>
    fetch(base + route, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
  try {
    assert.equal((await send("project?workspaceId=w", "PUT", { path: directory })).status, 200);
    const [binding] = await (await fetch(base + "projects")).json();
    assert.deepEqual(binding, { id: "w", path: directory });
    assert.equal((await send("project?workspaceId=w", "PUT", { path: rebound })).status, 200);
    const response = await send("runs", "POST", {
      workspaceId: "w", expectedProjectPath: binding.path, boxId: "b", prompt: "run", permission: "ask",
    });
    assert.equal(response.status, 400);
    assert.equal(runs.list().length, 0);
    assert.equal(executions, 0);
  } finally { await runs.close(); server.close(); server.closeAllConnections(); }
});

test("concurrent project creation binds a workspace only once", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "harness-create-project-")));
  const second = await realpath(await mkdtemp(join(directory, "second-")));
  const { server, runs } = await createHarnessServer({ cwd: directory, env: {}, model: "test", provider: "test" }, directory,
    () => { throw new Error("unexpected execution"); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/harness/projects`;
  try {
    const responses = await Promise.all([directory, second].map(path => fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "w", path }),
    })));
    assert.deepEqual(responses.map(response => response.status).sort(), [201, 400]);
    const binding = await responses.find(response => response.status === 201)!.json();
    assert.deepEqual(await (await fetch(url)).json(), [binding]);
  } finally { await runs.close(); server.close(); server.closeAllConnections(); }
});
