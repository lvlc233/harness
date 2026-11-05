import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { workspaceTools } from "../scripts/kernel/tools";
import { execFileSync } from "node:child_process";

test("glob finds real project paths while excluding protected state, honoring limits and cancellation", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".local/tmp/glob-"));
  try {
    execFileSync("git", ["init", directory], {
      windowsHide: true,
      stdio: "ignore",
    });
    await writeFile(resolve(directory, ".gitignore"), "ignored.ts\n");
    await writeFile(resolve(directory, "ignored.ts"), "must stay ignored");
    for (const name of ["src", "records", "node_modules", ".git"])
      await mkdir(resolve(directory, name), { recursive: true });
    for (const name of [
      "src/中文 file.ts",
      "src/other.js",
      "records/secret.ts",
      "node_modules/dep.ts",
      ".git/private.ts",
    ])
      await writeFile(resolve(directory, name), "example");
    const tool = workspaceTools(directory, "workspace", [
      resolve(directory, "records"),
    ]).find((t) => t.name === "glob")!;
    const signal = new AbortController().signal;
    const result = JSON.parse(
      await tool.execute({ pattern: "**/*.ts" }, signal),
    );
    assert.deepEqual(result.paths, ["src/中文 file.ts"]);
    assert.equal(result.truncated, false);
    assert.deepEqual(
      JSON.parse(await tool.execute({ pattern: "**/*.missing" }, signal)).paths,
      [],
    );
    await assert.rejects(
      tool.execute({ pattern: "**/*" }, AbortSignal.abort()),
    );
    await assert.rejects(tool.execute({ pattern: "" }, signal));
    for (let i = 0; i < 205; i++)
      await writeFile(resolve(directory, `src/${i}.ts`), "");
    const large = JSON.parse(
      await tool.execute({ pattern: "**/*.ts" }, signal),
    );
    assert.equal(large.paths.length, 200);
    assert.equal(large.truncated, true);
  } finally {
    assert(directory.startsWith(resolve(".local/tmp") + sep));
    await rm(directory, { recursive: true, force: true });
  }
});
