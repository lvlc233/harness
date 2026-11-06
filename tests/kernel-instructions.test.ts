import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { instructions } from "../scripts/kernel/context";

test("instructions discover repository ancestors in order and prefer local override", async () => {
  const root = await mkdtemp(join(tmpdir(), "harness-instructions-"));
  const leaf = join(root, "a", "b");
  await mkdir(leaf, { recursive: true });
  await mkdir(join(root, ".git"));
  await writeFile(join(root, "AGENTS.md"), "ROOT_RULE");
  await writeFile(join(root, "a", "AGENTS.md"), "SHADOWED_RULE");
  await writeFile(join(root, "a", "AGENTS.override.md"), "OVERRIDE_RULE");
  await writeFile(join(leaf, "AGENTS.md"), "LEAF_RULE");
  const prompt = await instructions(leaf);
  assert(prompt.includes("ROOT_RULE"));
  assert(!prompt.includes("SHADOWED_RULE"));
  assert(prompt.indexOf("ROOT_RULE") < prompt.indexOf("OVERRIDE_RULE"));
  assert(prompt.indexOf("OVERRIDE_RULE") < prompt.indexOf("LEAF_RULE"));
  assert(prompt.includes("Tool shell:"));
  assert(prompt.includes("Current Git status"));
});

test("instruction aggregate budget rejects excessive layered rules", async () => {
  const root = await mkdtemp(join(tmpdir(), "harness-instruction-budget-"));
  const files = ["one.md", "two.md", "three.md"].map(name => join(root, name));
  for (const file of files) await writeFile(file, "x".repeat(100000));
  await assert.rejects(instructions(root, files), /total.*256 KiB/i);
});
