import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { once } from "node:events";
import { createHarnessServer } from "../scripts/serve-harness";
import { HarnessGoals } from "../scripts/harness-goals";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { FileCheckpoints } from "../scripts/kernel/file-checkpoints";
import { workspaceTools } from "../scripts/kernel/tools";
import { PublicRuntimeError } from "../scripts/runtime-contract";

test("goal rounds are durable, reject stale submissions, and obey evidence and round limits", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const folder = await mkdtemp(resolve(".local/tmp/goal-"));
  const cwd = await realpath(folder);
  const storage = resolve(cwd, "state");
  const { server, runs } = await createHarnessServer({ cwd, provider: "test", model: "fixture", env: {} }, storage, () => ({
    async run(_prompt, emit) { emit({ type: "text", text: "round result" }); },
    async stop() {},
    async respond() {},
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/harness/`;
    const post = (path: string, body: unknown) => fetch(base + path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const created = await post("goals", { workspaceId: "w", objective: "Verify the project", maxRounds: 1 });
    assert.equal(created.status, 201);
    const goal = await created.json();
    const route = "goals/" + goal.id;
    const next = { revision: 1, round: 1, instruction: "Inspect the evidence" };
    const response = await post(route + "/next", next);
    assert.equal(response.status, 201);
    const { id } = await response.json();
    await (await fetch(base + "runs/" + id + "/events")).text();
    assert.equal((await post(route + "/next", next)).status, 400);
    assert.equal((await post(route + "/next", { ...next, round: 2 })).status, 400);
    assert.equal((await post(route + "/status", { revision: 1, status: "complete" })).status, 400);
    const paused = await (await post(route + "/status", { revision: 1, status: "paused" })).json();
    assert.equal(paused.revision, 2);
    assert.equal((await post(route + "/status", { revision: 1, status: "active" })).status, 400);
    const completed = await (await post(route + "/status", { revision: 2, status: "complete", evidence: "Reviewed fixture output" })).json();
    const reopened = await new HarnessGoals(resolve(storage, "goals")).get(goal.id);
    assert.deepEqual(reopened, completed);
    assert.equal(reopened.status, "complete");
    const view = await (await fetch(base + route)).json();
    assert.deepEqual(view.rounds.map((run: { id: string }) => run.id), [id]);
  } finally {
    server.close();
    server.closeAllConnections();
    await runs.close();
    assert(folder.startsWith(resolve(".local/tmp") + sep));
    await rm(folder, { recursive: true, force: true });
  }
});

test("automatic goal rounds require a net file change and verify completion against actual bytes", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const folder = await mkdtemp(resolve(".local/tmp/goal-auto-"));
  const cwd = await realpath(folder);
  const storage = resolve(cwd, "state");
  const budgets: unknown[] = [];
  const { server, runs } = await createHarnessServer({ cwd, provider: "test", model: "fixture", env: {},
    supportsGoalTokenBudget: true, supportsGoalCostBudget: true }, storage, options => ({
    async run(prompt, emit, signal) {
      if (options.goalBudget?.maxTokens !== undefined) {
        budgets.push(options.goalBudget);
        emit({ type: "activity", status: "done", label: "Model token usage", detail: '{"inputTokens":3,"outputTokens":2,"totalTokens":5}' });
        emit({ type: "activity", status: "done", label: "Model cost (USD)", detail: '{"usd":0.01}' });
      }
      if (prompt.includes("budget limit")) {
        if (options.goalBudget?.maxTokens === 5)
          throw new PublicRuntimeError("Run token budget reached; no further tools or model calls will execute");
        return;
      }
      if (prompt.includes("no change")) {
        emit({ type: "text", text: "I completed everything" });
        return;
      }
      const checkpoints = new FileCheckpoints(storage, options.runId!, cwd);
      const tools = workspaceTools(cwd, "workspace", [storage], checkpoints);
      const write = tools.find(tool => tool.name === "write")!;
      if (prompt.includes("oscillate")) {
        const path = "oscillation.txt";
        const first = prompt.includes("Round 1:");
        const second = prompt.includes("Round 2:");
        if (!first) await tools.find(tool => tool.name === "read")!.execute({ path }, signal);
        await write.execute({ path, text: second ? "B" : "A", expected: second ? "A" : "B" }, signal);
        return;
      }
      if (prompt.includes("drift")) {
        await write.execute({ path: "drift.txt", text: "written" }, signal);
        await writeFile(resolve(cwd, "drift.txt"), "external");
        return;
      }
      await write.execute({ path: prompt.includes("Round 1:") ? "progress.txt" : "verified.txt", text: "verified" }, signal);
    },
    async stop() {},
    async respond() {},
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/harness/`;
    const post = async (route: string, value: unknown, status = 201) => {
      const response = await fetch(base + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
      assert.equal(response.status, status);
      return response.json();
    };
    const goal = await post("goals", { workspaceId: "auto", objective: "Produce verified file",
      maxTokens: 12, maxCostUsd: 0.03,
      completion: { path: "verified.txt", sha256: createHash("sha256").update("verified").digest("hex") } });
    const route = "goals/" + goal.id;
    await post(route + "/next", { revision: 1, round: 1, instruction: "Begin", automatic: true });
    const waitGoal = async (path: string) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        const current = await (await fetch(base + path)).json();
        if (current.status !== "active") return current;
        await delay(20);
      }
      assert.fail("Goal did not settle");
    };
    const complete = await waitGoal(route);
    assert.equal(complete.status, "complete", JSON.stringify({ evidence: complete.evidence, budget: complete.budget }));
    assert.equal(complete.rounds.length, 2);
    assert.match(complete.evidence, /Verified SHA-256/);
    assert.deepEqual(budgets.slice(0, 2), [{ maxTokens: 12, maxCostUsd: 0.03 }, { maxTokens: 7, maxCostUsd: 0.03 - 0.01 }]);
    assert.equal(complete.budget.remainingTokens, 2);
    const limited = await post("goals", { workspaceId: "auto", objective: "budget limit", maxTokens: 5,
      completion: { ...goal.completion, path: "missing.txt" } });
    await post("goals/" + limited.id + "/next", { revision: 1, round: 1, instruction: "Begin", automatic: true });
    const exhausted = await waitGoal("goals/" + limited.id);
    assert.equal(exhausted.status, "paused");
    assert.equal(exhausted.evidence, "Goal budget exhausted");
    assert.equal(exhausted.budget.remainingTokens, 0);
    const limitedRoute = "goals/" + limited.id;
    await post(limitedRoute + "/budget", { revision: 1, maxTokens: 15 }, 400);
    await post(limitedRoute + "/budget", { revision: exhausted.revision, maxTokens: 4 }, 400);
    const extended = await post(limitedRoute + "/budget", { revision: exhausted.revision, maxTokens: 15 }, 200);
    assert.equal(extended.status, "paused");
    assert.equal(extended.budget.remainingTokens, 10);
    const reactivated = await post(limitedRoute + "/status", { revision: extended.revision, status: "active" }, 200);
    const continued = await post(limitedRoute + "/next", { revision: reactivated.revision, round: 2, instruction: "Continue" });
    await (await fetch(base + "runs/" + continued.id + "/events")).text();
    assert.equal(runs.get(continued.id).goal?.maxTokens, 10);
    const stalled = await post("goals", { workspaceId: "auto", objective: "no change",
      completion: { ...goal.completion, path: "missing.txt" } });
    await post("goals/" + stalled.id + "/next", { revision: 1, round: 1, instruction: "Begin", automatic: true });
    const paused = await waitGoal("goals/" + stalled.id);
    assert.equal(paused.status, "paused");
    assert.equal(paused.rounds.length, 1);
    assert.match(paused.evidence, /No confirmed file change/);
    for (const [objective, count] of [["oscillate", 3], ["drift", 1]] as const) {
      const extra = await post("goals", { workspaceId: "auto", objective,
        completion: { ...goal.completion, path: "missing.txt" } });
      const extraRoute = "goals/" + extra.id;
      await post(extraRoute + "/next", { revision: 1, round: 1, instruction: "Begin", automatic: true });
      const stopped = await waitGoal(extraRoute);
      assert.equal(stopped.status, "paused");
      assert.equal(stopped.rounds.length, count);
      assert.match(stopped.evidence, /No confirmed file change to a new version/);
    }
    const parent = await post("goals", { workspaceId: "auto", objective: "Parent objective", maxTokens: 8 });
    await post("goals", { workspaceId: "other", objective: "Invalid child", parentId: parent.id }, 400);
    const child = await post("goals", { workspaceId: "auto", objective: "budget limit child", parentId: parent.id, maxTokens: 10 });
    const parentRoute = "goals/" + parent.id;
    const childRoute = "goals/" + child.id;
    await post(parentRoute + "/status", { revision: 1, status: "complete", evidence: "Too early" }, 400);
    const childRound = await post(childRoute + "/next", { revision: 1, round: 1, instruction: "Begin" });
    await (await fetch(base + "runs/" + childRound.id + "/events")).text();
    assert.equal(runs.get(childRound.id).goal?.maxTokens, 8);
    const parentView = await (await fetch(base + parentRoute)).json();
    assert.equal(parentView.budget.remainingTokens, 3);
    assert.deepEqual(parentView.children.map((item: { id: string }) => item.id), [child.id]);
    await post(childRoute + "/status", { revision: 1, status: "complete", evidence: "Child evidence reviewed" }, 200);
    const done = await post(parentRoute + "/status", { revision: 1, status: "complete", evidence: "Child complete" }, 200);
    assert.equal(done.status, "complete");
  } finally {
    server.close();
    server.closeAllConnections();
    await runs.close();
    assert(folder.startsWith(resolve(".local/tmp") + sep));
    await rm(folder, { recursive: true, force: true });
  }
});
