import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import assert from "node:assert/strict";
import { createNativeServer } from "../../src/service/app";
import { nativeConfig } from "../../src/service/config";
import { activeRun, type HarnessRun } from "../../src/contract/harness";

const textOnly = process.env.LIVE_NATIVE === "text";
if (process.env.LIVE_NATIVE !== "1" && !textOnly)
  throw new Error(
    "Set LIVE_NATIVE=1 for a live tool round trip or LIVE_NATIVE=text for text-only verification.",
  );
const selected = await nativeConfig();
if (textOnly && !selected.localModelBackend)
  throw new Error("Text verification requires an explicit localModelBackend preset");
if (textOnly && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(selected.baseUrl).hostname))
  throw new Error("Text verification requires a loopback model endpoint");
await mkdir(".local/tmp", { recursive: true });
const directory = await mkdtemp(resolve(".local/tmp/native-live-"));
const marker = "NATIVE_" + randomUUID();
const config = {
  ...selected,
  ...(textOnly ? { textOnlyModels: [selected.model] } : {}),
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
async function waitForRun(id: string) {
  const deadline = Date.now() + (textOnly ? selected.timeoutMs + 15000 : 180000);
  while (activeRun(runs.get(id).status)) {
    if (Date.now() >= deadline) {
      await runs.cancel(id);
      throw new Error("Live verification timed out");
    }
    await new Promise((accept) => setTimeout(accept, 200));
  }
  const result = runs.get(id);
  assert.equal(result.status, "completed", JSON.stringify(result.events.filter(row => row.event.type === "error")));
  return result;
}
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const run = await runs.create({
    workspaceId: "live",
    boxId: randomUUID(),
    cwd: directory,
    permission: textOnly ? "ask" : "workspace",
    prompt: textOnly ? "Respond with a short greeting in English."
      : `Controlled integration test. Use write to create proof.txt with exact text ${marker}, then use read to verify its contents. Do not use terminal, other files or other tools. Finally state the verified text. Do not merely describe the steps.`,
  });
  const result = await waitForRun(run.id);
  const saved: HarnessRun = JSON.parse(await readFile(resolve(config.storage, "runs", run.id + ".json"), "utf8"));
  assert.equal(saved.status, "completed");
  assert(saved.transcript);
  if (textOnly) {
    const answer = saved.transcript.at(-1);
    assert.equal(answer?.role, "assistant");
    assert(answer.content?.trim());
    assert(saved.transcript.every(message =>
      message.role !== "tool" && !message.tool_calls?.length));
    console.log(`Native live verification passed: ${config.localModelBackend} completed a text run with a durable transcript.`);
  } else {
    assert.equal((await readFile(resolve(directory, "proof.txt"), "utf8")).trim(), marker);
    assert(result.transcript?.some(message => message.role === "tool" && message.content?.includes(marker)));
    assert(saved.transcript.some(message => message.role === "tool"));
    const replacement = "EDITED_" + randomUUID();
    const resumed = await runs.resume(
      run.id,
      `Continue the controlled test in the same directory. First read proof.txt. Then use edit to replace the exact text ${marker} with ${replacement}. Then read proof.txt again and state the verified result. Only access proof.txt; no terminal or other files.`,
    );
    assert.equal((await waitForRun(resumed.id)).resumedFrom, run.id);
    assert.equal((await readFile(resolve(directory, "proof.txt"), "utf8")).trim(), replacement);
    console.log("Native live verification passed: real model -> write/read -> durable transcript -> resume/read/edit/read. DSH not used.");
  }
} finally {
  await close();
  assert(directory.startsWith(resolve(".local/tmp") + sep));
  await rm(directory, { recursive: true, force: true });
}
