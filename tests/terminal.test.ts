import { test } from "node:test";
import assert from "node:assert/strict";
import { runTerminal } from "../runtime/terminal.mjs";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname, basename } from "node:path";

test("Windows cancellation returns unknown when an exited shell leaves a pipe-owning descendant", { skip: process.platform !== "win32" }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-orphan-pipe-"));
  const script = join(directory, "parent.cjs");
  await writeFile(script, `const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},15000)'], { stdio: ['ignore', process.stdout, process.stderr], detached: true });
console.log(child.pid);
child.unref();`);
  let pidOutput = "";
  const start = Date.now();
  try {
    await assert.rejects(runTerminal(`node "${script}"`, {
      cwd: directory, timeout: 1000,
      onOutput: text => { pidOutput += text; },
    }), (error: Error & { outcomeUnknown?: boolean }) => {
      assert.equal(error.outcomeUnknown, true);
      assert.match(error.message, /may still be running/);
      assert(Date.now() - start < 10000);
      return true;
    });
  } finally {
    const descendant = /^\d+\r?\n/.exec(pidOutput)?.[0];
    if (descendant) { try { process.kill(Number(descendant.trim())); } catch {} }
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert(basename(target).startsWith("harness-orphan-pipe-"));
    await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("terminal output limit reports the cause and retained character count", async () => {
  await assert.rejects(
    runTerminal(`node -e "process.stdout.write('x'.repeat(150000))"`, {
      cwd: process.cwd(),
      signal: new AbortController().signal,
    }),
    (error: Error) => {
      assert.match(error.message, /output limit exceeded/);
      assert.match(error.message, /128000/);
      return true;
    },
  );
});

test("terminal sandbox refuses to mount a workspace containing Harness storage", async () => {
  await assert.rejects(
    runTerminal("echo should-not-run", {
      cwd: process.cwd(),
      sandboxImage: "fixture",
      protectedPaths: [process.cwd()],
    }),
    /requires a workspace separate from Harness storage and configuration/,
  );
});
