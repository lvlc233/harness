import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { parseHarnessArgs } from "../scripts/harness-cli";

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

test("CLI streams a real HTTP run, returns terminal JSON and persists the same run", async () => {
  const { createHarnessServer } = await import("../scripts/serve-harness");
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
        "scripts/harness-cli.ts",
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
    assert.equal(run.events[0].event.text, "received:管道输入");
    assert.equal(runs.get(run.id).prompt, "管道输入");
    const statusChild = spawn(
      process.execPath,
      [
        "node_modules/tsx/dist/cli.mjs",
        "scripts/harness-cli.ts",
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
