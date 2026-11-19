import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { parseHarnessArgs } from "../../src/cli/cli";

test("text progress arrives before tool completion without mixing into the answer", async () => {
  const { createServer } = await import("node:http");
  const { spawn } = await import("node:child_process");
  const id = "12345678-1234-1234-1234-123456789abc";
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const server = createServer(async (req, res) => {
    if (req.url === "/api/harness/runs" && req.method === "POST") { res.end(JSON.stringify({ id })); return; }
    if (req.url?.includes("/events")) {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      const emit = (seq: number, event: object) => res.write(JSON.stringify({ seq, event }) + "\n");
      emit(1, { type: "activity", label: "Model step 1", detail: "started", status: "running" });
      emit(2, { type: "activity", label: "tool", detail: "started", toolName: "read_file", status: "running" });
      emit(3, { type: "request", request: {
        id: "approval-1", kind: "approval", status: "pending", title: "Run a command",
        description: "Run the checks in the project", command: "npm test",
      } });
      emit(4, { type: "request", request: {
        id: "approval-$(echo bad)", kind: "approval", status: "pending", title: "Unusual request ID",
        description: "No copyable command for an unsafe ID",
      } });
      await gate;
      emit(5, { type: "activity", label: "tool", detail: "done", toolName: "read_file", status: "done" });
      emit(6, { type: "text", text: "answer" });
      emit(7, { type: "done" }); res.end(); return;
    }
    res.end(JSON.stringify({ status: "completed" }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const port = (server.address() as import("node:net").AddressInfo).port;
  const child = spawn(process.execPath, ["bin/harness.mjs", "run", "test", "--url", `http://127.0.0.1:${port}`]);
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("progress did not arrive")), 10000);
      child.stderr.on("data", chunk => { stderr += chunk; if (stderr.includes("See harness help respond")) { clearTimeout(timeout); resolve(); } });
      child.once("error", reject);
    });
    assert.match(stderr, /Model step 1: running/);
    assert.match(stderr, /Tool read_file: running/);
    assert.match(stderr, /Approval required: Run a command\nRequest ID: approval-1\nRun the checks in the project\nCommand: npm test/);
    for (const decision of ["allow-once", "deny"]) {
      assert(stderr.includes(`node bin/harness.mjs respond "${id}" --request "approval-1" --url "http://127.0.0.1:${port}" --decision ${decision}`));
    }
    assert.match(stderr, /Request ID: "approval-\$\(echo bad\)"/);
    assert.doesNotMatch(stderr, /harness respond [^\n]*echo bad/);
    assert.equal(stdout, "");
    release();
    const [code] = await once(child, "exit");
    assert.equal(code, 0); assert.equal(stdout, "answer");
    assert.match(stderr, /Tool read_file: done/); assert.match(stderr, /Run completed/);
  } finally { release(); child.kill(); server.close(); }
});

test("an exhausted CLI event connection reports how to observe the same run", async () => {
  const { createServer } = await import("node:http");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const id = "12345678-1234-1234-1234-123456789abc";
  const requests: string[] = [];
  const event = { seq: 1, event: { type: "text", text: "partial" } };
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.method === "POST" && req.url === "/api/harness/runs") {
      res.end(JSON.stringify({ id }));
    } else if (req.url === `/api/harness/runs/${id}/events?after=0`) {
      res.end(JSON.stringify(event) + "\n");
    } else {
      res.writeHead(503).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as import("node:net").AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  try {
    await assert.rejects(promisify(execFile)(process.execPath, [
      "bin/harness.mjs", "run", "test", "--format", "ndjson", "--url", origin,
    ]), {
      code: 1,
      stdout: JSON.stringify(event) + "\n",
      stderr: `Run: ${id}\nUnable to observe run events: Unable to read run events\n` +
        `The run may still be active on the service.\nReconnect: node bin/harness.mjs events "${id}" --url "${origin}"\n`,
    });
    assert.deepEqual(requests, [
      "POST /api/harness/runs",
      `GET /api/harness/runs/${id}/events?after=0`,
      ...Array(3).fill(`GET /api/harness/runs/${id}/events?after=1`),
    ]);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("resume accepts latest selection with an explicit workspace and new instruction", () => {
  const args = parseHarnessArgs(["resume", "--workspace", "w", "--prompt", "continue"]);
  assert.equal(args.id, undefined);
  assert.equal(args.workspace, "w");
  assert.throws(() => parseHarnessArgs(["resume", "--prompt", "continue"]));
});

test("project commands require an explicit workspace and bind path", () => {
  assert.equal(parseHarnessArgs(["project", "--workspace", "w"]).command, "project");
  assert.equal(parseHarnessArgs(["bind", "--workspace", "w", "--path", process.cwd()]).command, "bind");
  assert.throws(() => parseHarnessArgs(["bind", "--workspace", "w"]));
  assert.throws(() => parseHarnessArgs(["project"]));
});

test("serve exposes a single service entry and rejects irrelevant client options", () => {
  assert.equal(parseHarnessArgs(["serve"]).command, "serve");
  assert.equal(parseHarnessArgs(["serve", "--cd", process.cwd(), "--profile", "review"]).profile, "review");
  assert.throws(() => parseHarnessArgs(["serve", "--url", "http://127.0.0.1:1"]));
  assert.throws(() => parseHarnessArgs(["serve", "unexpected"]));
});

test("chat selects the protocol workspace without accepting a one-shot prompt", () => {
  assert.equal(parseHarnessArgs(["chat", "--workspace", "w"]).command, "chat");
  const id = "12345678-1234-1234-1234-123456789abc";
  assert.equal(parseHarnessArgs(["chat", "--resume", id]).resume, id);
  assert.throws(() => parseHarnessArgs(["chat", "--resume", "invalid"]));
  assert.throws(() => parseHarnessArgs(["chat", "--resume", id, "--permission", "full"]));
  assert.throws(() => parseHarnessArgs(["chat", "unexpected"]));
});

test("job inspection requires a run ID and validates an optional job ID", () => {
  const id = "12345678-1234-1234-1234-123456789abc";
  assert.equal(parseHarnessArgs(["jobs", id, "--job-id", id])["job-id"], id);
  assert.throws(() => parseHarnessArgs(["jobs"]));
  assert.throws(() => parseHarnessArgs(["jobs", id, "--job-id", "../outside"]));
});

test("CLI rejects options belonging to other commands and duplicate prompt sources", () => {
  const id = "12345678-1234-1234-1234-123456789abc";
  for (const args of [
    ["cancel", id, "--permission", "full"],
    ["show", id, "--prompt", "ignored"],
    ["list", "--decision", "allow-once"],
    ["run", "hello", "--request", "ignored"],
    ["run", "hello", "--prompt", "replacement"],
    ["run", "--prompt", "hello", "replacement"],
    ["help", "--answers", "{}"],
  ]) assert.throws(() => parseHarnessArgs(args), args.join(" "));
});

test("CLI parses piped runs and rejects ambiguous or unsafe arguments", () => {
  assert.deepEqual(
    parseHarnessArgs([
      "run",
      "-",
      "--workspace",
      "w",
      "--box",
      "b",
      "--format",
      "ndjson",
    ]),
    {
      command: "run",
      prompt: "-",
      workspace: "w",
      box: "b",
      format: "ndjson",
      url: "http://127.0.0.1:4173",
      permission: "ask",
    },
  );
  assert.throws(() =>
    parseHarnessArgs(["run", "hello", "--permission", "anything"]),
  );
  assert.throws(() => parseHarnessArgs(["run", "hello", "--unknown"]));
  assert.throws(() =>
    parseHarnessArgs(["run", "hello", "--url", "https://example.com"]),
  );
  assert.throws(() => parseHarnessArgs(["cancel"]));
  assert.equal(parseHarnessArgs(["--help"]).command, "help");
  assert.throws(() => parseHarnessArgs(["status", "unexpected"]));
  assert.throws(() => parseHarnessArgs(["version", "unexpected"]));
  assert.throws(() => parseHarnessArgs(["status", "--permission", "full"]));
  assert.equal(
    parseHarnessArgs(["status", "--format", "json"]).command,
    "status",
  );
});

test("service origin uses the flag, environment, then built-in default", () => {
  const environment = "http://localhost:4180/";
  assert.equal(parseHarnessArgs(["status"], environment).url, "http://localhost:4180");
  assert.equal(
    parseHarnessArgs(["status", "--url", "http://127.0.0.1:4181"], "https://invalid.example").url,
    "http://127.0.0.1:4181",
  );
  assert.equal(parseHarnessArgs(["status"]).url, "http://127.0.0.1:4173");
  assert.throws(() => parseHarnessArgs(["status"], "http://example.com"), /local HTTP service origin/);
  assert.equal(parseHarnessArgs(["serve"], "invalid").command, "serve");
});

test("CLI streams a real HTTP run, returns terminal JSON and persists the same run", async () => {
  const { createHarnessServer } = await import("../../src/service/api");
  const { mkdtemp, mkdir, rm } = await import("node:fs/promises");
  const { resolve } = await import("node:path");
  const { spawn } = await import("node:child_process");
  await mkdir(".local/tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".local/tmp/cli-"));
  const { server, runs } = await createHarnessServer(
    {
      executable: "fixture",
      args: [],
      cwd: directory,
      env: {},
      provider: "fixture",
      model: "fixture",
    },
    directory,
    () => ({
      async run(prompt, emit) {
        emit({ type: "text", text: "received:" + prompt });
      },
      async stop() {},
      async respond() {},
    }),
  );
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address() as { port: number };
    const status = await (
      await fetch(`http://127.0.0.1:${address.port}/api/harness/status`)
    ).json();
    assert.equal(status.schemaVersion, 1);
    assert.equal(status.provider, "fixture");
    assert.equal(status.accepting, true);
    assert.equal(status.storageHealthy, true);
    assert.equal(status.counts.running, 0);
    assert.equal(status.capabilities.osSandbox, false);
    assert(!JSON.stringify(status).includes(directory));
    const child = spawn(
      process.execPath,
      [
        "node_modules/tsx/dist/cli.mjs",
        "src/cli/cli.ts",
        "run",
        "-",
        "--format",
        "json",
        "--url",
        `http://127.0.0.1:${address.port}`,
      ],
      { windowsHide: true, stdio: "pipe" },
    );
    let output = "",
      errors = "";
    child.stdout.on("data", (c) => (output += c));
    child.stderr.on("data", (c) => (errors += c));
    child.stdin.end("管道输入");
    const [code] = await once(child, "exit");
    assert.equal(code, 0, errors);
    const run = JSON.parse(output);
    assert.equal(run.status, "completed");
    assert.equal(run.events.find((row: { event: { type: string } }) => row.event.type === "text").event.text, "received:管道输入");
    assert.equal(runs.get(run.id).prompt, "管道输入");
    const statusChild = spawn(
      process.execPath,
      [
        "node_modules/tsx/dist/cli.mjs",
        "src/cli/cli.ts",
        "status",
        "--format",
        "json",
        "--url",
        `http://127.0.0.1:${address.port}`,
      ],
      { windowsHide: true, stdio: "pipe" },
    );
    let statusOutput = "";
    statusChild.stdout.on("data", (chunk) => {
      statusOutput += chunk;
    });
    statusChild.stdin.end();
    const [statusCode] = await once(statusChild, "close");
    assert.equal(statusCode, 0);
    const cliStatus = JSON.parse(statusOutput);
    assert.equal(cliStatus.schemaVersion, 1);
    assert.equal(cliStatus.counts.completed, 1);
    assert.equal(cliStatus.counts.running, 0);
  } finally {
    await runs.close();
    server.close();
    server.closeAllConnections();
    assert(
      directory.startsWith(
        resolve(".local/tmp") + (await import("node:path")).sep,
      ),
    );
    await rm(directory, { recursive: true, force: true });
  }
});

test("CLI previews an interrupted run without creating another run", async () => {
  const { randomUUID } = await import("node:crypto");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { mkdir, mkdtemp, realpath, rm, writeFile } = await import("node:fs/promises");
  const { resolve } = await import("node:path");
  const { createHarnessServer } = await import("../../src/service/api");
  await mkdir(".local/tmp", { recursive: true });
  const directory = await realpath(await mkdtemp(resolve(".local/tmp/resume-preview-")));
  const id = randomUUID();
  await mkdir(resolve(directory, "runs"));
  await writeFile(resolve(directory, "runs", id + ".json"), JSON.stringify({
    id, workspaceId: "test", boxId: "box", cwd: directory, model: "fixture",
    permission: "ask", prompt: "test", status: "running", createdAt: 1, updatedAt: 1, events: [],
    transcript: [{ role: "assistant", content: null, tool_calls: [{
      id: "call", type: "function",
      function: { name: "write", arguments: JSON.stringify({ path: "src/example.txt", text: "hidden write contents" }) },
    }, {
      id: "unsafe", type: "function",
      function: { name: "edit", arguments: JSON.stringify({ path: "../outside.txt" }) },
    }, {
      id: "external", type: "function",
      function: { name: "mcp_write", arguments: JSON.stringify({ path: "opaque.txt" }) },
    }] }],
  }));
  let executions = 0;
  const { server, runs } = await createHarnessServer({
    executable: "fixture", args: [], cwd: directory, env: {}, provider: "fixture", model: "fixture",
  }, directory, () => {
    executions++;
    throw new Error("Preview must not construct a runtime");
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    const origin = "http://127.0.0.1:" + port;
    const { stdout } = await promisify(execFile)(process.execPath, [
      "bin/harness.mjs", "resume", id, "--preview", "--format", "json", "--url", origin,
    ]);
    const preview = JSON.parse(stdout);
    assert.equal(preview.sourceRunId, id);
    assert.equal(preview.sourceStatus, "interrupted");
    assert.equal(preview.eligible, true);
    assert.equal(preview.permission, "ask");
    assert.deepEqual(preview.unknownOutcomes, [
      { callId: "call", toolName: "write", messageIndex: 0, targetPath: "src/example.txt" },
      { callId: "unsafe", toolName: "edit", messageIndex: 0 },
      { callId: "external", toolName: "mcp_write", messageIndex: 0 },
    ]);
    const { stdout: previewText } = await promisify(execFile)(process.execPath, [
      "bin/harness.mjs", "resume", id, "--preview", "--url", origin,
    ]);
    assert.match(previewText, /可发起续接/);
    assert.match(previewText, /write（调用 call，消息索引 0）/);
    assert.match(previewText, /请求的目标文件 src\/example\.txt/);
    assert.doesNotMatch(previewText, /hidden write contents|outside\.txt|opaque\.txt/);
    assert.match(previewText, /请先核对工作区/);
    const commandStart = previewText.indexOf("node bin/harness.mjs resume");
    assert(commandStart > previewText.indexOf("请先核对工作区"));
    const command = previewText.slice(commandStart).trim();
    const parts = /^node bin\/harness\.mjs resume "([^"]+)" --prompt "([^"]+)" --url "([^"]+)"$/.exec(command);
    assert(parts);
    const continuation = parseHarnessArgs(["resume", parts[1], "--prompt", parts[2], "--url", parts[3]]);
    assert.equal(continuation.id, id);
    assert.equal(continuation.url, origin);
    assert(continuation.prompt?.trim());

    const otherProject = resolve(directory, "other");
    await mkdir(otherProject);
    const bind = await fetch(origin + "/api/harness/project?workspaceId=test", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: otherProject }),
    });
    assert.equal(bind.status, 200);
    const { stdout: blockedText } = await promisify(execFile)(process.execPath, [
      "bin/harness.mjs", "resume", id, "--preview", "--url", origin,
    ]);
    assert.match(blockedText, /无法续接/);
    assert(!blockedText.includes("node bin/harness.mjs resume"));
    const status = await (await fetch(origin + "/api/harness/status")).json();
    assert.equal(status.counts.interrupted, 1);
    assert.equal(Object.values(status.counts).reduce((sum: number, count) => sum + Number(count), 0), 1);
    assert.equal(executions, 0);
  } finally {
    await runs.close();
    server.close();
    server.closeAllConnections();
    await rm(directory, { recursive: true, force: true });
  }
});
