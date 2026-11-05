import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import assert from "node:assert/strict";
import { createNativeServer, nativeConfig } from "./serve-native";

if (process.env.LIVE_NATIVE !== "1")
  throw new Error(
    "Set LIVE_NATIVE=1 to use real model quota in an isolated project.",
  );
await mkdir(".local/tmp", { recursive: true });
const directory = await mkdtemp(resolve(".local/tmp/native-live-"));
const marker = "NATIVE_" + randomUUID();
const config = {
  ...(await nativeConfig()),
  cwd: directory,
  storage: resolve(directory, "records"),
  port: 0,
  maxSteps: 8,
  instructionFiles: [],
  skillRoots: [],
  resourceRoots: [],
  mcpServers: [],
};
const { server, runs, close } = await createNativeServer(config);
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const run = await runs.create({
    workspaceId: "live",
    boxId: randomUUID(),
    cwd: directory,
    permission: "workspace",
    prompt: `Controlled integration test. Use write to create proof.txt with exact text ${marker}, then use read to verify its contents. Do not use terminal, other files or other tools. Finally state the verified text. Do not merely describe the steps.`,
  });
  const started = Date.now();
  while (
    !["completed", "failed", "stopped", "interrupted"].includes(
      runs.get(run.id).status,
    )
  ) {
    if (Date.now() - started > 180000) {
      await runs.cancel(run.id);
      throw new Error("Live verification timed out");
    }
    await new Promise((accept) => setTimeout(accept, 200));
  }
  const result = runs.get(run.id);
  assert.equal(
    result.status,
    "completed",
    JSON.stringify(result.events.filter((row) => row.event.type === "error")),
  );
  assert.equal(
    (await readFile(resolve(directory, "proof.txt"), "utf8")).trim(),
    marker,
  );
  assert(
    result.transcript?.some(
      (message) => message.role === "tool" && message.content?.includes(marker),
    ),
  );
  const saved = JSON.parse(
    await readFile(resolve(config.storage, "runs", run.id + ".json"), "utf8"),
  );
  assert.equal(saved.status, "completed");
  assert(saved.transcript.some((message: any) => message.role === "tool"));
  const replacement = "EDITED_" + randomUUID();
  const resumed = await runs.resume(
    run.id,
    `Continue the controlled test in the same directory. First read proof.txt. Then use edit to replace the exact text ${marker} with ${replacement}. Then read proof.txt again and state the verified result. Only access proof.txt; no terminal or other files.`,
  );
  const resumedAt = Date.now();
  while (
    !["completed", "failed", "stopped", "interrupted"].includes(
      runs.get(resumed.id).status,
    )
  ) {
    if (Date.now() - resumedAt > 180000) {
      await runs.cancel(resumed.id);
      throw new Error("Live continuation timed out");
    }
    await new Promise((accept) => setTimeout(accept, 200));
  }
  assert.equal(runs.get(resumed.id).status, "completed");
  assert.equal(runs.get(resumed.id).resumedFrom, run.id);
  assert.equal(
    (await readFile(resolve(directory, "proof.txt"), "utf8")).trim(),
    replacement,
  );
  console.log(
    "Native live verification passed: real model -> write/read -> durable transcript -> resume/read/edit/read. DSH not used.",
  );
} finally {
  await close();
  assert(directory.startsWith(resolve(".local/tmp") + sep));
  await rm(directory, { recursive: true, force: true });
}
