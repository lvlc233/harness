import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssembly } from "../src/harness/assembly.ts";
import { skillsFromDirectory } from "../src/skills/directory.ts";
import { skillsCapability } from "../src/skills/plugin.ts";
import { createSkillRegistry, type SkillRegistry } from "../src/skills/skill.ts";

test("注册表：列摘要，按名字取正文，卸下就没了", async () => {
  const skills = createSkillRegistry();
  const remove = skills.add({ name: "deploy", description: "怎么发版", body: async () => "第一步……" });

  assert.deepEqual(skills.list(), [{ name: "deploy", description: "怎么发版" }]);
  assert.deepEqual(await skills.read("deploy"), { name: "deploy", description: "怎么发版", body: "第一步……" });
  assert.equal(await skills.read("nope"), undefined);

  remove();
  assert.deepEqual(skills.list(), []);
});

test("注册表：名字和描述都要有，不能重名", () => {
  const skills = createSkillRegistry();
  assert.throws(() => skills.add({ name: "Bad Name", description: "x", body: async () => "" }), /名字/);
  assert.throws(() => skills.add({ name: "ok", description: "  ", body: async () => "" }), /描述/);

  skills.add({ name: "ok", description: "x", body: async () => "" });
  assert.throws(() => skills.add({ name: "ok", description: "y", body: async () => "" }), /已经登记过/);
});

async function skillDirectory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "harness-skills-"));
  await mkdir(join(root, "deploy"));
  await writeFile(
    join(root, "deploy", "SKILL.md"),
    "---\nname: deploy\ndescription: 怎么发版\n---\n先跑检查，再发。\n",
    "utf8",
  );
  await mkdir(join(root, "review"));
  // 没有 name 时用目录名。
  await writeFile(
    join(root, "review", "SKILL.md"),
    "---\ndescription: 怎么评审\n---\n先看边界。\n",
    "utf8",
  );
  return root;
}

test("目录里的 skill：挂上就能列和取，卸下跟着走", async () => {
  const root = await skillDirectory();
  const assembly = createAssembly();
  try {
    await assembly.load([
      { id: "skills", plugin: skillsCapability },
      { id: "from-disk", plugin: skillsFromDirectory(root) },
    ]);

    const skills = assembly.get<SkillRegistry>("skills");
    assert.ok(skills);
    assert.deepEqual(skills.list(), [
      { name: "deploy", description: "怎么发版" },
      { name: "review", description: "怎么评审" },
    ]);
    assert.equal((await skills.read("review"))?.body, "先看边界。");

    await assembly.dispose();
    assert.deepEqual(skills.list(), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("目录里的 skill 坏了就说清是哪个文件", async () => {
  const root = await mkdtemp(join(tmpdir(), "harness-skills-"));
  const assembly = createAssembly();
  try {
    await mkdir(join(root, "broken"));
    await writeFile(join(root, "broken", "SKILL.md"), "没有头\n", "utf8");

    await assert.rejects(
      assembly.load([
        { id: "skills", plugin: skillsCapability },
        { id: "from-disk", plugin: skillsFromDirectory(root) },
      ]),
      /没有头.*broken/,
    );
  } finally {
    await assembly.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
