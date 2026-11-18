import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withFileLock } from "../scripts/kernel/file-locks";
import { workspaceTools } from "../scripts/kernel/tools";

test("cancelled file-lock waiters exit promptly without admitting later writers early", { timeout: 5000 }, async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "harness-lock-")));
  try {
    const tools = workspaceTools(cwd, "workspace");
    for (const name of ["mkdir", "write"]) {
      const path = name === "mkdir" ? "directory" : "file.txt";
      const target = join(cwd, path);
      let release!: () => void;
      const gate = new Promise<void>(accept => { release = accept; });
      const owner = withFileLock(target, () => gate);
      const controller = new AbortController();
      const reason = new Error("cancel queued mutation");
      const operation = tools.find(tool => tool.name === name)!.execute({ path, text: "cancelled" }, controller.signal);
      const rejected = assert.rejects(operation, error => error === reason);
      // Let path resolution finish while the predecessor remains held.
      await delay(30);
      controller.abort(reason);
      let entered = false;
      const successor = withFileLock(target, async () => { entered = true; });
      try {
        await rejected;
        await delay(10);
        assert.equal(entered, false);
        await assert.rejects(stat(target), { code: "ENOENT" });
      } finally {
        release();
        await owner;
        await successor;
      }
      assert.equal(entered, true);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
