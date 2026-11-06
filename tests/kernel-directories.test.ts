import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceTools } from "../scripts/kernel/tools";

test("directory creation respects project and protected roots and cancellation", async () => {
  const root = await mkdtemp(join(tmpdir(), "harness-mkdir-")); await mkdir(join(root, ".git"));
  const tool = workspaceTools(root, "ask").find(tool => tool.name === "mkdir")!;
  assert(tool); assert.equal(tool.approval, true);
  const signal = new AbortController().signal;
  await tool.execute({ path: "new" }, signal);
  assert((await stat(join(root, "new"))).isDirectory());
  await assert.rejects(tool.execute({ path: "../outside" }, signal));
  await assert.rejects(tool.execute({ path: ".git/protected" }, signal));
  await assert.rejects(tool.execute({ path: "cancelled" }, AbortSignal.abort()));
});
