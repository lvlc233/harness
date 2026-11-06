import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

test("installed command wrapper reports machine-readable version without a service", async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ["bin/harness.mjs", "version", "--format", "json"], { windowsHide: true });
  const result = JSON.parse(stdout);
  assert.equal(result.schemaVersion, 1);
  assert.equal(typeof result.version, "string");
});

test("installed help shows the requested command and usage errors point to its options", async () => {
  const invoke = (...args: string[]) => promisify(execFile)(process.execPath, ["bin/harness.mjs", ...args], { windowsHide: true });
  const general = await invoke("--help");
  assert.match(general.stdout, /History and archives/);
  const specific = await invoke("help", "restore-run");
  assert.match(specific.stdout, /harness restore-run <run-id>/);
  assert.match(specific.stdout, /--confirm/);
  assert.doesNotMatch(specific.stdout, /goal-create/);
  assert.equal((await invoke("restore-run", "--help")).stdout, specific.stdout);
  await assert.rejects(invoke("restore-run", "--bogus", "value"), error => {
    const failure = error as { code: number; stderr: string };
    return failure.code === 2 && failure.stderr.includes("harness restore-run <run-id>");
  });
});
