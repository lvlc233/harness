import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { SkillCatalog } from "../scripts/kernel/skills";

test("skill catalog parses quoted YAML, loads references and rejects package traversal", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".local/tmp/skills-"));
  try {
    await mkdir(resolve(directory, "group/example/references"), {
      recursive: true,
    });
    await writeFile(
      resolve(directory, "group/example/SKILL.md"),
      '---\nname: example\ndescription: "Use when: adapting existing code"\n---\n# Capability\n',
    );
    await writeFile(
      resolve(directory, "group/example/references/action.md"),
      "reference action",
    );
    const catalog = await SkillCatalog.discover([directory]);
    assert.equal(
      catalog.list()[0].description,
      "Use when: adapting existing code",
    );
    assert.match(await catalog.read("example"), /Capability/);
    assert.equal(
      await catalog.read("example", "references/action.md"),
      "reference action",
    );
    await assert.rejects(catalog.read("example", "../../outside.md"));
  } finally {
    assert(directory.startsWith(resolve(".local/tmp") + sep));
    await rm(directory, { recursive: true, force: true });
  }
});
