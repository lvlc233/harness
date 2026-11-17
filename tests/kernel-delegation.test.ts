import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { EventEmitter, once } from "node:events";
import { createNativeServer } from "../scripts/serve-native";
import { readRunEvents } from "../scripts/event-reader";
import { summarizeCost } from "../src/domain/run-cost";

test("parent delegates into a separate read-only run even with only one parent slot", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const cwd = await mkdtemp(resolve(".local/tmp/delegate-"));
  await writeFile(resolve(cwd, "facts.txt"), "verified delegated contents");
  const requests: string[][] = [];
  const errors: unknown[] = [];
  const cancellation = new EventEmitter();
  const provider = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const input = JSON.parse(body);
      const names = input.tools.map((tool: any) => tool.function.name);
      requests.push(names);
      const child = !names.includes("delegate_readonly");
      assert.equal(input.model, child ? "fixture-reader" : "fixture");
      const last = input.messages.at(-1);
      const budgetChild = input.messages.some((message: any) => message.content === "Budget child");
      let call;
      let content = "";
      if (child) {
        assert.deepEqual([...names].sort(), ["glob", "list", "read", "read_output", "search", "search_output", "stat"]);
        assert(!JSON.stringify(input.messages).includes("PARENT_PRIVATE_MARKER"));
        if (input.messages.some((message: any) => message.content === "Hold the child request")) {
          res.once("close", () => cancellation.emit("closed"));
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.flushHeaders();
          cancellation.emit("started");
          return;
        }
        if (last.role === "tool") {
          assert.match(last.content, /verified delegated contents/);
          content = "read-only finding";
        } else call = { name: "read", arguments: '{"path":"facts.txt"}' };
      } else if (last.role === "tool") {
        assert.match(last.content, /read-only finding/);
        content = "parent received finding";
      } else call = { name: "delegate_readonly", arguments: JSON.stringify({
        prompt: last.content === "Cancel the parent" ? "Hold the child request" :
          last.content === "Budget stop" ? "Budget child" : "Read facts.txt and report what you saw",
      }) };
      res.setHeader("content-type", "application/json");
      const outputTokens = budgetChild && !call ? 9 : 2;
      res.end(JSON.stringify({ usage: { prompt_tokens: 3, completion_tokens: outputTokens, total_tokens: 3 + outputTokens }, choices: [{ finish_reason: call ? "tool_calls" : "stop",
        message: { role: "assistant", content,
          ...(call ? { tool_calls: [{ id: "call-" + requests.length, type: "function", function: call }] } : {}) } }] }));
    } catch (error) {
      errors.push(error);
      res.writeHead(400).end();
    }
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const service = await createNativeServer({
    cwd, storage: resolve(cwd, "state"), port: 0, maxSteps: 4, maxConcurrentRuns: 1, maxConcurrentModelRequests: 1, maxTokens: 512,
    maxTotalTokens: 22, maxCostUsd: 0.001,
    modelPrices: { fixture: { input: 1, output: 2 }, "fixture-reader": { input: 2, output: 3 } },
    delegationModel: "fixture-reader",
    model: "fixture", baseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}`, timeoutMs: 2000,
  });
  try {
    service.server.listen(0, "127.0.0.1");
    await once(service.server, "listening");
    const base = `http://127.0.0.1:${(service.server.address() as { port: number }).port}/api/harness/`;
    const waitForRun = async (id: string, stage: string) => {
      try {
        const response = await fetch(base + "runs/" + id + "/events", { signal: AbortSignal.timeout(15000) });
        assert.equal(response.status, 200);
        await response.text();
      } catch (error) {
        throw new Error(`Delegation fixture failed at ${stage}`, { cause: error });
      }
    };
    const parent = await service.runs.create({ workspaceId: "w", boxId: "parent", cwd,
      prompt: "PARENT_PRIVATE_MARKER", permission: "ask" });
    await waitForRun(parent.id, "initial delegated run");
    assert.deepEqual(errors, []);
    assert.equal(service.runs.get(parent.id).transcript?.at(-1)?.content, "parent received finding");
    const children = await (await fetch(base + "runs/" + parent.id + "/children")).json();
    assert.equal(children.length, 1);
    assert.equal(children[0].delegatedFrom, parent.id);
    assert.equal(children[0].model, "fixture-reader");
    assert.equal(service.runs.get(children[0].id).status, "completed");
    assert.equal(children[0].delegationBudget.maxTokens, 17);
    assert.equal(children[0].delegationBudget.maxCostUsd, 0.001 - 0.000007);
    assert.equal(requests.length, 4);
    const started = once(cancellation, "started", { signal: AbortSignal.timeout(6000) });
    const closed = once(cancellation, "closed", { signal: AbortSignal.timeout(6000) });
    const stoppable = await service.runs.create({ workspaceId: "w", boxId: "stoppable", cwd,
      prompt: "Cancel the parent", permission: "ask" });
    await started;
    await service.runs.cancel(stoppable.id);
    await closed;
    await waitForRun(stoppable.id, "cancelled parent");
    assert.equal(service.runs.get(stoppable.id).status, "stopped");
    const [stoppedChild] = service.runs.children(stoppable.id);
    assert.equal(stoppedChild.status, "stopped");
    assert(service.runs.get(stoppable.id).events.some(({ event }) => event.type === "activity" &&
      event.label === "Delegated run" && event.status === "error" && event.spanId === stoppedChild.id &&
      JSON.parse(event.detail).status === "stopped"));
    assert.equal(requests.length, 6);
    const limited = await service.runs.create({ workspaceId: "w", boxId: "limited", cwd, prompt: "Budget stop", permission: "ask" });
    await waitForRun(limited.id, "delegated token budget");
    const stopped = service.runs.get(limited.id);
    assert.equal(stopped.status, "failed");
    assert(stopped.events.some(row => row.event.type === "error" && row.event.message.startsWith("Run token budget reached")));
    const usage = await (await fetch(base + "runs/" + limited.id + "/usage")).json();
    assert.equal(usage.delegated.totalTokens, 17);
    assert(Math.abs(usage.delegated.usd - 0.000045) < 1e-12);
    assert.equal(usage.totalTokens, 5);
    assert.equal(requests.length, 9);
    const post = async (route: string, body: unknown) => {
      const response = await fetch(base + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      assert.equal(response.status, 201);
      return response.json();
    };
    const goal = await post("goals", { workspaceId: "w", objective: "Read using a delegate", maxTokens: 21, maxCostUsd: 0.0001 });
    const goalRound = await post(`goals/${goal.id}/next`, { revision: 1, round: 1, instruction: "Delegate the reading" });
    await waitForRun(goalRound.id, "goal round");
    assert.equal(service.runs.get(goalRound.id).status, "completed");
    const goalView = await (await fetch(base + "goals/" + goal.id)).json();
    assert.equal(goalView.rounds.length, 1);
    assert.equal(goalView.budget.tokens, 20);
    assert.equal(goalView.budget.remainingTokens, 1);
    assert(Math.abs(goalView.budget.usd - 0.000038) < 1e-12);
    assert.equal(service.runs.children(goalRound.id)[0].delegationBudget?.maxTokens, 16);
    const planned = await service.runs.create({ workspaceId: "w", boxId: "plan", cwd,
      prompt: "Read only through a delegate", permission: "ask", mode: "plan" });
    await waitForRun(planned.id, "plan mode");
    assert.equal(service.runs.get(planned.id).status, "completed");
    assert.equal(service.runs.children(planned.id).length, 1);
  } finally {
    await service.close();
    provider.close();
    provider.closeAllConnections();
    assert(cwd.startsWith(resolve(".local/tmp") + sep));
    await rm(cwd, { recursive: true, force: true });
  }
});

test("native primary and delegated runs use distinct protocol endpoints", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const cwd = await mkdtemp(resolve(".local/tmp/provider-routing-"));
  const traffic: { path?: string; model: string; key?: string }[] = [];
  const requests: Record<string, unknown>[] = [];
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  let batchInFlight = 0;
  let markBatchReady!: () => void;
  let releaseBatch!: () => void;
  const batchReady = new Promise<void>(done => { markBatchReady = done; });
  const batchOverlap = new Promise<void>(done => { releaseBatch = done; });
  const provider = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    requests.push(input);
    const child = req.url === "/child/messages";
    traffic.push({ path: req.url, model: input.model, key: child ? String(req.headers["x-api-key"]) : req.headers.authorization });
    if (input.model === "shared-child" && JSON.stringify(input.messages).includes("batch overlap marker")) {
      if (++batchInFlight === 2) markBatchReady();
      await batchOverlap;
    }
    if (req.url === "/explore/chat/completions") {
      res.writeHead(200, { "content-type": "application/json", "x-ratelimit-remaining-requests": "3" });
      if (input.messages.some((message: { role: string; content?: string }) =>
        message.role === "user" && message.content?.includes("Report a finding")) &&
        !input.messages.some((message: { role: string }) => message.role === "tool")) {
        res.end(JSON.stringify({ usage, choices: [{ finish_reason: "tool_calls", message: {
          role: "assistant", tool_calls: [{ id: "hidden-read", type: "function",
            function: { name: "read", arguments: JSON.stringify({ path: "sample.txt" }) } }],
        } }] }));
        return;
      }
      res.end(JSON.stringify({ usage, choices: [{ finish_reason: "stop", message: { role: "assistant", content: "explorer finding" } }] }));
      return;
    }
    if (child) {
      res.writeHead(200, { "content-type": "text/event-stream", "x-ratelimit-remaining-requests": "7" });
      for (const event of [
        { type: "message_start", message: { usage: { input_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "secondary finding" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ]) res.write("data: " + JSON.stringify(event) + "\n\n");
      res.end();
      return;
    }
    const result = input.messages.at(-1);
    const role = result.content === "Explore" ? "explorer" : "reviewer";
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ usage, choices: [{ finish_reason: result.role === "tool" ? "stop" : "tool_calls",
      message: result.role === "tool" ? { role: "assistant", content: String(result.content) } :
        { role: "assistant", tool_calls: [{ id: "delegate-1", type: "function",
          function: result.content === "Batch review" ? { name: "delegate_readonly_batch", arguments: JSON.stringify({
            tasks: [
              { prompt: "First batch overlap marker", role: "explorer" },
              { prompt: "Second batch overlap marker", role: "reviewer" },
            ],
          }) } : { name: "delegate_readonly", arguments: JSON.stringify({ prompt: "Report a finding", role }) } }] } }] }));
  });
  let service: Awaited<ReturnType<typeof createNativeServer>> | undefined;
  try {
    await writeFile(resolve(cwd, "sample.txt"), "sample content");
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const endpoint = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
    service = await createNativeServer({
      cwd, storage: resolve(cwd, "state"), port: 0, model: "builder", delegationModel: "default-reviewer",
      maxCostUsd: 1, modelPrices: { builder: { input: 10, output: 20 } },
      delegationRoles: {
        reviewer: { description: "Review implementation", instructions: "Inspect invariants before reporting", model: "shared-child", tokenPrice: { input: 100, output: 200 }, allowTools: ["read"],
          provider: { modelProtocol: "anthropic-messages", baseUrl: endpoint + "/child", apiKey: "fixture-secondary" } },
        explorer: { description: "Locate code", instructions: "Find entry points", model: "shared-child", tokenPrice: { input: 300, output: 400 }, allowTools: ["list", "stat"],
          provider: { modelProtocol: "chat-completions", baseUrl: endpoint + "/explore", apiKey: "fixture-explorer" } },
        unpriced: { description: "Unpriced role", instructions: "Review the code", model: "unpriced-child" },
      },
      modelProtocol: "chat-completions", baseUrl: endpoint + "/primary", apiKey: "fixture-primary",
      primaryRoutes: { routed: { model: "builder", modelProtocol: "chat-completions", baseUrl: endpoint + "/named",
        apiKey: "fixture-named", delegationRoles: ["reviewer", "unpriced"] } },
      maxSteps: 4, maxTokens: 512, timeoutMs: 2000,
    });
    service.server.listen(0, "127.0.0.1");
    await once(service.server, "listening");
    const base = `http://127.0.0.1:${(service.server.address() as { port: number }).port}/api/harness/`;
    const start = async (prompt: string, primaryRoute?: string) => {
      const response = await fetch(base + "runs", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "w", boxId: prompt, prompt, permission: "ask", primaryRoute }) });
      assert.equal(response.status, 201);
      const { id } = await response.json();
      return id;
    };
    const run = async (prompt: string, primaryRoute?: string) => {
      const id = await start(prompt, primaryRoute);
      await (await fetch(base + "runs/" + id + "/events", { signal: AbortSignal.timeout(10000) })).text();
      return id;
    };
    const id = await run("Ask for a finding");
    const parent = service.runs.get(id);
    const [child] = service.runs.children(id);
    assert.equal(parent.status, "completed");
    assert.match(parent.transcript?.at(-1)?.content ?? "", /secondary finding/);
    assert.equal(parent.metadata?.provider, "chat-completions");
    assert.equal(child?.metadata?.provider, "anthropic-messages");
    assert.equal(child?.delegationRole, "reviewer");
    assert.match(JSON.stringify(requests[0].tools), /"enum":\["reviewer","explorer"\]/);
    assert.match(JSON.stringify(requests[0].tools), /"required":\["prompt","role"\]/);
    assert.equal(summarizeCost(service.runs.get(child.id))?.usd, 0.0003);
    assert.match(JSON.stringify(requests[1].system), /Inspect invariants before reporting/);
    assert.deepEqual((requests[1].tools as { name: string }[]).map(tool => tool.name), ["read"]);
    assert.doesNotMatch(JSON.stringify(requests[0].messages), /Inspect invariants before reporting/);
    assert(!JSON.stringify([parent.metadata, child.metadata]).includes("fixture-"));
    const exploration = await run("Explore");
    const [explorer] = service.runs.children(exploration);
    assert.equal(explorer?.metadata?.provider, "chat-completions");
    assert.equal(explorer?.delegationRole, "explorer");
    const explorerRecord = service.runs.get(explorer.id);
    assert.equal(summarizeCost(explorerRecord)?.usd, 0.0014);
    assert.deepEqual((requests[4].tools as { function: { name: string } }[]).map(tool => tool.function.name).sort(), ["list", "stat"]);
    const deniedRead = explorerRecord.transcript?.find(message => message.role === "tool" && message.tool_call_id === "hidden-read");
    assert.equal(JSON.parse(deniedRead?.content ?? "null")?.error?.code, "unknown_tool");
    assert.match(service.runs.get(exploration).transcript?.at(-1)?.content ?? "", /explorer finding/);
    const status = await (await fetch(base + "status")).json();
    assert.deepEqual(status.modelAdmission.providerLimits.map(({ model, route, role }: Record<string, unknown>) =>
      ({ model, route, role })), [
      { model: "shared-child", route: "delegation", role: "reviewer" },
      { model: "shared-child", route: "delegation", role: "explorer" },
    ]);
    assert.deepEqual(traffic, [
      { path: "/primary/chat/completions", model: "builder", key: "Bearer fixture-primary" },
      { path: "/child/messages", model: "shared-child", key: "fixture-secondary" },
      { path: "/primary/chat/completions", model: "builder", key: "Bearer fixture-primary" },
      { path: "/primary/chat/completions", model: "builder", key: "Bearer fixture-primary" },
      { path: "/explore/chat/completions", model: "shared-child", key: "Bearer fixture-explorer" },
      { path: "/explore/chat/completions", model: "shared-child", key: "Bearer fixture-explorer" },
      { path: "/primary/chat/completions", model: "builder", key: "Bearer fixture-primary" },
    ]);
    const routedStart = traffic.length;
    const routedId = await run("Routed run", "routed");
    const routedParent = service.runs.get(routedId);
    const [routedChild] = service.runs.children(routedId);
    assert.equal(routedParent.primaryRoute, "routed");
    assert.equal(routedParent.status, "completed");
    assert.match(routedParent.transcript?.at(-1)?.content ?? "", /secondary finding/);
    assert.equal(routedChild.delegationRole, "reviewer");
    assert.equal(routedChild.metadata?.provider, "anthropic-messages");
    assert.match(JSON.stringify(requests[routedStart].tools), /"enum":\["reviewer"\]/);
    assert.match(JSON.stringify(requests[routedStart].tools), /"required":\["prompt","role"\]/);
    assert.deepEqual(traffic.slice(routedStart), [
      { path: "/named/chat/completions", model: "builder", key: "Bearer fixture-named" },
      { path: "/child/messages", model: "shared-child", key: "fixture-secondary" },
      { path: "/named/chat/completions", model: "builder", key: "Bearer fixture-named" },
    ]);
    const deniedStart = traffic.length;
    const denied = await run("Explore", "routed");
    assert.equal(service.runs.children(denied).length, 0);
    assert(traffic.slice(deniedStart).every(request => request.path === "/named/chat/completions"));
    const batch = await start("Batch review");
    const lifecycle: { span?: string; phase: string; child: { runId: string; role: string; model: string; status: string } }[] = [];
    let markVisible!: () => void;
    const visible = new Promise<void>(done => { markVisible = done; });
    const stream = readRunEvents(base + "runs/" + batch + "/events", AbortSignal.timeout(10000), ({ event }) => {
      if (event.type !== "activity" || event.label !== "Delegated run") return;
      lifecycle.push({ span: event.spanId, phase: event.status, child: JSON.parse(event.detail) });
      if (lifecycle.filter(entry => entry.phase === "running").length === 2) markVisible();
    });
    await Promise.race([Promise.all([visible, batchReady]), stream.then(() => { throw new Error("Run ended before both children were visible"); })]);
    assert.equal(lifecycle.length, 2);
    for (const { span, child } of lifecycle) {
      assert.equal(span, child.runId);
      const { delegationRole, model, status } = service.runs.get(child.runId);
      assert.equal(status, "running");
      assert(["queued", "running"].includes(child.status));
      assert.deepEqual(child, { runId: child.runId, role: delegationRole, model, status: child.status });
    }
    releaseBatch();
    await stream;
    const batchParent = service.runs.get(batch);
    const children = service.runs.children(batch);
    assert.equal(batchInFlight, 2);
    assert.equal(batchParent.status, "completed");
    assert.equal(children.length, 2);
    assert.deepEqual(lifecycle.filter(entry => entry.phase === "done")
      .map(({ span, child }) => [span, child.runId, child.status]).sort(),
      children.map(child => [child.id, child.id, child.status]).sort());
    const results = JSON.parse(batchParent.transcript?.at(-1)?.content ?? "[]");
    assert.deepEqual(results.map(({ text }: { text: string }) => text), ["explorer finding", "secondary finding"]);
    assert.deepEqual(results.map(({ id }: { id: string }) => children.find(child => child.id === id)?.delegationRole),
      ["explorer", "reviewer"]);
    assert(children.every(child => child.delegationBudget?.maxCostUsd === 0.499985));
  } finally {
    releaseBatch();
    await service?.close();
    provider.close();
    provider.closeAllConnections();
    assert(cwd.startsWith(resolve(".local/tmp") + sep));
    await rm(cwd, { recursive: true, force: true });
  }
});
