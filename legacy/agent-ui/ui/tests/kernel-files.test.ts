import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { workspaceTools } from "../scripts/kernel/tools";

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
  const { runTerminal } = await import("../runtime/terminal.mjs");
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
  const { runTerminal } = await import("../runtime/terminal.mjs");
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
