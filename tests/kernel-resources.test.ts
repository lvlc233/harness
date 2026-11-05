import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { resourceTools, instructions } from "../scripts/kernel/context";

test("knowledge search returns real line locations, bounds results and rejects outside roots and cancellation", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".local/tmp/resources-"));
  try {
    const root = resolve(directory, "knowledge");
    await mkdir(root);
    const instructionPath = resolve(root, "AGENTS.md");
    await writeFile(instructionPath, "UNIQUE_PROJECT_INSTRUCTION");
    const prompt = await instructions(root, [instructionPath, instructionPath]);
    assert.equal(prompt.split("UNIQUE_PROJECT_INSTRUCTION").length - 1, 1);
    assert(prompt.includes(`Working directory: ${root}`));
    assert.match(prompt, /Operating system:/);
    assert.match(prompt, /Date: \d{4}-\d{2}-\d{2} \(UTC\)/);
    await writeFile(resolve(root, "experience.md"), "header\n真实经验\nother");
    await writeFile(resolve(directory, "outside.md"), "真实经验");
    await writeFile(resolve(root, "binary"), Buffer.from([0, 1, 2]));
    const search = resourceTools([root]).find(
      (t) => t.name === "search_resources",
    )!;
    const signal = new AbortController().signal;
    const result = JSON.parse(
      await search.execute({ path: root, query: "真实经验" }, signal),
    );
    assert.deepEqual(result.matches, [
      { path: resolve(root, "experience.md"), line: 2, text: "真实经验" },
    ]);
    assert.equal(result.truncated, false);
    assert.equal(result.skipped, 1);
    await assert.rejects(
      search.execute({ path: directory, query: "真实经验" }, signal),
      /outside/,
    );
    await assert.rejects(
      search.execute({ path: root, query: "" }, signal),
      /Invalid/,
    );
    await assert.rejects(
      search.execute({ path: root, query: "first\nsecond" }, signal),
      /Invalid/,
    );
    await assert.rejects(
      search.execute({ path: root, query: "真实经验" }, AbortSignal.abort()),
    );
    await writeFile(resolve(root, "many.md"), "match\n".repeat(150));
    const limited = JSON.parse(
      await search.execute({ path: root, query: "match" }, signal),
    );
    assert.equal(limited.matches.length, 100);
    assert.equal(limited.truncated, true);
  } finally {
    assert(
      directory.startsWith(resolve(".local/tmp") + "/") ||
        directory.startsWith(resolve(".local/tmp") + "\\"),
    );
    await rm(directory, { recursive: true, force: true });
  }
});
