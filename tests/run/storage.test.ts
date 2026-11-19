import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { readStoredRun, RunStorageQuota, validateRunStorageLimits } from "../../src/run/storage";
import { MessageStore } from "../../src/run/message-store";
import type { HarnessRun } from "../../src/contract/harness";

test("message versions share inherited history and purge retains only referenced objects", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-message-storage-"));
  try {
    const quota = new RunStorageQuota(directory);
    await quota.initialize();
    const store = new MessageStore(directory, quota);
    const first: HarnessRun = { id: randomUUID(), workspaceId: "w", boxId: "b", cwd: directory,
      model: "test", permission: "ask", prompt: "hello", status: "completed", createdAt: 1, updatedAt: 1,
      events: [], transcript: [{ role: "user", content: "hello" }] };
    const next: HarnessRun = { ...first, id: randomUUID(), transcript: [...first.transcript!, { role: "assistant", content: "world" }] };
    const firstStored = await store.encode(first), nextStored = await store.encode(next);
    assert.equal(firstStored.transcriptRefs![0], nextStored.transcriptRefs![0]);
    await writeFile(join(directory, first.id + ".json"), JSON.stringify(firstStored));
    await writeFile(join(directory, next.id + ".json"), JSON.stringify(nextStored));
    store.published(first.id);
    store.published(next.id);
    assert.equal((await readdir(join(directory, "messages"))).length, 2);
    assert.deepEqual(await readStoredRun(directory, next.id + ".json"), { run: next });
    await rm(join(directory, first.id + ".json"));
    await store.collectUnreferenced();
    assert.equal((await readdir(join(directory, "messages"))).length, 2);
    const changed = { ...next, transcript: [{ role: "user" as const, content: "changed" }] };
    await writeFile(join(directory, next.id + ".json"), JSON.stringify(await store.encode(changed)));
    store.published(next.id);
    await store.collectUnreferenced();
    assert.equal((await readdir(join(directory, "messages"))).length, 1);
    assert.deepEqual(await readStoredRun(directory, next.id + ".json"), { run: changed });
    await writeFile(join(directory, "messages", (await readdir(join(directory, "messages")))[0]), "{}");
    assert("issue" in await readStoredRun(directory, next.id + ".json"));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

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
    assert.throws(() => quota.assertBatch([
      { name, text: "123456" }, { name: randomUUID() + ".json", text: "123" },
    ]), /maxTotalBytes/);
    quota.assertBatch([{ name: randomUUID() + ".json", text: "123456" }], [name]);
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
