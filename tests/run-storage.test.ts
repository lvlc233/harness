import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { readStoredRun, RunStorageQuota, validateRunStorageLimits } from "../scripts/run-storage";

test("damaged run records retain their bytes and report the session that must be repaired", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-storage-damage-"));
  const name = randomUUID() + ".json", sessionId = randomUUID();
  const damaged = JSON.stringify({ sessionId, events: "broken" });
  try {
    await writeFile(join(directory, name), damaged);
    const result = await readStoredRun(directory, name);
    assert("issue" in result);
    assert.equal(result.issue.runId, name.slice(0, -5));
    assert.equal(result.issue.sessionId, sessionId);
    assert.equal(await readFile(join(directory, name), "utf8"), damaged);
    const oversized = await readStoredRun(directory, name, 1);
    assert("issue" in oversized);
    assert.match(oversized.issue.reason, /maxRecordBytes/);
    await writeFile(join(directory, name), `{"nested":{"sessionId":"${sessionId}"},`);
    const unknownOwner = await readStoredRun(directory, name);
    assert("issue" in unknownOwner);
    assert.equal(unknownOwner.issue.sessionId, undefined);
    await writeFile(join(directory, name), "null");
    assert("issue" in await readStoredRun(directory, name));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("record quota accounts for replacement and deletion without deleting existing data", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-storage-quota-"));
  const name = randomUUID() + ".json";
  try {
    await writeFile(join(directory, name), "12345");
    const quota = new RunStorageQuota(directory, { maxRecordBytes: 6, maxTotalBytes: 8 });
    await quota.initialize();
    quota.assert(name, "123456");
    assert.throws(() => quota.assert(name, "1234567"), /maxRecordBytes/);
    assert.throws(() => quota.assert(randomUUID() + ".json", "1234"), /maxTotalBytes/);
    quota.published(name, "12");
    quota.assert(randomUUID() + ".json", "123456");
    quota.deleted(name);
    quota.assert(randomUUID() + ".json", "123456");
    assert.equal(await readFile(join(directory, name), "utf8"), "12345");
    assert.throws(() => validateRunStorageLimits({ maxTotalBytes: -1 }), /positive/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
