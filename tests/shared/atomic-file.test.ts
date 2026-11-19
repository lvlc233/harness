import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
  readdir,
  rm,
} from "node:fs/promises";
import { resolve, sep } from "node:path";
import { atomicFileWrite } from "../../src/shared/atomic-file";
test("atomic creation cannot overwrite an existing file and cancelled replacement preserves the original", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".local/tmp/atomic-"));
  const file = resolve(directory, "data.txt");
  try {
    await writeFile(file, "original");
    await assert.rejects(
      atomicFileWrite(file, "replacement", { createOnly: true }),
    );
    assert.equal(await readFile(file, "utf8"), "original");
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await assert.rejects(
      atomicFileWrite(file, "replacement", { signal: controller.signal }),
    );
    assert.equal(await readFile(file, "utf8"), "original");
    assert.deepEqual(await readdir(directory), ["data.txt"]);
  } finally {
    assert(directory.startsWith(resolve(".local/tmp") + sep));
    await rm(directory, { recursive: true, force: true });
  }
});
