import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { workspaceTools } from "../../src/kernel/tools";
import { FileCheckpoints } from "../../src/kernel/checkpoints";
import { OutputStore } from "../../src/kernel/outputs";

test("native writes keep exact prior UTF-8 bytes and distinguish new files", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const cwd = await mkdtemp(resolve(".local/tmp/file-checkpoint-"));
  try {
    const storage = resolve(cwd, "state");
    const firstRun = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const checkpoints = new FileCheckpoints(storage, firstRun, cwd);
    const tools = workspaceTools(cwd, "workspace", [storage], checkpoints);
    const signal = new AbortController().signal;
    await writeFile(resolve(cwd, "existing.txt"), "\ufeffbefore\r\n");
    await tools.find(tool => tool.name === "read")!.execute({ path: "existing.txt" }, signal);
    const write = tools.find(tool => tool.name === "write")!;
    await write.execute({ path: "existing.txt", expected: "before\r\n", text: "after" }, signal);
    await write.execute({ path: "new.txt", text: "created" }, signal);
    const { entries } = await checkpoints.list();
    const changed = entries.find(entry => entry.path === "existing.txt")!;
    const created = entries.find(entry => entry.path === "new.txt")!;
    assert.equal(changed.status, "applied");
    assert.equal(created.status, "applied");
    assert.equal(created.before, null);
    const output = new OutputStore(storage, cwd).tool();
    assert.equal(JSON.parse(await output.execute({ id: changed.before }, signal)).text, "\ufeffbefore\r\n");
    assert.equal(JSON.parse(await output.execute({ id: changed.after }, signal)).text, "after");
    const undo = await checkpoints.restore(changed.id, "undo");
    assert.equal(undo.applied, false);
    assert.equal(await readFile(resolve(cwd, "existing.txt"), "utf8"), "after");
    await writeFile(resolve(cwd, "existing.txt"), "external edit");
    await assert.rejects(checkpoints.restore(changed.id, "undo", undo.confirmation), /File changed/);
    assert.equal(await readFile(resolve(cwd, "existing.txt"), "utf8"), "external edit");
    await writeFile(resolve(cwd, "existing.txt"), "after");
    assert.equal((await checkpoints.restore(changed.id, "undo", undo.confirmation)).applied, true);
    assert.equal(await readFile(resolve(cwd, "existing.txt"), "utf8"), "\ufeffbefore\r\n");
    const remove = await checkpoints.restore(created.id, "undo");
    assert.equal(remove.applied, false);
    await checkpoints.restore(created.id, "undo", remove.confirmation);
    await assert.rejects(readFile(resolve(cwd, "new.txt")), { code: "ENOENT" });
    const redo = await checkpoints.restore(created.id, "redo");
    assert.equal(redo.applied, false);
    await checkpoints.restore(created.id, "redo", redo.confirmation);
    assert.equal(await readFile(resolve(cwd, "new.txt"), "utf8"), "created");
    const redoExisting = await checkpoints.restore(changed.id, "redo");
    assert.equal(redoExisting.applied, false);
    await checkpoints.restore(changed.id, "redo", redoExisting.confirmation);
    const continued = new FileCheckpoints(storage, "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", cwd);
    const nextTools = workspaceTools(cwd, "workspace", [storage], continued);
    await nextTools.find(tool => tool.name === "read")!.execute({ path: "existing.txt" }, signal);
    await nextTools.find(tool => tool.name === "write")!.execute({ path: "existing.txt", expected: "after", text: "final" }, signal);
    const preview = await continued.restoreRun("undo", undefined, [], [firstRun]);
    assert.ok("confirmation" in preview && typeof preview.confirmation === "string");
    await writeFile(resolve(cwd, "new.txt"), "conflict");
    await assert.rejects(continued.restoreRun("undo", preview.confirmation, [], [firstRun]), /File changed/);
    assert.equal(await readFile(resolve(cwd, "existing.txt"), "utf8"), "final");
    await writeFile(resolve(cwd, "new.txt"), "created");
    const restored = await continued.restoreRun("undo", preview.confirmation, [], [firstRun]);
    assert.ok("operationId" in restored && typeof restored.operationId === "string");
    assert.equal((await continued.receipt(restored.operationId)).pending, null);
    assert.equal(await readFile(resolve(cwd, "existing.txt"), "utf8"), "\ufeffbefore\r\n");
    await assert.rejects(readFile(resolve(cwd, "new.txt")), { code: "ENOENT" });
    const redoBatch = await continued.restoreRun("redo", undefined, [], [firstRun]);
    assert.ok("confirmation" in redoBatch && typeof redoBatch.confirmation === "string");
    await continued.restoreRun("redo", redoBatch.confirmation, [], [firstRun]);
    assert.equal(await readFile(resolve(cwd, "existing.txt"), "utf8"), "final");
    assert.equal(await readFile(resolve(cwd, "new.txt"), "utf8"), "created");
  } finally {
    assert(cwd.startsWith(resolve(".local/tmp") + sep));
    await rm(cwd, { recursive: true, force: true });
  }
});

test("concurrent native writers cannot both replace the same expected version; binary edits fail", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".local/tmp/kernel-files-"));
  try {
    const prior = "x".repeat(100000);
    await writeFile(resolve(directory, "file.txt"), prior);
    const firstTools = workspaceTools(directory, "workspace");
    const secondTools = workspaceTools(directory, "workspace");
    const first = firstTools.find((t) => t.name === "write")!;
    const second = secondTools.find((t) => t.name === "write")!;
    const signal = new AbortController().signal;
    await firstTools
      .find((tool) => tool.name === "read")!
      .execute({ path: "file.txt" }, signal);
    await secondTools
      .find((tool) => tool.name === "read")!
      .execute({ path: "file.txt" }, signal);
    const results = await Promise.allSettled([
      first.execute(
        { path: "file.txt", text: "first", expected: prior },
        signal,
      ),
      second.execute(
        { path: "file.txt", text: "second", expected: prior },
        signal,
      ),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert(
      ["first", "second"].includes(
        await readFile(resolve(directory, "file.txt"), "utf8"),
      ),
    );
    await writeFile(
      resolve(directory, "binary.dat"),
      Buffer.from([0, 111, 108, 100]),
    );
    const edit = workspaceTools(directory, "workspace").find(
      (t) => t.name === "edit",
    )!;
    await assert.rejects(
      edit.execute(
        { path: "binary.dat", old: "old", replacement: "new" },
        signal,
      ),
    );
    assert.deepEqual(
      await readFile(resolve(directory, "binary.dat")),
      Buffer.from([0, 111, 108, 100]),
    );
  } finally {
    assert(directory.startsWith(resolve(".local/tmp") + sep));
    await rm(directory, { recursive: true, force: true });
  }
});

test("project tools cannot read or modify kernel storage even when it is inside the project", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".local/tmp/kernel-protected-"));
  try {
    const storage = resolve(directory, "state");
    await mkdir(storage);
    await writeFile(resolve(storage, "run.json"), "original");
    const tools = workspaceTools(directory, "workspace", [storage]);
    const signal = new AbortController().signal;
    await assert.rejects(
      tools
        .find((t) => t.name === "write")!
        .execute(
          { path: "state/run.json", text: "corrupt", expected: "original" },
          signal,
        ),
    );
    await assert.rejects(
      tools
        .find((t) => t.name === "read")!
        .execute({ path: "state/run.json" }, signal),
    );
    assert.equal(
      await readFile(resolve(storage, "run.json"), "utf8"),
      "original",
    );
  } finally {
    assert(directory.startsWith(resolve(".local/tmp") + sep));
    await rm(directory, { recursive: true, force: true });
  }
});

test("terminal decodes UTF-8 characters split across separate pipe chunks", async () => {
  const { runTerminal } = await import("../../src/world/terminal/terminal.mjs");
  await mkdir(".local/tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".local/tmp/terminal-utf8-"));
  try {
    await writeFile(
      resolve(directory, "emit.cjs"),
      `
process.stdout.write(Buffer.from([0xe4]));
process.stderr.write(Buffer.from([0xe6]));
setTimeout(() => {
 process.stdout.write(Buffer.from([0xb8,0xad]));
 process.stderr.write(Buffer.from([0x96,0x87]));
}, 100);
`,
    );
    const result = await runTerminal(`"${process.execPath}" emit.cjs`, {
      cwd: directory,
    });
    assert(result.output.includes("中"), JSON.stringify(result));
    assert(result.output.includes("文"));
    assert(!result.output.includes("�"));
  } finally {
    assert(directory.startsWith(resolve(".local/tmp") + sep));
    await rm(directory, { recursive: true, force: true });
  }
});

test("terminal uses an environment allowlist rather than leaking connection strings and passwords", async () => {
  const { runTerminal } = await import("../../src/world/terminal/terminal.mjs");
  const priorDatabase = process.env.DATABASE_URL,
    priorPassword = process.env.PGPASSWORD;
  process.env.DATABASE_URL = "synthetic-test-connection";
  process.env.PGPASSWORD = "synthetic-test-password";
  try {
    const result = await runTerminal(
      process.platform === "win32"
        ? "echo ENV_PROBE & set DATABASE_URL & set PGPASSWORD"
        : "echo ENV_PROBE; printenv DATABASE_URL; printenv PGPASSWORD",
      { cwd: process.cwd() },
    );
    assert(result.output.includes("ENV_PROBE"));
    assert(!result.output.includes("synthetic-test-connection"));
    assert(!result.output.includes("synthetic-test-password"));
  } finally {
    if (priorDatabase === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = priorDatabase;
    if (priorPassword === undefined) delete process.env.PGPASSWORD;
    else process.env.PGPASSWORD = priorPassword;
  }
});

test("supplying guessed expected text cannot bypass reading an existing file", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".local/tmp/kernel-read-first-"));
  try {
    await writeFile(resolve(directory, "file.txt"), "known");
    const tools = workspaceTools(directory, "workspace");
    const signal = new AbortController().signal;
    await assert.rejects(
      tools
        .find((t) => t.name === "write")!
        .execute(
          { path: "file.txt", text: "changed", expected: "known" },
          signal,
        ),
    );
    await tools
      .find((t) => t.name === "read")!
      .execute({ path: "file.txt" }, signal);
    await tools
      .find((t) => t.name === "write")!
      .execute(
        { path: "file.txt", text: "changed", expected: "known" },
        signal,
      );
    assert.equal(
      await readFile(resolve(directory, "file.txt"), "utf8"),
      "changed",
    );
  } finally {
    assert(directory.startsWith(resolve(".local/tmp") + sep));
    await rm(directory, { recursive: true, force: true });
  }
});
