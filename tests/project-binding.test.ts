import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { HarnessProjects } from "../scripts/harness-projects";

test("Git changes stay inside a bound repository subdirectory and use project-relative paths", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const root = await mkdtemp(resolve(".local/tmp/git-scope-"));
  const git = (...args: string[]) => promisify(execFile)("git", args, { cwd: root, windowsHide: true });
  try {
    const project = join(root, "nested");
    await mkdir(project);
    await git("init", "--quiet");
    await writeFile(join(root, "outside.txt"), "before\n");
    await writeFile(join(project, "..notes.txt"), "original\n");
    await git("add", ".");
    await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "fixture");
    await writeFile(join(root, "outside.txt"), "outside change\n");
    await writeFile(join(project, "..notes.txt"), "staged change\n");
    await git("add", "nested/..notes.txt");
    await writeFile(join(project, "..notes.txt"), "unstaged change\n");
    const projects = new HarnessProjects(join(root, "projects.json"), project);
    assert.deepEqual((await projects.changes("nested")).entries, [{ status: "MM", path: "..notes.txt" }]);
    const diff = await projects.changes("nested", "..notes.txt");
    assert.match(diff.staged ?? "", /\+staged change/);
    assert.match(diff.unstaged ?? "", /\+unstaged change/);
    await assert.rejects(projects.changes("nested", "../outside.txt"));
  } finally {
    assert(root.startsWith(resolve(".local/tmp") + sep));
    await rm(root, { recursive: true, force: true });
  }
});

test("failed project persistence does not publish an in-memory directory change", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "harness-binding-")));
  const next = join(root, "next"); await mkdir(next);
  const projects = new HarnessProjects(root, root);
  await assert.rejects(projects.bind("w", next));
  assert.equal(await projects.root("w"), root);
});

test("concurrent project bindings survive reload without lost entries", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "harness-bindings-")));
  const first = join(root, "first"), second = join(root, "second");
  await mkdir(first); await mkdir(second);
  const file = join(root, "projects.json");
  const projects = new HarnessProjects(file, root);
  await projects.initialize();
  await Promise.all([projects.bind("a", first), projects.bind("b", second)]);
  const restored = new HarnessProjects(file, root); await restored.initialize();
  assert.equal(await restored.root("a"), first);
  assert.equal(await restored.root("b"), second);
});
